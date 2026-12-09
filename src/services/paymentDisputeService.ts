/**
 * Payment / trip money disputes (distinct from driver fairness/excellence disputes).
 * Records evidence and audit only — never invents refund SUCCESS or wallet credit.
 * LIVE_CHARGING_ENABLED remains independent; collectedLive stays false on dispute docs.
 */
import crypto from 'crypto';
import { db } from '../config/firebase';

export type PaymentDisputeStatus =
  | 'OPEN'
  | 'UNDER_REVIEW'
  | 'RESOLVED_PASSENGER'
  | 'RESOLVED_MERCHANT'
  | 'CLOSED'
  | 'REJECTED';

export type PaymentDisputeReason =
  | 'DUPLICATE_CHARGE'
  | 'AMOUNT_MISMATCH'
  | 'SERVICE_NOT_PROVIDED'
  | 'UNAUTHORIZED_CHARGE'
  | 'REFUND_NOT_RECEIVED'
  | 'OTHER';

export interface PaymentDispute {
  disputeId: string;
  tripId: string | null;
  passengerUid: string;
  driverUid: string | null;
  paystackReference: string | null;
  amountCentsDisputed: number;
  currency: 'ZAR';
  reason: PaymentDisputeReason;
  status: PaymentDisputeStatus;
  evidenceNotes: string;
  createdByUid: string;
  createdByRole: 'PASSENGER' | 'ADMIN' | 'FOUNDER' | 'SYSTEM';
  resolutionNotes: string | null;
  linkedRefundId: string | null;
  collectedLive: false;
  paid: false;
  idempotencyKey: string;
  createdAt: number;
  updatedAt: number;
  note: string;
}

const COL = 'payment_disputes';

const REASONS: PaymentDisputeReason[] = [
  'DUPLICATE_CHARGE',
  'AMOUNT_MISMATCH',
  'SERVICE_NOT_PROVIDED',
  'UNAUTHORIZED_CHARGE',
  'REFUND_NOT_RECEIVED',
  'OTHER',
];

/** Pure — validate create payload without I/O. */
export function validatePaymentDisputeCreate(input: {
  amountCentsDisputed: number;
  reason: string;
  idempotencyKey: string;
  evidenceNotes?: string;
}): { reason: PaymentDisputeReason; amountCentsDisputed: number; idempotencyKey: string; evidenceNotes: string } {
  const key = String(input.idempotencyKey || '').trim();
  if (key.length < 8) throw Object.assign(new Error('idempotencyKey min 8 characters required'), { status: 400 });
  const amount = Number(input.amountCentsDisputed);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw Object.assign(new Error('amountCentsDisputed must be a positive integer'), { status: 400 });
  }
  const reason = String(input.reason || '').trim().toUpperCase() as PaymentDisputeReason;
  if (!REASONS.includes(reason)) {
    throw Object.assign(new Error(`reason must be one of ${REASONS.join(', ')}`), { status: 400 });
  }
  return {
    reason,
    amountCentsDisputed: amount,
    idempotencyKey: key,
    evidenceNotes: String(input.evidenceNotes || '').trim().slice(0, 2000),
  };
}

export async function createPaymentDispute(input: {
  tripId?: string | null;
  passengerUid: string;
  driverUid?: string | null;
  paystackReference?: string | null;
  amountCentsDisputed: number;
  reason: string;
  evidenceNotes?: string;
  createdByUid: string;
  createdByRole: PaymentDispute['createdByRole'];
  idempotencyKey: string;
}): Promise<{ dispute: PaymentDispute; created: boolean }> {
  const v = validatePaymentDisputeCreate(input);
  const existing = await db.collection(COL).where('idempotencyKey', '==', v.idempotencyKey).limit(1).get();
  if (!existing.empty) {
    return { dispute: existing.docs[0].data() as PaymentDispute, created: false };
  }

  const now = Date.now();
  const disputeId = crypto.randomBytes(12).toString('hex');
  const dispute: PaymentDispute = {
    disputeId,
    tripId: input.tripId ? String(input.tripId) : null,
    passengerUid: input.passengerUid,
    driverUid: input.driverUid ?? null,
    paystackReference: input.paystackReference ? String(input.paystackReference) : null,
    amountCentsDisputed: v.amountCentsDisputed,
    currency: 'ZAR',
    reason: v.reason,
    status: 'OPEN',
    evidenceNotes: v.evidenceNotes,
    createdByUid: input.createdByUid,
    createdByRole: input.createdByRole,
    resolutionNotes: null,
    linkedRefundId: null,
    collectedLive: false,
    paid: false,
    idempotencyKey: v.idempotencyKey,
    createdAt: now,
    updatedAt: now,
    note: 'Dispute opened — not a refund. Wallet/trip paid state unchanged until an authorised refund confirms with provider evidence.',
  };

  await db.collection(COL).doc(disputeId).set(dispute);
  await db.collection('admin_audit_logs').add({
    action: 'PAYMENT_DISPUTE_OPENED',
    disputeId,
    tripId: dispute.tripId,
    amountCents: dispute.amountCentsDisputed,
    reason: dispute.reason,
    actorUid: input.createdByUid,
    createdAt: now,
  });

  return { dispute, created: true };
}

export async function listPaymentDisputesForAdmin(limit = 80): Promise<PaymentDispute[]> {
  const snap = await db.collection(COL).orderBy('createdAt', 'desc').limit(Math.min(200, Math.max(1, limit))).get();
  return snap.docs.map((d) => d.data() as PaymentDispute);
}

export async function patchPaymentDispute(input: {
  disputeId: string;
  adminUid: string;
  status: PaymentDisputeStatus;
  resolutionNotes?: string;
  linkedRefundId?: string | null;
}): Promise<PaymentDispute> {
  const allowed: PaymentDisputeStatus[] = [
    'OPEN',
    'UNDER_REVIEW',
    'RESOLVED_PASSENGER',
    'RESOLVED_MERCHANT',
    'CLOSED',
    'REJECTED',
  ];
  if (!allowed.includes(input.status)) {
    throw Object.assign(new Error('Invalid dispute status'), { status: 400 });
  }
  const ref = db.collection(COL).doc(input.disputeId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Dispute not found'), { status: 404 });
  const prev = snap.data() as PaymentDispute;
  const now = Date.now();
  const next: PaymentDispute = {
    ...prev,
    status: input.status,
    resolutionNotes: input.resolutionNotes != null ? String(input.resolutionNotes).slice(0, 2000) : prev.resolutionNotes,
    linkedRefundId: input.linkedRefundId !== undefined ? input.linkedRefundId : prev.linkedRefundId,
    updatedAt: now,
    paid: false,
    collectedLive: false,
    note:
      'Status updated. Opening/resolving a dispute does not move money — use trip refunds with provider evidence for ledger reversals.',
  };
  await ref.set(next, { merge: true });
  await db.collection('admin_audit_logs').add({
    action: 'PAYMENT_DISPUTE_PATCHED',
    disputeId: input.disputeId,
    status: input.status,
    actorUid: input.adminUid,
    createdAt: now,
  });
  return next;
}
