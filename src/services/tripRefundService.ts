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
import {
  allocateRefund,
  refundLedgerLines,
  type RefundAllocation,
  type TripFinancials,
} from './pricing/tripFinancials';
import { PLATFORM_FINANCIAL_LEDGER } from './companyTripFinancials';
import { reversePromoCodeRedemption } from './promoCodeService';
import { creditEliteRefund } from './elitePay/elitePayService';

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

/** Counts SUCCEEDED, PARTIAL, REQUESTED and PENDING_PROVIDER refunds so concurrent requests cannot over-allocate the refundable residual. */
export async function sumReservedRefundsCents(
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
    if (s === 'SUCCEEDED' || s === 'PARTIAL' || s === 'REQUESTED' || s === 'PENDING_PROVIDER') {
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

  if (trip.paymentMethod === 'TOKENS') {
    return requestEliteTripRefund(input, trip, key);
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
  const already = await sumReservedRefundsCents(input.tripId, reference);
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
 * Elite Pay refund: value goes back to the passenger's wallet (internal, no card provider involved).
 * Wallet credit is idempotent per refund id and happens before the trip ledger reversal, so a retry never
 * credits twice and never reverses without crediting.
 */
async function requestEliteTripRefund(
  input: {
    tripId: string;
    requesterUid: string;
    requesterRole: 'PASSENGER' | 'ADMIN' | 'FOUNDER' | 'SYSTEM';
    amountCents: number;
    reason: string;
  },
  trip: Record<string, any>,
  key: string
): Promise<{ refund: TripRefund; created: boolean }> {
  const capturedCents = Number(trip.elitePayCapturedCents);
  if (!Number.isInteger(capturedCents) || capturedCents <= 0) {
    throw new Error('FAILED_PRECONDITION: Nothing was paid from Elite Pay for this trip, so there is nothing to refund.');
  }
  const syntheticReference = `ELITE_PAY:${input.tripId}`;
  const already = await sumReservedRefundsCents(input.tripId, syntheticReference);
  const refundable = computeRefundableCents(capturedCents, already);
  validateRefundAmount(input.amountCents, refundable);

  const now = Date.now();
  const refundId = crypto.randomBytes(12).toString('hex');
  const refund: TripRefund = {
    refundId,
    tripId: input.tripId,
    passengerUid: trip.passengerUid,
    driverUid: typeof trip.driverUid === 'string' ? trip.driverUid : null,
    originalReference: syntheticReference,
    originalAmountCents: capturedCents,
    refundAmountCents: input.amountCents,
    previouslyRefundedCents: already,
    currency: 'ZAR',
    status: 'REQUESTED',
    reason: String(input.reason || '').slice(0, 500) || 'Elite Pay refund',
    requestedByUid: input.requesterUid,
    requestedByRole: input.requesterRole,
    providerRefundReference: null,
    providerMode: 'ELITE_PAY_WALLET',
    collectedLive: false,
    idempotencyKey: key,
    createdAt: now,
    updatedAt: now,
    confirmedAt: null,
    confirmedByUid: null,
    auditRef: `RF-${refundId.slice(0, 8).toUpperCase()}`,
    note: null,
  };
  await db.collection(COL).doc(refundId).set(refund);

  await creditEliteRefund({
    uid: String(trip.passengerUid),
    tripId: input.tripId,
    amountCents: input.amountCents,
    refundKey: refundId,
  });
  const done = await finalizeTripRefundSuccess({
    refundId,
    providerRefundReference: `ELITE_PAY_WALLET_${refundId}`,
    confirmedByUid: input.requesterUid,
    providerMode: 'ELITE_PAY_WALLET',
    evidenceNote: 'Refunded to the passenger Elite Pay wallet.',
  });
  return { refund: done, created: true };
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
  const remainingBefore = computeRefundableCents(refund.originalAmountCents, already);
  validateRefundAmount(refund.refundAmountCents, remainingBefore);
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

  const allocation = await recordRefundFinancialReversal(refund, already);

  // Ledger: reverse proportional driver net if electronic pending/available was posted.
  if (refund.driverUid) {
    await applyDriverRefundReversal(refund, allocation?.driverNetReversalCents);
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

  // Reverse any provisional growth/referral/campaign rewards tied to this refunded trip.
  try {
    const { reverseGrowthRewardsForRefund } = await import('./growth/growthProgramService');
    await reverseGrowthRewardsForRefund({
      tripId: refund.tripId,
      refundId: refund.refundId,
      reason: `Trip refund ${refund.refundId} (${status})`,
    });
  } catch (err) {
    console.warn('[TripRefund] Growth reversal hook failed:', (err as Error)?.message);
  }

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

/**
 * Splits the refund across the trip's settled allocations and writes immutable reversal lines to the
 * platform ledger (idempotent per refund), then reverses the matching share of any promotion.
 * Trips settled before the financial snapshot existed have no settlement and are skipped.
 */
async function recordRefundFinancialReversal(
  refund: TripRefund,
  alreadyRefundedCents: number
): Promise<RefundAllocation | null> {
  const company = (await db.collection('company_trip_financials').doc(refund.tripId).get()).data();
  const settlement = company?.settlement as TripFinancials | undefined;
  if (!settlement || !Number.isInteger(settlement.passengerPayableCents)) return null;
  if (alreadyRefundedCents + refund.refundAmountCents > settlement.passengerPayableCents) {
    console.warn(`[TripRefund] Refund ${refund.refundId} exceeds settled payable for trip ${refund.tripId}; ledger split skipped.`);
    return null;
  }
  const allocation = allocateRefund(settlement, refund.refundAmountCents, alreadyRefundedCents);
  const lines = refundLedgerLines(settlement, allocation, {
    passengerUid: refund.passengerUid,
    driverUid: refund.driverUid,
  });
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const firstRef = db.collection(PLATFORM_FINANCIAL_LEDGER).doc(`${refund.tripId}_REFUND_${refund.refundId}_REFUND`);
    if ((await tx.get(firstRef)).exists) return;
    for (const line of lines) {
      tx.create(db.collection(PLATFORM_FINANCIAL_LEDGER).doc(`${refund.tripId}_REFUND_${refund.refundId}_${line.category}`), {
        ...line,
        tripId: refund.tripId,
        refundId: refund.refundId,
        source: 'TRIP_REFUND',
        currency: 'ZAR',
        createdAt: now,
      });
    }
    tx.set(
      db.collection('company_trip_financials').doc(refund.tripId),
      {
        refundedCents: FieldValue.increment(allocation.refundCents),
        refundedCommissionCents: FieldValue.increment(allocation.commissionReversalCents),
        refundedDriverNetCents: FieldValue.increment(allocation.driverNetReversalCents),
        refundedPromoDiscountCents: FieldValue.increment(allocation.promoReversalCents),
        refundedTokenFeeCents: FieldValue.increment(allocation.tokenFeeReversalCents),
        updatedAt: now,
      },
      { merge: true }
    );
  });
  if (allocation.promoReversalCents > 0) {
    await reversePromoCodeRedemption(refund.tripId, refund.refundId, allocation.promoReversalCents).catch((err) =>
      console.warn('[TripRefund] Promo reversal failed:', (err as Error)?.message)
    );
  }
  return allocation;
}

async function applyDriverRefundReversal(refund: TripRefund, settledNetReversalCents?: number): Promise<void> {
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
    typeof settledNetReversalCents === 'number'
      ? settledNetReversalCents
      : Math.round((netGross * refund.refundAmountCents) / refund.originalAmountCents)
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
