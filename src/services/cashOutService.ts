/**
 * Elite Go — Cash-Out Service (Stage 6)
 *
 * Weekly cash-out schedule: every Thursday, Africa/Johannesburg timezone.
 * Early cash-out: R3 fee (300 cents) applies on any other day.
 * Failed withdrawals: no fee applied.
 * Idempotency: prevents duplicate withdrawal requests.
 * Bank transfer provider is UNAVAILABLE until PAYOUT_PROVIDER_ENABLED + credentials.
 * Never mark PAID without provider evidence (confirmWithdrawalPaid).
 */

import { db } from '../config/firebase';
import crypto from 'crypto';
import { recordTransaction } from './ledgerService';
import { assertNotProductionForEmulatorShortcut, isProductionRuntime } from './runtimeMode';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';

/** Pure readiness — bank/Paystack transfer to driver. */
export function payoutProviderReadiness(): {
  status: 'UNAVAILABLE' | 'SANDBOX_ONLY' | 'LIVE_BLOCKED' | 'LIVE_ENABLED';
  bankTransferConfigured: boolean;
  note: string;
} {
  const bankConfigured =
    !!process.env.PAYOUT_PROVIDER_ENABLED &&
    String(process.env.PAYOUT_PROVIDER_ENABLED).toLowerCase() === 'true' &&
    !!String(process.env.PAYOUT_PROVIDER_API_KEY || '').trim();
  if (!bankConfigured) {
    return {
      status: 'UNAVAILABLE',
      bankTransferConfigured: false,
      note:
        'Driver bank transfer provider UNAVAILABLE. Withdrawals reserve ledger balance and await admin review; funds are not paid until a configured provider confirms.',
    };
  }
  if (!LIVE_CHARGING_ENABLED) {
    return {
      status: 'SANDBOX_ONLY',
      bankTransferConfigured: true,
      note: 'Payout provider credentials present but LIVE_CHARGING_ENABLED=false — no live bank transfers.',
    };
  }
  return {
    status: 'LIVE_ENABLED',
    bankTransferConfigured: true,
    note: 'Live payout provider enabled — still requires provider confirmation before PAID.',
  };
}

// ─── Constants ────────────────────────────────────────────────────────────────

export const EARLY_CASHOUT_FEE_CENTS = 300;  // R3.00
export const MIN_WITHDRAWAL_CENTS = 100;      // R1.00 minimum
export const JOHANNESBURG_OFFSET_HOURS = 2;  // UTC+2 (SAST, no DST)

// ─── Types ────────────────────────────────────────────────────────────────────

export type WithdrawalStatus = 'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED';

export interface Withdrawal {
  withdrawalId: string;
  driverUid: string;
  requestedAmountCents: number;
  feeCents: number;
  netAmountCents: number;        // requestedAmountCents - feeCents
  currency: 'ZAR';
  isEarlyCashOut: boolean;
  isThursdayCashOut: boolean;
  status: WithdrawalStatus;
  requestedAt: number;           // Unix ms
  processedAt: number | null;
  providerReference: string | null;
  failureReason: string | null;
  idempotencyKey: string;
  auditRef: string;
}

// ─── Timezone helpers ─────────────────────────────────────────────────────────

/**
 * Returns true if the given Unix timestamp (ms) falls on a Thursday
 * in Africa/Johannesburg (UTC+2, no DST).
 */
export function isThursdayInJohannesburg(nowMs: number = Date.now()): boolean {
  // Africa/Johannesburg is UTC+2 year-round (no DST)
  const joziOffsetMs = JOHANNESBURG_OFFSET_HOURS * 60 * 60 * 1000;
  const joziMs = nowMs + joziOffsetMs;
  const day = new Date(joziMs).getUTCDay(); // 0=Sun ... 4=Thu ... 6=Sat
  return day === 4; // Thursday
}

/**
 * Returns the next Thursday midnight (00:00:00) in Johannesburg time, as Unix ms UTC.
 * Used to inform the driver of the next free cash-out window.
 */
export function nextThursdayMidnightJoziMs(fromMs: number = Date.now()): number {
  const joziOffsetMs = JOHANNESBURG_OFFSET_HOURS * 60 * 60 * 1000;
  const joziMs = fromMs + joziOffsetMs;
  const joziDate = new Date(joziMs);
  const dayOfWeek = joziDate.getUTCDay(); // 0=Sun ... 4=Thu
  const daysUntilThursday = ((4 - dayOfWeek + 7) % 7) || 7;
  // Set to next Thursday 00:00 Jozi
  const nextThurJozi = new Date(joziMs);
  nextThurJozi.setUTCDate(nextThurJozi.getUTCDate() + daysUntilThursday);
  nextThurJozi.setUTCHours(0, 0, 0, 0);
  // Convert back to UTC
  return nextThurJozi.getTime() - joziOffsetMs;
}

// ─── Request withdrawal ───────────────────────────────────────────────────────

export async function requestWithdrawal(
  driverUid: string,
  requestedAmountCents: number,
  idempotencyKey: string,
  nowMs: number = Date.now()
): Promise<Withdrawal> {
  if (!Number.isInteger(requestedAmountCents) || requestedAmountCents < MIN_WITHDRAWAL_CENTS) {
    throw new Error(`Minimum withdrawal is R${(MIN_WITHDRAWAL_CENTS / 100).toFixed(2)}.`);
  }

  const isThursday = isThursdayInJohannesburg(nowMs);
  const feeCents = isThursday ? 0 : EARLY_CASHOUT_FEE_CENTS;
  const netAmountCents = requestedAmountCents - feeCents;

  if (netAmountCents <= 0) {
    throw new Error('Requested amount is less than the early cash-out fee.');
  }

  // Idempotent replay for the same client key
  const existingSnap = await db
    .collection('withdrawals')
    .where('driverUid', '==', driverUid)
    .where('idempotencyKey', '==', idempotencyKey)
    .limit(1)
    .get();
  if (!existingSnap.empty) {
    return existingSnap.docs[0].data() as Withdrawal;
  }

  // Block concurrent open withdrawals (PENDING or PROCESSING)
  const openSnap = await db
    .collection('withdrawals')
    .where('driverUid', '==', driverUid)
    .where('status', 'in', ['PENDING', 'PROCESSING'])
    .limit(1)
    .get();
  if (!openSnap.empty) {
    throw new Error('You already have a pending withdrawal request. Wait for it to complete before requesting another.');
  }

  const withdrawalId = crypto.randomBytes(12).toString('hex');
  const withdrawal: Withdrawal = {
    withdrawalId,
    driverUid,
    requestedAmountCents,
    feeCents,
    netAmountCents,
    currency: 'ZAR',
    isEarlyCashOut: !isThursday,
    isThursdayCashOut: isThursday,
    status: 'PENDING',
    requestedAt: nowMs,
    processedAt: null,
    providerReference: null,
    failureReason: null,
    idempotencyKey,
    auditRef: `WD-${withdrawalId.slice(0, 8).toUpperCase()}`,
  };

  const walletRef = db.collection('driverWallets').doc(driverUid);
  const withdrawalRef = db.collection('withdrawals').doc(withdrawalId);

  // Transaction locks the wallet + creates the withdrawal doc. Balance mutation
  // remains solely in recordTransaction (idempotent) to avoid double-debit.
  await db.runTransaction(async (tx) => {
    const walletSnap = await tx.get(walletRef);
    const availableCents: number = walletSnap.data()?.availableBalanceCents ?? 0;
    if (availableCents < requestedAmountCents) {
      throw new Error(
        `Insufficient balance. Available: R${(availableCents / 100).toFixed(2)}, Requested: R${(requestedAmountCents / 100).toFixed(2)}.`
      );
    }
    const lock = walletSnap.data()?.openWithdrawalId;
    if (lock) {
      throw new Error('You already have a pending withdrawal request. Wait for it to complete before requesting another.');
    }
    tx.set(withdrawalRef, withdrawal);
    tx.set(
      walletRef,
      {
        openWithdrawalId: withdrawalId,
        updatedAt: nowMs,
      },
      { merge: true }
    );
  });

  // Ledger writes remain idempotent by key (outside txn is safe due to unique WD-* keys).
  await recordTransaction(
    driverUid, 'WITHDRAWAL', -netAmountCents,
    `Withdrawal request ${withdrawalId} (net to driver)`,
    { withdrawalId, idempotencyKey: `WD-DEBIT-${withdrawalId}` }
  );

  if (feeCents > 0) {
    await recordTransaction(
      driverUid, 'WITHDRAWAL_FEE', -feeCents,
      `Early cash-out fee reserved for withdrawal ${withdrawalId}`,
      { withdrawalId, idempotencyKey: `WD-FEE-${withdrawalId}` }
    );
  }

  return withdrawal;
}

// ─── Process withdrawal (stub — no real payout) ──────────────────────────────

/**
 * Moves a PENDING withdrawal to PROCESSING while awaiting provider confirmation.
 * Does NOT mark PAID — that requires confirmWithdrawalPaid with provider evidence.
 */
export async function submitWithdrawalToProvider(withdrawalId: string): Promise<Withdrawal> {
  const ref = db.collection('withdrawals').doc(withdrawalId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Withdrawal not found.');
  const w = snap.data() as Withdrawal;
  if (w.status !== 'PENDING' && w.status !== 'PROCESSING') {
    throw new Error(`Withdrawal is already in status: ${w.status}.`);
  }
  const readiness = payoutProviderReadiness();
  if (w.status === 'PENDING') {
    await ref.update({
      status: 'PROCESSING',
      submittedAt: Date.now(),
      payoutProviderStatus: readiness.status,
      payoutProviderNote: readiness.note,
      // Explicit: reservation ≠ bank credit
      payoutClaim: readiness.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AWAITING_PROVIDER',
    });
  }
  return {
    ...w,
    status: 'PROCESSING',
  };
}

/**
 * Marks withdrawal PAID only when a real provider reference is supplied.
 * Production cannot use emulator auto-confirm.
 */
export async function confirmWithdrawalPaid(
  withdrawalId: string,
  providerReference: string
): Promise<Withdrawal> {
  if (!providerReference || providerReference.trim().length < 4) {
    throw new Error('providerReference required — payout cannot be marked PAID without provider confirmation.');
  }
  if (providerReference.startsWith('STUB-') || providerReference.startsWith('EMULATOR-')) {
    assertNotProductionForEmulatorShortcut('confirmWithdrawalPaid(emulator-ref)');
  }

  const ref = db.collection('withdrawals').doc(withdrawalId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Withdrawal not found.');
  const w = snap.data() as Withdrawal;
  if (w.status === 'PAID') return w;
  if (w.status !== 'PENDING' && w.status !== 'PROCESSING') {
    throw new Error(`Cannot mark PAID from status ${w.status}.`);
  }

  await ref.update({
    status: 'PAID',
    processedAt: Date.now(),
    providerReference,
  });
  await db.collection('driverWallets').doc(w.driverUid).set(
    { openWithdrawalId: null, updatedAt: Date.now() },
    { merge: true }
  );
  return { ...w, status: 'PAID', processedAt: Date.now(), providerReference };
}

/**
 * Resolve net/fee for reversal when older or seeded docs used alternate field names.
 * Prefer canonical netAmountCents; fall back to requestedAmountCents / amountCents.
 */
function resolveWithdrawalAmounts(w: Withdrawal & { amountCents?: number }): {
  netAmountCents: number;
  feeCents: number;
} {
  const feeCents = Number.isInteger(w.feeCents) && (w.feeCents as number) >= 0 ? (w.feeCents as number) : 0;
  if (Number.isInteger(w.netAmountCents) && (w.netAmountCents as number) > 0) {
    return { netAmountCents: w.netAmountCents as number, feeCents };
  }
  const requested =
    Number.isInteger(w.requestedAmountCents) && (w.requestedAmountCents as number) > 0
      ? (w.requestedAmountCents as number)
      : Number.isInteger(w.amountCents) && (w.amountCents as number) > 0
        ? (w.amountCents as number)
        : NaN;
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new Error(
      `[CashOut] Cannot reverse withdrawal ${w.withdrawalId}: missing netAmountCents / requestedAmountCents / amountCents`
    );
  }
  const net = Math.max(0, requested - feeCents);
  if (net <= 0) {
    throw new Error(`[CashOut] Cannot reverse withdrawal ${w.withdrawalId}: net amount is not positive`);
  }
  return { netAmountCents: net, feeCents };
}

/**
 * Fail a withdrawal and reverse reserved net + fee (failed withdrawal = no fee kept).
 */
export async function failWithdrawal(
  withdrawalId: string,
  failureReason: string
): Promise<Withdrawal> {
  const ref = db.collection('withdrawals').doc(withdrawalId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Withdrawal not found.');
  const w = snap.data() as Withdrawal & { amountCents?: number };
  if (w.status === 'PAID') throw new Error('Cannot fail a PAID withdrawal — use explicit reversal.');
  if (w.status === 'FAILED') return w;

  const { netAmountCents, feeCents } = resolveWithdrawalAmounts(w);

  await ref.update({
    status: 'FAILED',
    processedAt: Date.now(),
    failureReason,
    // Backfill canonical amounts when rejecting legacy/seeded docs so audit/ledger stay coherent.
    ...(Number.isInteger(w.netAmountCents) ? {} : { netAmountCents, feeCents }),
  });
  await db.collection('driverWallets').doc(w.driverUid).set(
    { openWithdrawalId: null, updatedAt: Date.now() },
    { merge: true }
  );

  await recordTransaction(
    w.driverUid, 'REVERSAL', netAmountCents,
    `Reversal of failed withdrawal ${withdrawalId}`,
    { withdrawalId, idempotencyKey: `WD-REVERSAL-${withdrawalId}` }
  );

  if (feeCents > 0) {
    await recordTransaction(
      w.driverUid, 'REVERSAL', feeCents,
      `Fee reversal for failed withdrawal ${withdrawalId}`,
      { withdrawalId, idempotencyKey: `WD-FEE-REVERSAL-${withdrawalId}` }
    );
  }

  return { ...w, netAmountCents, feeCents, status: 'FAILED', failureReason };
}

/**
 * Emulator-only helper used by tests. Production throws.
 * @deprecated Prefer confirmWithdrawalPaid / failWithdrawal in application code.
 */
export async function processWithdrawal(
  withdrawalId: string,
  simulateSuccess = true
): Promise<Withdrawal> {
  if (isProductionRuntime()) {
    throw new Error(
      'PRODUCTION_BLOCKED: processWithdrawal(simulate) cannot run in production. ' +
      'Use confirmWithdrawalPaid with provider evidence.'
    );
  }
  assertNotProductionForEmulatorShortcut('processWithdrawal');
  await submitWithdrawalToProvider(withdrawalId);
  if (simulateSuccess) {
    return confirmWithdrawalPaid(withdrawalId, `EMULATOR-PAYOUT-${withdrawalId.slice(0, 8)}`);
  }
  return failWithdrawal(withdrawalId, 'Provider declined (emulator simulated)');
}

// ─── History ──────────────────────────────────────────────────────────────────

/**
 * Finance review. Does NOT mark money as paid.
 * APPROVE records admin intent only (status stays PENDING until a real provider payout).
 * REJECT fails the withdrawal and reverses held funds via failWithdrawal.
 */
export async function reviewWithdrawal(
  withdrawalId: string,
  adminUid: string,
  decision: 'APPROVE' | 'REJECT',
  note?: string
): Promise<Withdrawal & { adminReviewStatus: string }> {
  const ref = db.collection('withdrawals').doc(withdrawalId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Withdrawal not found.');
  const w = snap.data() as Withdrawal;
  if (w.status !== 'PENDING') {
    throw new Error(`FAILED_PRECONDITION: Withdrawal is ${w.status}, not PENDING.`);
  }
  const now = Date.now();
  if (decision === 'REJECT') {
    const failed = await failWithdrawal(withdrawalId, note || 'Rejected by finance admin');
    await ref.set(
      {
        adminReviewStatus: 'REJECTED',
        adminReviewedBy: adminUid,
        adminReviewedAt: now,
        adminReviewNote: note || null,
      },
      { merge: true }
    );
    await db.collection('admin_audit_logs').add({
      action: 'WITHDRAWAL_REJECTED',
      withdrawalId,
      adminUid,
      note: note || null,
      createdAt: now,
    });
    return { ...failed, adminReviewStatus: 'REJECTED' };
  }
  await ref.set(
    {
      adminReviewStatus: 'APPROVED_AWAITING_PROVIDER',
      adminReviewedBy: adminUid,
      adminReviewedAt: now,
      adminReviewNote: note || null,
      payoutClaim: 'NOT_PAID',
    },
    { merge: true }
  );
  await db.collection('admin_audit_logs').add({
    action: 'WITHDRAWAL_APPROVED_AWAITING_PROVIDER',
    withdrawalId,
    adminUid,
    note: note || 'Approval does not mean funds were paid.',
    createdAt: now,
  });
  const fresh = (await ref.get()).data() as Withdrawal;
  return { ...fresh, adminReviewStatus: 'APPROVED_AWAITING_PROVIDER' };
}

export async function listWithdrawalsForAdmin(limitN = 40): Promise<Array<Record<string, unknown>>> {
  const snap = await db.collection('withdrawals').orderBy('requestedAt', 'desc').limit(limitN).get();
  return snap.docs.map((d) => ({ withdrawalId: d.id, ...d.data() }));
}

export async function getWithdrawalHistory(
  driverUid: string,
  limitN = 20
): Promise<Withdrawal[]> {
  const snap = await db
    .collection('withdrawals')
    .where('driverUid', '==', driverUid)
    .orderBy('requestedAt', 'desc')
    .limit(limitN)
    .get();
  return snap.docs.map((d) => d.data() as Withdrawal);
}
