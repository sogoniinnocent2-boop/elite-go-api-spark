/**
 * Elite Go — Financial Ledger Service (Stage 6)
 *
 * All amounts are integer CENTS (ZAR).
 * Transactions are immutable. Corrections use explicit REVERSAL or ADJUSTMENT entries.
 *
 * Cash trips: driver collects cash from passenger. Elite Go's commission is owed
 *   separately — tracked as CASH_COMMISSION_OWED (not deducted from electronic balance).
 * Electronic trips: fare is settled through payment provider. Commission is deducted
 *   and driver net becomes withdrawable only after settlement confirmation.
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import crypto from 'crypto';
import { collectAll } from './firestoreScan';

// ─── Types ────────────────────────────────────────────────────────────────────

export type TransactionType =
  | 'TRIP_EARNING'           // driver gross fare credit
  | 'PLATFORM_COMMISSION'    // commission debit
  | 'TIP_CREDIT'             // tip credit (no commission)
  | 'CASH_COMMISSION_OWED'   // commission owed for cash trip (not an electronic deduction)
  | 'SETTLEMENT_RELEASE'     // move pending → available after provider settlement
  | 'SETTLEMENT_HOLD'        // reverse release / dispute hold (available → pending)
  | 'WITHDRAWAL'             // cash-out debit
  | 'WITHDRAWAL_FEE'         // early cash-out fee debit
  | 'ADJUSTMENT'             // manual adjustment (requires admin, audit required)
  | 'PROMO_REIMBURSEMENT'    // promo discount on a cash trip paid to the driver by the funder; already inside TRIP_EARNING gross
  | 'REVERSAL';              // reversal of a previous transaction

export type TransactionStatus = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REVERSED';
export type PaymentMethod = 'CASH' | 'ELECTRONIC' | 'TOKENS' | 'UNKNOWN';

export interface LedgerTransaction {
  transactionId: string;
  driverUid: string;
  type: TransactionType;
  amountCents: number;       // positive = credit, negative = debit
  currency: 'ZAR';
  tripId: string | null;
  withdrawalId: string | null;
  relatedTransactionId: string | null; // for reversals/adjustments
  description: string;
  status: TransactionStatus;
  paymentMethod: PaymentMethod;
  idempotencyKey: string;
  createdAt: number;         // Unix ms
  confirmedAt: number | null;
  auditRef: string;
}

export interface DriverWallet {
  driverUid: string;
  availableBalanceCents: number;   // withdrawable electronic earnings
  pendingBalanceCents: number;     // electronic earnings awaiting settlement
  cashCommissionOwedCents: number; // commission owed to Elite Go for cash trips
  totalEarnedCents: number;
  totalWithdrawnCents: number;
  currency: 'ZAR';
  updatedAt: number;
}

// ─── Wallet helpers ───────────────────────────────────────────────────────────

export async function getOrCreateWallet(driverUid: string): Promise<DriverWallet> {
  const ref = db.collection('driverWallets').doc(driverUid);
  const snap = await ref.get();
  if (snap.exists) return snap.data() as DriverWallet;

  const wallet: DriverWallet = {
    driverUid,
    availableBalanceCents: 0,
    pendingBalanceCents: 0,
    cashCommissionOwedCents: 0,
    totalEarnedCents: 0,
    totalWithdrawnCents: 0,
    currency: 'ZAR',
    updatedAt: Date.now(),
  };
  await ref.set(wallet);
  return wallet;
}

// ─── Core ledger write ────────────────────────────────────────────────────────

/**
 * Records a financial transaction and atomically updates the driver's wallet.
 * Idempotent — duplicate calls with the same key return the existing entry.
 */
/** Pure validation — used by tests and before any wallet mutation. */
export function assertIntegerCents(amountCents: number, field = 'amountCents'): void {
  if (!Number.isInteger(amountCents)) {
    throw new Error(`[Ledger] ${field} must be an integer, got ${amountCents}`);
  }
}

export function assertNonZeroIntegerCents(amountCents: number, field = 'amountCents'): void {
  assertIntegerCents(amountCents, field);
  if (amountCents === 0) {
    throw new Error(`[Ledger] ${field} must be non-zero`);
  }
}

/**
 * Linked reversal / adjustment — never silently edit a prior posted entry.
 * amountCents is the wallet delta (positive credit, negative debit).
 */
export async function recordLinkedCorrection(params: {
  driverUid: string;
  type: 'REVERSAL' | 'ADJUSTMENT';
  amountCents: number;
  description: string;
  relatedTransactionId: string;
  tripId?: string;
  withdrawalId?: string;
  paymentMethod?: PaymentMethod;
  idempotencyKey: string;
}): Promise<LedgerTransaction> {
  if (!params.relatedTransactionId || params.relatedTransactionId.trim().length < 4) {
    throw new Error('[Ledger] relatedTransactionId is required for REVERSAL/ADJUSTMENT');
  }
  assertNonZeroIntegerCents(params.amountCents);
  return recordTransaction(params.driverUid, params.type, params.amountCents, params.description, {
    tripId: params.tripId,
    withdrawalId: params.withdrawalId,
    relatedTransactionId: params.relatedTransactionId.trim(),
    paymentMethod: params.paymentMethod,
    idempotencyKey: params.idempotencyKey,
  });
}

export async function recordTransaction(
  driverUid: string,
  type: TransactionType,
  amountCents: number,
  description: string,
  options: {
    tripId?: string;
    withdrawalId?: string;
    relatedTransactionId?: string;
    paymentMethod?: PaymentMethod;
    idempotencyKey?: string;
    status?: TransactionStatus;
  } = {}
): Promise<LedgerTransaction> {
  assertIntegerCents(amountCents);
  if (type === 'REVERSAL' || type === 'ADJUSTMENT' || type === 'PROMO_REIMBURSEMENT') {
    assertNonZeroIntegerCents(amountCents);
  }
  if ((type === 'REVERSAL' || type === 'ADJUSTMENT') && options.relatedTransactionId != null) {
    if (String(options.relatedTransactionId).trim().length < 4) {
      throw new Error('[Ledger] relatedTransactionId must be at least 4 characters when provided');
    }
  }

  const idempotencyKey = options.idempotencyKey ?? `${type}-${driverUid}-${options.tripId ?? 'no-trip'}-${Date.now()}`;
  const txId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);

  // Idempotency check
  const existing = await db.collection('driverTransactions').doc(txId).get();
  if (existing.exists) return existing.data() as LedgerTransaction;

  const tx: LedgerTransaction = {
    transactionId: txId,
    driverUid,
    type,
    amountCents,
    currency: 'ZAR',
    tripId: options.tripId ?? null,
    withdrawalId: options.withdrawalId ?? null,
    relatedTransactionId: options.relatedTransactionId ?? null,
    description,
    status: options.status ?? 'CONFIRMED',
    paymentMethod: options.paymentMethod ?? 'UNKNOWN',
    idempotencyKey,
    createdAt: Date.now(),
    confirmedAt: Date.now(),
    auditRef: `TXN-${txId.slice(0, 8).toUpperCase()}`,
  };

  // Atomic: write transaction + update wallet
  const walletRef = db.collection('driverWallets').doc(driverUid);
  const txRef = db.collection('driverTransactions').doc(txId);

  await db.runTransaction(async (t) => {
    const walletSnap = await t.get(walletRef);
    const wallet: DriverWallet = walletSnap.exists
      ? (walletSnap.data() as DriverWallet)
      : {
          driverUid,
          availableBalanceCents: 0,
          pendingBalanceCents: 0,
          cashCommissionOwedCents: 0,
          totalEarnedCents: 0,
          totalWithdrawnCents: 0,
          currency: 'ZAR',
          updatedAt: 0,
        };

    // Apply wallet update based on transaction type
    const walletUpdate: Partial<DriverWallet> & { updatedAt: number } = { updatedAt: Date.now() };

    switch (type) {
      case 'TRIP_EARNING':
        // Electronic: pending until verified provider settlement. Cash: tracking only.
        if (options.paymentMethod === 'CASH') {
          walletUpdate.totalEarnedCents = wallet.totalEarnedCents + amountCents;
          // Cash earnings are NOT Elite Go-held funds and are not withdrawable here
        } else {
          walletUpdate.pendingBalanceCents = wallet.pendingBalanceCents + amountCents;
          walletUpdate.totalEarnedCents = wallet.totalEarnedCents + amountCents;
        }
        break;

      case 'PLATFORM_COMMISSION':
        // Electronic commission reduces pending (not yet withdrawable) balance
        if (options.paymentMethod === 'CASH') {
          // Cash commission is tracked via CASH_COMMISSION_OWED — no electronic debit
        } else {
          walletUpdate.pendingBalanceCents = wallet.pendingBalanceCents + amountCents; // amountCents negative
        }
        break;

      case 'TIP_CREDIT':
        // Tips on electronic trips stay pending until settlement; cash tips are driver-held
        if (options.paymentMethod === 'CASH') {
          walletUpdate.totalEarnedCents = wallet.totalEarnedCents + amountCents;
        } else {
          walletUpdate.pendingBalanceCents = wallet.pendingBalanceCents + amountCents;
          walletUpdate.totalEarnedCents = wallet.totalEarnedCents + amountCents;
        }
        break;

      case 'CASH_COMMISSION_OWED':
        // Track cash commission owed separately (positive = owed to platform)
        walletUpdate.cashCommissionOwedCents = wallet.cashCommissionOwedCents + amountCents;
        break;

      case 'SETTLEMENT_RELEASE': {
        // amountCents = net amount to make withdrawable; must not exceed pending
        const release = Math.abs(amountCents);
        if (wallet.pendingBalanceCents < release) {
          throw new Error(
            `[Ledger] Cannot release ${release} cents — pending only ${wallet.pendingBalanceCents}.`
          );
        }
        walletUpdate.pendingBalanceCents = wallet.pendingBalanceCents - release;
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + release;
        break;
      }

      case 'SETTLEMENT_HOLD': {
        // Dispute / reverse settlement: move available back to pending
        const hold = Math.abs(amountCents);
        if (wallet.availableBalanceCents < hold) {
          throw new Error(
            `[Ledger] Cannot hold ${hold} cents — available only ${wallet.availableBalanceCents}.`
          );
        }
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents - hold;
        walletUpdate.pendingBalanceCents = wallet.pendingBalanceCents + hold;
        break;
      }

      case 'WITHDRAWAL':
        // Only settled (available) funds may be withdrawn
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + amountCents; // amountCents is negative
        walletUpdate.totalWithdrawnCents = wallet.totalWithdrawnCents + Math.abs(amountCents);
        break;

      case 'WITHDRAWAL_FEE':
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + amountCents; // negative
        break;

      case 'ADJUSTMENT':
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + amountCents;
        if (amountCents > 0) walletUpdate.totalEarnedCents = wallet.totalEarnedCents + amountCents;
        break;

      case 'PROMO_REIMBURSEMENT':
        // Payable to the driver, but not new earnings: the cash-trip TRIP_EARNING gross already includes it.
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + amountCents;
        break;

      case 'REVERSAL':
        walletUpdate.availableBalanceCents = wallet.availableBalanceCents + amountCents;
        break;
    }

    t.set(txRef, tx);
    t.set(walletRef, { ...wallet, ...walletUpdate }, { merge: true });
  });

  return tx;
}

// ─── Trip completion ledger entries ──────────────────────────────────────────

/**
 * Records the full financial settlement for a completed trip.
 * Called by completeTripTrusted after the status update.
 */
export async function recordTripCompletion(params: {
  driverUid: string;
  tripId: string;
  grossFareCents: number;
  commissionAmountCents: number;
  driverNetCents: number;
  tipsCents: number;
  paymentMethod: PaymentMethod;
  commissionRateType: string;
}): Promise<void> {
  const { driverUid, tripId, grossFareCents, commissionAmountCents, driverNetCents, tipsCents, paymentMethod, commissionRateType } = params;

  // Always record TRIP_EARNING so Today's Earnings / trip counts stay accurate.
  // Cash: totalEarned tracking only (not withdrawable). Electronic: pending balance.
  await recordTransaction(
    driverUid, 'TRIP_EARNING', grossFareCents,
    `Gross fare for completed trip ${tripId}`,
    { tripId, paymentMethod, idempotencyKey: `EARNING-${tripId}` }
  );

  if (paymentMethod === 'CASH') {
    // Cash trip: driver collects fare directly, owes commission to Elite Go
    await recordTransaction(
      driverUid, 'CASH_COMMISSION_OWED', commissionAmountCents,
      `Cash commission owed for trip ${tripId} (${commissionRateType})`,
      { tripId, paymentMethod, idempotencyKey: `CASH_COMM-${tripId}` }
    );
  } else {
    // Electronic trip: commission debited from pending
    await recordTransaction(
      driverUid, 'PLATFORM_COMMISSION', -commissionAmountCents,
      `Platform commission (${commissionRateType}) for trip ${tripId}`,
      { tripId, paymentMethod, idempotencyKey: `COMMISSION-${tripId}` }
    );
  }

  if (tipsCents > 0) {
    await recordTransaction(
      driverUid, 'TIP_CREDIT', tipsCents,
      `Tip for trip ${tripId}`,
      { tripId, paymentMethod, idempotencyKey: `TIP-${tripId}` }
    );
  }
}

// ─── Balance query ─────────────────────────────────────────────────────────────

export async function getDriverBalance(driverUid: string): Promise<DriverWallet> {
  return getOrCreateWallet(driverUid);
}

// ─── Transaction history ──────────────────────────────────────────────────────

/**
 * EVERY ledger row of a driver inside [fromMs, toMs] (cursor-paginated, no fixed cap).
 * Statements, reconciliation and any total must use this, not getDriverTransactions(…, N):
 * that returns only the newest N rows, so a busy driver's period figures were silently partial.
 */
export async function getDriverTransactionsInPeriod(
  driverUid: string,
  fromMs: number,
  toMs: number
): Promise<LedgerTransaction[]> {
  const base = db.collection('driverTransactions').where('driverUid', '==', driverUid);
  let docs: FirebaseFirestore.QueryDocumentSnapshot[];
  try {
    docs = await collectAll(base.where('createdAt', '>=', fromMs).where('createdAt', '<=', toMs).orderBy('createdAt', 'desc'), {
      label: 'driver-transactions-in-period',
      ceiling: 100000,
    });
  } catch (err) {
    const msg = String((err as { message?: string })?.message || err);
    if (!/requires an index|FAILED_PRECONDITION/i.test(msg)) throw err;
    // Composite index still building (Spark/staging): read the driver's rows and range-filter in memory.
    docs = (await collectAll(base, { label: 'driver-transactions-in-period-noindex', ceiling: 100000 })).filter((d) => {
      const at = Number((d.data() as LedgerTransaction).createdAt || 0);
      return at >= fromMs && at <= toMs;
    });
  }
  return docs.map((d) => d.data() as LedgerTransaction);
}

export async function getDriverTransactions(
  driverUid: string,
  limitN = 50
): Promise<LedgerTransaction[]> {
  const snap = await db
    .collection('driverTransactions')
    .where('driverUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(limitN)
    .get()
    .catch(async (err: unknown) => {
      const msg = String((err as { message?: string })?.message || err);
      if (!/requires an index|FAILED_PRECONDITION/i.test(msg)) throw err;
      // Spark staging may lack the composite index while it builds — sort in memory.
      const fallback = await db.collection('driverTransactions').where('driverUid', '==', driverUid).limit(Math.max(limitN * 2, 100)).get();
      const docs = [...fallback.docs].sort(
        (a, b) => Number((b.data() as LedgerTransaction).createdAt || 0) - Number((a.data() as LedgerTransaction).createdAt || 0)
      );
      return { docs: docs.slice(0, limitN) } as FirebaseFirestore.QuerySnapshot;
    });
  return snap.docs.map((d) => d.data() as LedgerTransaction);
}
