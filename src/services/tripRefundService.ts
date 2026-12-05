/**
 * Trip payment refunds (M7) — extends Paystack + ledger; not a second money system.
 * LIVE_CHARGING_ENABLED remains false: TEST refunds may call Paystack TEST API;
 * without provider evidence refunds stay REQUESTED / PENDING_PROVIDER — never invented SUCCEEDED.
 */
import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';
import { resolvePaystackMode, paystackSecretKey } from '../platform/paystackProvider';
import { recordLinkedCorrection } from './ledgerService';
import { notifyPaymentEvent } from './notificationService';

export type TripRefundStatus =
  | 'REQUESTED'
  | 'PENDING_PROVIDER'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'PARTIAL';

export interface TripRefund {
  refundId: string;
  tripId: string;
  passengerUid: string;
  driverUid: string | null;
  originalReference: string;
  originalAmountCents: number;
  refundAmountCents: number;
  previouslyRefundedCents: number;
  currency: 'ZAR';
  status: TripRefundStatus;
  reason: string;
  requestedByUid: string;
  requestedByRole: 'PASSENGER' | 'ADMIN' | 'FOUNDER' | 'SYSTEM';
  providerRefundReference: string | null;
  providerMode: string | null;
  collectedLive: false;
  idempotencyKey: string;
  createdAt: number;
  updatedAt: number;
  confirmedAt: number | null;
  confirmedByUid: string | null;
  auditRef: string;
  note: string | null;
}

const COL = 'trip_refunds';

/** Pure — refundable residual after prior SUCCEEDED/PARTIAL refunds. */
export function computeRefundableCents(
  originalPaidCents: number,
  alreadyRefundedCents: number
): number {
  if (!Number.isInteger(originalPaidCents) || originalPaidCents < 0) {
    throw new Error('originalPaidCents must be a non-negative integer');
  }
  if (!Number.isInteger(alreadyRefundedCents) || alreadyRefundedCents < 0) {
    throw new Error('alreadyRefundedCents must be a non-negative integer');
  }
  return Math.max(0, originalPaidCents - alreadyRefundedCents);
}

export function validateRefundAmount(amountCents: number, refundableCents: number): void {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('refundAmountCents must be a positive integer');
  }
  if (amountCents > refundableCents) {
    throw new Error(
      `Refund ${amountCents} cents exceeds refundable balance ${refundableCents} cents`
    );
  }
}

export async function sumSucceededRefundsCents(
  tripId: string,
  originalReference: string
): Promise<number> {
  const snap = await db
    .collection(COL)
    .where('tripId', '==', tripId)
    .where('originalReference', '==', originalReference)
    .get();
  let sum = 0;
  for (const d of snap.docs) {
    const s = d.data().status as TripRefundStatus;
    if (s === 'SUCCEEDED' || s === 'PARTIAL') {
      sum += Number(d.data().refundAmountCents) || 0;
    }
  }
  return sum;
}

/**
 * Request a trip refund. Does not mark SUCCEEDED without provider / admin confirm evidence.
 */
export async function requestTripRefund(input: {
  tripId: string;
  requesterUid: string;
  requesterRole: 'PASSENGER' | 'ADMIN' | 'FOUNDER' | 'SYSTEM';
  amountCents: number;
  reason: string;
  idempotencyKey: string;
}): Promise<{ refund: TripRefund; created: boolean }> {
  const key = String(input.idempotencyKey || '').trim();
  if (key.length < 8) throw new Error('idempotencyKey min 8 characters required');

  const existing = await db.collection(COL).where('idempotencyKey', '==', key).limit(1).get();
  if (!existing.empty) {
    return { refund: existing.docs[0].data() as TripRefund, created: false };
  }

  const tripSnap = await db.collection('trips').doc(input.tripId).get();
  if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const trip = tripSnap.data()!;

  if (input.requesterRole === 'PASSENGER' && trip.passengerUid !== input.requesterUid) {
    throw new Error('PERMISSION_DENIED: Not your trip.');
  }

  const reference = String(trip.paymentReference || '').trim();
  if (!reference) {
    throw new Error('FAILED_PRECONDITION: No payment reference on trip — cannot refund.');
  }

  const paySnap = await db.collection('paystack_transactions').doc(reference).get();
  if (!paySnap.exists) {
    throw new Error('FAILED_PRECONDITION: Original Paystack transaction not found.');
  }
  const pay = paySnap.data()!;
  if (pay.status !== 'SUCCESS' && pay.status !== 'REVERSED') {
    throw new Error(
      `FAILED_PRECONDITION: Payment status is ${pay.status}; only SUCCESS (or prior REVERSED partial) payments are refundable.`
    );
  }
  if (pay.uid && pay.uid !== trip.passengerUid) {
    throw new Error('FAILED_PRECONDITION: Payment ownership mismatch.');
  }

  const originalAmountCents = Number(pay.amountCents) || 0;
  const already = await sumSucceededRefundsCents(input.tripId, reference);
  const refundable = computeRefundableCents(originalAmountCents, already);
  validateRefundAmount(input.amountCents, refundable);

  const now = Date.now();
  const refundId = crypto.randomBytes(12).toString('hex');
  const isPartial = input.amountCents < refundable || already > 0;
  const refund: TripRefund = {
    refundId,
    tripId: input.tripId,
    passengerUid: trip.passengerUid,
    driverUid: typeof trip.driverUid === 'string' ? trip.driverUid : null,
    originalReference: reference,
    originalAmountCents,
    refundAmountCents: input.amountCents,
    previouslyRefundedCents: already,
    currency: 'ZAR',
    status: 'REQUESTED',
    reason: String(input.reason || '').slice(0, 500) || 'Refund requested',
    requestedByUid: input.requesterUid,
    requestedByRole: input.requesterRole,
    providerRefundReference: null,
    providerMode: resolvePaystackMode(paystackSecretKey()),
    collectedLive: false,
    idempotencyKey: key,
    createdAt: now,
    updatedAt: now,
    confirmedAt: null,
    confirmedByUid: null,
    auditRef: `RF-${refundId.slice(0, 8).toUpperCase()}`,
    note: LIVE_CHARGING_ENABLED
      ? 'Live refund path requires reviewed gate + provider confirmation.'
      : 'TEST/sandbox refund — SUCCEEDED only after provider or founder confirm with evidence.',
  };

  await db.collection(COL).doc(refundId).set(refund);
  await db.collection('admin_audit_logs').add({
    action: 'TRIP_REFUND_REQUESTED',
    refundId,
    tripId: input.tripId,
    amountCents: input.amountCents,
    partial: isPartial,
    requesterUid: input.requesterUid,
    createdAt: now,
  });

  return { refund, created: true };
}

/**
 * Attempt Paystack TEST refund. Without secret or on failure → PENDING_PROVIDER / FAILED.
 * Never sets collectedLive true while LIVE_CHARGING_ENABLED=false.
 */
export async function submitTripRefundToProvider(refundId: string): Promise<TripRefund> {
  const ref = db.collection(COL).doc(refundId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Refund not found.');
  const refund = snap.data() as TripRefund;
  if (refund.status === 'SUCCEEDED' || refund.status === 'PARTIAL') return refund;

  const mode = resolvePaystackMode(paystackSecretKey());
  if (mode === 'DISABLED' || mode === 'LIVE_BLOCKED') {
    const updated: TripRefund = {
      ...refund,
      status: 'PENDING_PROVIDER',
      providerMode: mode,
      updatedAt: Date.now(),
      note:
        mode === 'DISABLED'
          ? 'PAYOUT/REFUND provider UNAVAILABLE — PAYSTACK_SECRET_KEY not configured. Founder may confirm TEST sandbox only.'
          : 'Live Paystack secret blocked by LIVE_CHARGING_ENABLED=false. Use sk_test_ for TEST refunds.',
    };
    await ref.set(updated, { merge: true });
    return updated;
  }

  // Call Paystack refund API (TEST or LIVE secret — live still gated for collectedLive).
  const secret = paystackSecretKey()!;
  const body: Record<string, unknown> = {
    transaction: refund.originalReference,
    amount: refund.refundAmountCents,
    currency: 'ZAR',
    merchant_note: `Elite Go trip ${refund.tripId} refund ${refund.refundId}`,
  };
  const res = await fetch('https://api.paystack.co/refund', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  const now = Date.now();

  if (res.status >= 400 || !json?.status) {
    const failed: TripRefund = {
      ...refund,
      status: 'FAILED',
      providerMode: mode,
      updatedAt: now,
      note: String(json?.message || 'Paystack refund failed').slice(0, 400),
    };
    await ref.set(failed, { merge: true });
    return failed;
  }

  const providerRef = String(json?.data?.transaction?.reference || json?.data?.id || `psk-rf-${refundId}`);
  return finalizeTripRefundSuccess({
    refundId,
    providerRefundReference: providerRef,
    confirmedByUid: 'PROVIDER',
    providerMode: mode,
  });
}

/**
 * Founder/admin confirm for TEST sandbox when provider call is unavailable.
 * Requires explicit evidence string; never invents live settlement.
 */
export async function confirmTripRefundWithEvidence(input: {
  refundId: string;
  adminUid: string;
  providerRefundReference: string;
  evidenceNote?: string;
}): Promise<TripRefund> {
  const evidence = String(input.providerRefundReference || '').trim();
  if (evidence.length < 4) {
    throw new Error('providerRefundReference required — refund cannot succeed without evidence.');
  }
  if (LIVE_CHARGING_ENABLED && evidence.startsWith('SANDBOX-')) {
    throw new Error('Sandbox evidence cannot confirm refunds while LIVE_CHARGING_ENABLED=true.');
  }
  return finalizeTripRefundSuccess({
    refundId: input.refundId,
    providerRefundReference: evidence,
    confirmedByUid: input.adminUid,
    providerMode: resolvePaystackMode(paystackSecretKey()),
    evidenceNote: input.evidenceNote,
  });
}

async function finalizeTripRefundSuccess(params: {
  refundId: string;
  providerRefundReference: string;
  confirmedByUid: string;
  providerMode: string | null;
  evidenceNote?: string;
}): Promise<TripRefund> {
  const ref = db.collection(COL).doc(params.refundId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Refund not found.');
  const refund = snap.data() as TripRefund;
  if (refund.status === 'SUCCEEDED' || refund.status === 'PARTIAL') return refund;

  const already = await sumSucceededRefundsCents(refund.tripId, refund.originalReference);
  const remainingAfter = computeRefundableCents(refund.originalAmountCents, already + refund.refundAmountCents);
  const status: TripRefundStatus =
    remainingAfter === 0 && already === 0 && refund.refundAmountCents === refund.originalAmountCents
      ? 'SUCCEEDED'
      : remainingAfter === 0
        ? 'SUCCEEDED'
        : 'PARTIAL';

  const now = Date.now();
  const updated: TripRefund = {
    ...refund,
    status,
    providerRefundReference: params.providerRefundReference,
    providerMode: params.providerMode,
    collectedLive: false,
    confirmedAt: now,
    confirmedByUid: params.confirmedByUid,
    updatedAt: now,
    note:
      params.evidenceNote ||
      (LIVE_CHARGING_ENABLED
        ? null
        : 'TEST/sandbox refund recorded. Not live bank settlement.'),
  };

  await ref.set(updated, { merge: true });

  // Update Paystack intent + trip payment status (never claim live PAID refund as bank-settled).
  const payStatus = status === 'SUCCEEDED' && remainingAfter === 0 ? 'REVERSED' : 'SUCCESS';
  await db.collection('paystack_transactions').doc(refund.originalReference).set(
    {
      status: payStatus,
      refundedCents: already + refund.refundAmountCents,
      lastRefundId: refund.refundId,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await db.collection('trips').doc(refund.tripId).set(
    {
      paymentStatus:
        status === 'SUCCEEDED' && remainingAfter === 0
          ? LIVE_CHARGING_ENABLED
            ? 'REFUNDED'
            : 'SANDBOX_REFUNDED'
          : LIVE_CHARGING_ENABLED
            ? 'PARTIALLY_REFUNDED'
            : 'SANDBOX_PARTIALLY_REFUNDED',
      lastRefundId: refund.refundId,
      lastRefundCents: refund.refundAmountCents,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  // Ledger: reverse proportional driver net if electronic pending/available was posted.
  if (refund.driverUid) {
    await applyDriverRefundReversal(refund);
  }

  await db.collection('admin_audit_logs').add({
    action: 'TRIP_REFUND_CONFIRMED',
    refundId: refund.refundId,
    tripId: refund.tripId,
    amountCents: refund.refundAmountCents,
    providerRefundReference: params.providerRefundReference,
    confirmedByUid: params.confirmedByUid,
    status,
    createdAt: now,
  });

  try {
    await notifyPaymentEvent(
      refund.passengerUid,
      'PASSENGER',
      'PAYMENT_REFUND',
      refund.refundId,
      'A refund update is available for your trip. Open Elite Go for details.'
    );
    if (refund.driverUid) {
      await notifyPaymentEvent(
        refund.driverUid,
        'DRIVER',
        'EARNINGS_UPDATE',
        refund.refundId,
        'A financial adjustment was recorded for a trip refund.'
      );
    }
  } catch {
    /* notification failures must not undo refund */
  }

  return updated;
}

async function applyDriverRefundReversal(refund: TripRefund): Promise<void> {
  if (!refund.driverUid) return;
  // Reverse net portion: find PLATFORM_COMMISSION + TRIP_EARNING for trip; reverse net only once per refund id.
  const earningSnap = await db
    .collection('driverTransactions')
    .where('tripId', '==', refund.tripId)
    .where('type', '==', 'TRIP_EARNING')
    .limit(1)
    .get();
  if (earningSnap.empty) return;

  const earning = earningSnap.docs[0].data();
  const gross = Math.abs(Number(earning.amountCents) || 0);
  if (gross <= 0 || refund.originalAmountCents <= 0) return;

  // Pro-rate refund against original payment / trip gross.
  const share = Math.min(
    gross,
    Math.round((gross * refund.refundAmountCents) / refund.originalAmountCents)
  );
  if (share <= 0) return;

  const commissionSnap = await db
    .collection('driverTransactions')
    .where('tripId', '==', refund.tripId)
    .where('type', '==', 'PLATFORM_COMMISSION')
    .limit(1)
    .get();
  const commissionAbs = commissionSnap.empty
    ? 0
    : Math.abs(Number(commissionSnap.docs[0].data().amountCents) || 0);
  const netGross = Math.max(0, gross - commissionAbs);
  const netShare = Math.min(
    netGross,
    Math.round((netGross * refund.refundAmountCents) / refund.originalAmountCents)
  );
  if (netShare <= 0) return;

  await recordLinkedCorrection({
    driverUid: refund.driverUid,
    type: 'REVERSAL',
    amountCents: -netShare,
    description: `Refund reversal for trip ${refund.tripId} (refund ${refund.refundId})`,
    relatedTransactionId: String(earning.transactionId || earningSnap.docs[0].id),
    tripId: refund.tripId,
    paymentMethod: 'ELECTRONIC',
    idempotencyKey: `REFUND-REV-${refund.refundId}`,
  });
}

export async function listTripRefundsForAdmin(limitN = 50): Promise<TripRefund[]> {
  const snap = await db.collection(COL).orderBy('createdAt', 'desc').limit(limitN).get();
  return snap.docs.map((d) => d.data() as TripRefund);
}
