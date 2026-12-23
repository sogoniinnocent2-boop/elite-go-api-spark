/**
 * Elite Go — Trip-to-Ledger Reconciliation (Stage 6 closure)
 *
 * Completed trips persist a financial completion event that can be retried
 * after API restart. Ledger writes remain idempotent. Events are never marked
 * settled when required ledger entries are missing.
 */

import { db } from '../config/firebase';
import { recordTripCompletion, PaymentMethod } from './ledgerService';
import { collectAll, countOf, scanAll } from './firestoreScan';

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
  // Retryable events first. (Was: any limitN rows, so events that had exhausted their attempts could fill the whole page
  // and starve genuinely retryable PENDING events forever.)
  const everyOpen = await collectAll(db.collection('tripFinancialEvents').where('status', 'in', ['PENDING', 'FAILED']), {
    label: 'open-financial-events',
    ceiling: 50000,
  });
  const exhausted = (d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const e = d.data() as TripFinancialEvent;
    return e.status === 'FAILED' && e.attempts >= MAX_ATTEMPTS ? 1 : 0;
  };
  const snap = { docs: everyOpen.sort((a, b) => exhausted(a) - exhausted(b)).slice(0, limitN) };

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
  return { processed: snap.docs.length, written, failed };
}

export interface ReconciliationReport {
  generatedAt: number;
  completedTripsWithoutLedger: Array<{ tripId: string; driverUid: string; completedAt: number }>;
  pendingFinancialEvents: TripFinancialEvent[];
  failedFinancialEvents: TripFinancialEvent[];
  /** Exact totals (the two lists above are display samples of at most 100 each). */
  pendingFinancialEventsTotal: number;
  failedFinancialEventsTotal: number;
  pendingElectronicSettlements: Array<{ tripId: string; driverUid: string; pendingHintCents: number }>;
  cashCommissionOutstandingCents: number;
  withdrawalsPending: number;
  withdrawalsFailed: number;
  /** True when PENDING withdrawals hit the sample cap — not a lifetime census. */
  withdrawalsPendingSampleTruncated?: boolean;
  sampleNote?: string;
  duplicateLedgerHints: Array<{ tripId: string; type: string; count: number }>;
  statementMismatchHints: Array<{ statementId: string; statementNumber: string; reason: string }>;
}

export async function buildReconciliationReport(): Promise<ReconciliationReport> {
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;

  const completedTripsWithoutLedger: ReconciliationReport['completedTripsWithoutLedger'] = [];
  const pendingElectronicSettlements: ReconciliationReport['pendingElectronicSettlements'] = [];

  // EVERY completed trip of the window is checked (cursor-paginated), not just the first page of results.
  // The per-trip ledger lookups are independent reads, so they run in small concurrent batches.
  const checkTrip = async (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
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
  };
  let batch: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  await scanAll(
    db.collection('trips').where('status', '==', 'COMPLETED').where('completedAt', '>=', thirtyDaysAgo),
    async (doc) => {
      batch.push(doc);
      if (batch.length >= 25) {
        const run = batch;
        batch = [];
        await Promise.all(run.map(checkTrip));
      }
    },
    { label: 'reconciliation:completedTrips' }
  );
  await Promise.all(batch.map(checkTrip));
  // The report lists the oldest 100 of each (a sample for triage) but the COUNTS are exact.
  const pendingEv = await db.collection('tripFinancialEvents').where('status', '==', 'PENDING').limit(100).get();
  const failedEv = await db.collection('tripFinancialEvents').where('status', '==', 'FAILED').limit(100).get();
  const pendingFinancialEventsTotal = await countOf(db.collection('tripFinancialEvents').where('status', '==', 'PENDING'));
  const failedFinancialEventsTotal = await countOf(db.collection('tripFinancialEvents').where('status', '==', 'FAILED'));

  // Outstanding cash commission across ALL wallets (streamed; only the one field is downloaded).
  let cashCommissionOutstandingCents = 0;
  await scanAll(
    db.collection('driverWallets').select('cashCommissionOwedCents'),
    (d) => {
      cashCommissionOutstandingCents += d.data().cashCommissionOwedCents ?? 0;
    },
    { label: 'reconciliation:wallets' }
  );

  // Exact counts by server-side aggregation (no sampling, no cap).
  const withdrawalsPendingCount = await countOf(db.collection('withdrawals').where('status', '==', 'PENDING'));
  const withdrawalsFailedCount = await countOf(db.collection('withdrawals').where('status', '==', 'FAILED'));

  // Duplicate ledger hints: same tripId+type appearing more than once (should be rare due to idempotency).
  // Covers every ledger row written in the reconciliation window, not only the latest page.
  const duplicateLedgerHints: ReconciliationReport['duplicateLedgerHints'] = [];
  const counts = new Map<string, number>();
  await scanAll(
    db.collection('driverTransactions').where('createdAt', '>=', thirtyDaysAgo).select('tripId', 'type', 'createdAt'), // the cursor needs the range field

    (d) => {
      const data = d.data();
      if (!data.tripId) return;
      const key = `${data.tripId}::${data.type}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    },
    { label: 'reconciliation:ledgerWindow' }
  );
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
    let gross = 0;
    // All of the statement period's ledger rows (a busy driver can exceed any fixed page).
    await scanAll(
      db
        .collection('driverTransactions')
        .where('driverUid', '==', stmt.driverUid)
        .where('createdAt', '>=', stmt.periodStart)
        .where('createdAt', '<=', stmt.periodEnd),
      (d) => {
        if (d.data().type === 'TRIP_EARNING') gross += d.data().amountCents ?? 0;
      },
      { label: 'reconciliation:statementPeriod' }
    );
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
    pendingFinancialEventsTotal,
    failedFinancialEventsTotal,
    pendingElectronicSettlements,
    cashCommissionOutstandingCents,
    withdrawalsPending: withdrawalsPendingCount,
    withdrawalsFailed: withdrawalsFailedCount,
    withdrawalsPendingSampleTruncated: false,
    duplicateLedgerHints,
    statementMismatchHints,
    sampleNote:
      'Counts and totals are exact. The pending/failed financial-event lists are display samples (first 100 of each).',
  };
}
