/**
 * Elite Go — Trip-to-Ledger Reconciliation (Stage 6 closure)
 *
 * Completed trips persist a financial completion event that can be retried
 * after API restart. Ledger writes remain idempotent. Events are never marked
 * settled when required ledger entries are missing.
 */

import { db } from '../config/firebase';
import { recordTripCompletion, PaymentMethod } from './ledgerService';

export type FinancialEventStatus = 'PENDING' | 'LEDGER_WRITTEN' | 'FAILED';

export interface TripFinancialEvent {
  eventId: string;
  tripId: string;
  driverUid: string;
  status: FinancialEventStatus;
  paymentMethod: PaymentMethod;
  grossFareCents: number;
  commissionAmountCents: number;
  driverNetCents: number;
  tipsCents: number;
  commissionRateType: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  ledgerVerifiedAt: number | null;
}

const MAX_ATTEMPTS = 8;

export async function enqueueTripFinancialEvent(params: {
  tripId: string;
  driverUid: string;
  paymentMethod: PaymentMethod;
  grossFareCents: number;
  commissionAmountCents: number;
  driverNetCents: number;
  tipsCents?: number;
  commissionRateType: string;
}): Promise<TripFinancialEvent> {
  const eventId = `fin-${params.tripId}`;
  const ref = db.collection('tripFinancialEvents').doc(eventId);
  const existing = await ref.get();
  if (existing.exists) {
    return existing.data() as TripFinancialEvent;
  }

  const now = Date.now();
  const event: TripFinancialEvent = {
    eventId,
    tripId: params.tripId,
    driverUid: params.driverUid,
    status: 'PENDING',
    paymentMethod: params.paymentMethod,
    grossFareCents: params.grossFareCents,
    commissionAmountCents: params.commissionAmountCents,
    driverNetCents: params.driverNetCents,
    tipsCents: params.tipsCents ?? 0,
    commissionRateType: params.commissionRateType,
    attempts: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ledgerVerifiedAt: null,
  };
  await ref.set(event);
  return event;
}

async function verifyLedgerEntries(tripId: string, paymentMethod: PaymentMethod): Promise<boolean> {
  if (paymentMethod === 'CASH') {
    const cash = await db.collection('driverTransactions')
      .where('tripId', '==', tripId)
      .where('type', '==', 'CASH_COMMISSION_OWED')
      .limit(1)
      .get();
    return !cash.empty;
  }

  const earning = await db.collection('driverTransactions')
    .where('tripId', '==', tripId)
    .where('type', '==', 'TRIP_EARNING')
    .limit(1)
    .get();
  const commission = await db.collection('driverTransactions')
    .where('tripId', '==', tripId)
    .where('type', '==', 'PLATFORM_COMMISSION')
    .limit(1)
    .get();
  return !earning.empty && !commission.empty;
}

/**
 * Process a single financial event: write ledger (idempotent) and verify entries.
 * Never marks LEDGER_WRITTEN if verification fails.
 */
export async function processTripFinancialEvent(eventId: string): Promise<TripFinancialEvent> {
  const ref = db.collection('tripFinancialEvents').doc(eventId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`Financial event ${eventId} not found.`);
  let event = snap.data() as TripFinancialEvent;

  if (event.status === 'LEDGER_WRITTEN') return event;

  const attempts = event.attempts + 1;
  try {
    await recordTripCompletion({
      driverUid: event.driverUid,
      tripId: event.tripId,
      grossFareCents: event.grossFareCents,
      commissionAmountCents: event.commissionAmountCents,
      driverNetCents: event.driverNetCents,
      tipsCents: event.tipsCents,
      paymentMethod: event.paymentMethod,
      commissionRateType: event.commissionRateType,
    });

    const ok = await verifyLedgerEntries(event.tripId, event.paymentMethod);
    if (!ok) {
      event = {
        ...event,
        status: 'FAILED',
        attempts,
        lastError: 'Ledger write completed but required entries missing on verification.',
        updatedAt: Date.now(),
        ledgerVerifiedAt: null,
      };
      await ref.set(event);
      return event;
    }

    event = {
      ...event,
      status: 'LEDGER_WRITTEN',
      attempts,
      lastError: null,
      updatedAt: Date.now(),
      ledgerVerifiedAt: Date.now(),
    };
    await ref.set(event);
    return event;
  } catch (err: any) {
    event = {
      ...event,
      status: attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING',
      attempts,
      lastError: err?.message ?? String(err),
      updatedAt: Date.now(),
      ledgerVerifiedAt: null,
    };
    await ref.set(event);
    return event;
  }
}

/** Retry all PENDING / retryable FAILED events (e.g. after API restart). */
export async function retryPendingFinancialEvents(limitN = 50): Promise<{
  processed: number;
  written: number;
  failed: number;
}> {
  const snap = await db
    .collection('tripFinancialEvents')
    .where('status', 'in', ['PENDING', 'FAILED'])
    .limit(limitN)
    .get();

  let written = 0;
  let failed = 0;
  for (const doc of snap.docs) {
    const ev = doc.data() as TripFinancialEvent;
    if (ev.status === 'FAILED' && ev.attempts >= MAX_ATTEMPTS) {
      failed++;
      continue;
    }
    const result = await processTripFinancialEvent(doc.id);
    if (result.status === 'LEDGER_WRITTEN') written++;
    else if (result.status === 'FAILED') failed++;
  }
  return { processed: snap.size, written, failed };
}

export interface ReconciliationReport {
  generatedAt: number;
  completedTripsWithoutLedger: Array<{ tripId: string; driverUid: string; completedAt: number }>;
  pendingFinancialEvents: TripFinancialEvent[];
  failedFinancialEvents: TripFinancialEvent[];
  pendingElectronicSettlements: Array<{ tripId: string; driverUid: string; pendingHintCents: number }>;
  cashCommissionOutstandingCents: number;
  withdrawalsPending: number;
  withdrawalsFailed: number;
  duplicateLedgerHints: Array<{ tripId: string; type: string; count: number }>;
  statementMismatchHints: Array<{ statementId: string; statementNumber: string; reason: string }>;
}

export async function buildReconciliationReport(): Promise<ReconciliationReport> {
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;

  const tripsSnap = await db
    .collection('trips')
    .where('status', '==', 'COMPLETED')
    .where('completedAt', '>=', thirtyDaysAgo)
    .limit(300)
    .get();

  const completedTripsWithoutLedger: ReconciliationReport['completedTripsWithoutLedger'] = [];
  const pendingElectronicSettlements: ReconciliationReport['pendingElectronicSettlements'] = [];

  for (const doc of tripsSnap.docs) {
    const t = doc.data();
    const tripId = doc.id;
    const paymentMethod = (t.paymentMethod as PaymentMethod) ?? 'CASH';
    const ok = await verifyLedgerEntries(tripId, paymentMethod);
    if (!ok) {
      completedTripsWithoutLedger.push({
        tripId,
        driverUid: t.driverUid ?? '',
        completedAt: t.completedAt ?? 0,
      });
    }
    if (paymentMethod === 'ELECTRONIC' && t.electronicSettlementStatus !== 'CONFIRMED') {
      const company = await db.collection('company_trip_financials').doc(tripId).get();
      const net = company.data()?.driverNetCents;
      pendingElectronicSettlements.push({
        tripId,
        driverUid: t.driverUid ?? '',
        pendingHintCents: typeof net === 'number' ? net : 0,
      });
    }
  }

  const pendingEv = await db.collection('tripFinancialEvents').where('status', '==', 'PENDING').limit(100).get();
  const failedEv = await db.collection('tripFinancialEvents').where('status', '==', 'FAILED').limit(100).get();

  const wallets = await db.collection('driverWallets').limit(200).get();
  let cashCommissionOutstandingCents = 0;
  wallets.docs.forEach((d) => {
    cashCommissionOutstandingCents += d.data().cashCommissionOwedCents ?? 0;
  });

  const wdPending = await db.collection('withdrawals').where('status', '==', 'PENDING').get();
  const wdFailed = await db.collection('withdrawals').where('status', '==', 'FAILED').limit(100).get();

  // Duplicate ledger hints: same tripId+type appearing more than once (should be rare due to idempotency)
  const duplicateLedgerHints: ReconciliationReport['duplicateLedgerHints'] = [];
  const txSnap = await db.collection('driverTransactions').orderBy('createdAt', 'desc').limit(400).get();
  const counts = new Map<string, number>();
  txSnap.docs.forEach((d) => {
    const data = d.data();
    if (!data.tripId) return;
    const key = `${data.tripId}::${data.type}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  counts.forEach((count, key) => {
    if (count > 1) {
      const [tripId, type] = key.split('::');
      duplicateLedgerHints.push({ tripId, type, count });
    }
  });

  // Statement vs ledger mismatch (gross check for recent statements)
  const statementMismatchHints: ReconciliationReport['statementMismatchHints'] = [];
  const stmts = await db.collection('driverStatements').orderBy('createdAt', 'desc').limit(40).get();
  for (const s of stmts.docs) {
    const stmt = s.data();
    if (stmt.supersededBy) continue;
    const txs = await db
      .collection('driverTransactions')
      .where('driverUid', '==', stmt.driverUid)
      .where('createdAt', '>=', stmt.periodStart)
      .where('createdAt', '<=', stmt.periodEnd)
      .limit(200)
      .get();
    let gross = 0;
    txs.docs.forEach((d) => {
      if (d.data().type === 'TRIP_EARNING') gross += d.data().amountCents ?? 0;
    });
    if (gross !== (stmt.grossEarningsCents ?? 0)) {
      statementMismatchHints.push({
        statementId: stmt.statementId,
        statementNumber: stmt.statementNumber,
        reason: `Statement gross ${stmt.grossEarningsCents} != ledger gross ${gross} for period`,
      });
    }
  }

  return {
    generatedAt: Date.now(),
    completedTripsWithoutLedger,
    pendingFinancialEvents: pendingEv.docs.map((d) => d.data() as TripFinancialEvent),
    failedFinancialEvents: failedEv.docs.map((d) => d.data() as TripFinancialEvent),
    pendingElectronicSettlements,
    cashCommissionOutstandingCents,
    withdrawalsPending: wdPending.size,
    withdrawalsFailed: wdFailed.size,
    duplicateLedgerHints,
    statementMismatchHints,
  };
}
