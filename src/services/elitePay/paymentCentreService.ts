/**
 * M22.11 Admin Payment Centre — read-only views over the authoritative records:
 * trips, company_trip_financials, platform_financial_ledger, elitePayWallets / Holds / Ledger,
 * paystack_transactions, trip_refunds and withdrawals. Nothing here moves money; the only write path
 * offered to admins is the audited adjustEliteWalletByAdmin in elitePayService.
 */
import { db } from '../../config/firebase';
import { collectAll, ScanCeilingExceeded } from '../firestoreScan';
import { TOKEN_VALUE_CENTS } from '../pricing/tokenEconomics';
import { paymentConfirmationOf, paymentRailLabel, paymentRailOf, type PaymentRail } from '../payments/paymentPresentation';
import { ELITE_PAY_DAILY_TOPUP_CAP_CENTS, ELITE_PAY_TOPUP_PURPOSE, getEliteWallet, listEliteLedger } from './elitePayService';

const LEDGER = 'platform_financial_ledger';
const SCAN_LIMIT = 5000;

type Doc = Record<string, any>;
type IdDoc = { id: string } & Doc;

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

export interface DateRange {
  fromMs: number;
  toMs: number;
}

export function parseRange(q: { from?: unknown; to?: unknown }, defaultDays = 30): DateRange {
  const now = Date.now();
  const parse = (v: unknown): number | null => {
    if (v == null || v === '') return null;
    const asNum = Number(v);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const asDate = Date.parse(String(v));
    return Number.isFinite(asDate) ? asDate : null;
  };
  const toMs = parse(q.to) ?? now;
  const fromMs = parse(q.from) ?? toMs - defaultDays * 24 * 60 * 60 * 1000;
  if (fromMs > toMs) {
    throw Object.assign(new Error('INVALID_ARGUMENT: from must be before to.'), { status: 400, code: 'INVALID_RANGE' });
  }
  return { fromMs, toMs };
}

const PAYMENT_CATEGORY_RAIL: Record<string, PaymentRail> = {
  CASH_COLLECTION: 'CASH',
  CARD_PAYMENT: 'CARD',
  PAYSHAP_PAYMENT: 'PAYSHAP',
  TOKEN_RIDE_DEBIT: 'ELITE_PAY',
};

/** Whole result of one summary query: complete unless it passes the scan ceiling (then the first SCAN_LIMIT rows, flagged). */
async function readWindow(query: FirebaseFirestore.Query, label: string) {
  try {
    const docs = await collectAll(query, { label, ceiling: 50_000 });
    return { docs, size: docs.length, capped: false };
  } catch (err) {
    if (!(err instanceof ScanCeilingExceeded)) throw err;
    const snap = await query.limit(SCAN_LIMIT).get();
    return { docs: snap.docs, size: snap.size, capped: true };
  }
}

/** Dashboard totals for a period, from the immutable ledgers. */
export async function paymentCentreSummary(range: DateRange) {
  // Every row of the period is read (cursor-paginated). Only if a single read passes the ceiling (50 000 rows) does it
  // fall back to the first ${SCAN_LIMIT} rows and say so through `truncated` — totals are never silently partial.
  const [ledgerSnap, eliteSnap, walletSnap, paystackSnap, refundSnap, withdrawalSnap, shortfallSnap] = await Promise.all([
    readWindow(db.collection(LEDGER).where('createdAt', '>=', range.fromMs).where('createdAt', '<=', range.toMs), 'pc-ledger'),
    readWindow(db.collection('elitePayLedger').where('createdAtMs', '>=', range.fromMs).where('createdAtMs', '<=', range.toMs), 'pc-elite-ledger'),
    readWindow(db.collection('elitePayWallets'), 'pc-wallets'),
    readWindow(db.collection('paystack_transactions').where('createdAtMs', '>=', range.fromMs).where('createdAtMs', '<=', range.toMs), 'pc-paystack'),
    readWindow(db.collection('trip_refunds').where('createdAt', '>=', range.fromMs).where('createdAt', '<=', range.toMs), 'pc-refunds'),
    readWindow(db.collection('withdrawals').where('requestedAt', '>=', range.fromMs).where('requestedAt', '<=', range.toMs), 'pc-withdrawals'),
    readWindow(db.collection('trips').where('elitePayShortfallCents', '>', 0), 'pc-shortfall'),
  ]);

  const byRail: Record<PaymentRail, { amountCents: number; count: number }> = {
    CASH: { amountCents: 0, count: 0 },
    CARD: { amountCents: 0, count: 0 },
    PAYSHAP: { amountCents: 0, count: 0 },
    ELITE_PAY: { amountCents: 0, count: 0 },
  };
  const category: Record<string, number> = {};
  for (const d of ledgerSnap.docs) {
    const l = d.data();
    const cat = String(l.category || '');
    const amount = int(l.amountCents);
    category[cat] = (category[cat] ?? 0) + amount;
    const rail = PAYMENT_CATEGORY_RAIL[cat];
    if (rail) {
      byRail[rail].amountCents += amount;
      byRail[rail].count += 1;
    }
  }
  const totalPaymentVolumeCents = Object.values(byRail).reduce((a, r) => a + r.amountCents, 0);

  let tokenPurchasesCents = 0;
  let tokenPurchaseCount = 0;
  let tokensRedeemedCents = 0;
  let tokenRefundsCents = 0;
  let adjustmentsCents = 0;
  for (const d of eliteSnap.docs) {
    const r = d.data();
    if (r.type === 'TOKEN_PURCHASE') {
      tokenPurchasesCents += int(r.balanceDeltaCents);
      tokenPurchaseCount += 1;
    } else if (r.type === 'TOKEN_RIDE_DEBIT') tokensRedeemedCents += -int(r.balanceDeltaCents);
    else if (r.type === 'TOKEN_REFUND') tokenRefundsCents += int(r.balanceDeltaCents);
    else if (r.type === 'ADMIN_ADJUSTMENT') adjustmentsCents += int(r.balanceDeltaCents);
  }

  let purchasedLiabilityCents = 0;
  let promoLiabilityCents = 0;
  let heldCents = 0;
  for (const d of walletSnap.docs) {
    const w = d.data();
    purchasedLiabilityCents += int(w.purchasedCents);
    promoLiabilityCents += int(w.promoCents);
    heldCents += int(w.heldPurchasedCents) + int(w.heldPromoCents);
  }

  const providerStatus: Record<string, { count: number; amountCents: number }> = {};
  for (const d of paystackSnap.docs) {
    const t = d.data();
    const key = String(t.status || 'UNKNOWN');
    providerStatus[key] = providerStatus[key] ?? { count: 0, amountCents: 0 };
    providerStatus[key].count += 1;
    providerStatus[key].amountCents += int(t.amountCents);
  }
  const failed = ['FAILED', 'ABANDONED'].reduce(
    (a, s) => ({ count: a.count + (providerStatus[s]?.count ?? 0), amountCents: a.amountCents + (providerStatus[s]?.amountCents ?? 0) }),
    { count: 0, amountCents: 0 }
  );
  const pending = ['INITIALIZED', 'PENDING'].reduce(
    (a, s) => ({ count: a.count + (providerStatus[s]?.count ?? 0), amountCents: a.amountCents + (providerStatus[s]?.amountCents ?? 0) }),
    { count: 0, amountCents: 0 }
  );

  const refunds: Record<string, { count: number; amountCents: number }> = {};
  for (const d of refundSnap.docs) {
    const r = d.data();
    const key = String(r.status || 'UNKNOWN');
    refunds[key] = refunds[key] ?? { count: 0, amountCents: 0 };
    refunds[key].count += 1;
    refunds[key].amountCents += int(r.refundAmountCents);
  }

  const payouts: Record<string, { count: number; amountCents: number }> = {};
  for (const d of withdrawalSnap.docs) {
    const w = d.data();
    const key = String(w.adminReviewStatus || w.status || 'UNKNOWN');
    payouts[key] = payouts[key] ?? { count: 0, amountCents: 0 };
    payouts[key].count += 1;
    payouts[key].amountCents += int(w.requestedAmountCents ?? w.amountCents);
  }

  const truncated = [ledgerSnap, eliteSnap, walletSnap, paystackSnap, refundSnap, withdrawalSnap, shortfallSnap].some((s) => s.capped);

  return {
    range,
    currency: 'ZAR',
    tokenValueCents: TOKEN_VALUE_CENTS,
    totalPaymentVolumeCents,
    byMethod: byRail,
    ledgerCategoryTotalsCents: category,
    platformCommissionCents: category.RIDE_COMMISSION ?? 0,
    tokenPaymentFeesCents: category.TOKEN_PAYMENT_FEE ?? 0,
    driverNetEarningsCents: category.DRIVER_NET_EARNINGS ?? 0,
    refundsLedgerCents: category.REFUND ?? 0,
    elitePay: {
      tokenPurchasesCents,
      tokenPurchaseCount,
      tokensPurchased: tokenPurchasesCents / TOKEN_VALUE_CENTS,
      tokensRedeemedCents,
      tokensRedeemed: tokensRedeemedCents / TOKEN_VALUE_CENTS,
      tokenRefundsCents,
      adjustmentsCents,
      outstandingPurchasedLiabilityCents: purchasedLiabilityCents,
      outstandingPromoLiabilityCents: promoLiabilityCents,
      heldForBookedRidesCents: heldCents,
      walletCount: walletSnap.size,
      openShortfallTrips: shortfallSnap.size,
      openShortfallCents: shortfallSnap.docs.reduce((a, d) => a + int(d.data().elitePayShortfallCents), 0),
    },
    providerPayments: { byStatus: providerStatus, failed, pending },
    refunds,
    driverPayouts: payouts,
    truncated,
    liveChargingEnabled: false,
    note: 'Figures are read from the immutable ledgers. Card, PayShap and Elite Pay top-ups run in Paystack test mode; no live settlement is shown.',
  };
}

export interface PaymentRecordFilter {
  q?: string;
  method?: string;
  status?: string;
  range?: DateRange;
  limit?: number;
}

function paymentRow(id: string, t: Record<string, any>) {
  const rail = paymentRailOf(t);
  const confirmation = paymentConfirmationOf(t);
  const payable = intOrNull(t.receipt?.passengerPayableCents) ?? intOrNull(t.passengerPayableCents) ?? intOrNull(t.finalFareCents);
  return {
    tripId: id,
    bookingReference: typeof t.bookingReference === 'string' ? t.bookingReference : null,
    status: t.status ?? null,
    createdAt: t.createdAt ?? null,
    completedAt: t.completedAt ?? null,
    passengerUid: t.passengerUid ?? null,
    driverUid: t.driverUid ?? null,
    rail,
    methodLabel: paymentRailLabel(rail),
    paymentStatus: t.paymentStatus ?? null,
    confirmation,
    passengerPayableCents: payable,
    finalFareCents: intOrNull(t.finalFareCents),
    paymentReference: typeof t.paymentReference === 'string' ? t.paymentReference : null,
    elitePayCapturedCents: intOrNull(t.elitePayCapturedCents),
    elitePayShortfallCents: intOrNull(t.elitePayShortfallCents),
    refundStatus: t.refundStatus ?? null,
  };
}

/** Search by trip id, payment reference, passenger/driver uid or e-mail; filter by method, status and date. */
export async function listPaymentRecords(filter: PaymentRecordFilter) {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const q = String(filter.q || '').trim();
  const docs = new Map<string, Record<string, any>>();
  const addSnap = (snap: FirebaseFirestore.QuerySnapshot) => snap.docs.forEach((d) => docs.set(d.id, d.data()));

  if (q) {
    const tripDoc = await db.collection('trips').doc(q).get();
    if (tripDoc.exists) docs.set(tripDoc.id, tripDoc.data()!);
    const payDoc = await db.collection('paystack_transactions').doc(q).get();
    if (payDoc.exists && payDoc.data()?.tripId) {
      const t = await db.collection('trips').doc(String(payDoc.data()!.tripId)).get();
      if (t.exists) docs.set(t.id, t.data()!);
    }
    const byRef = await db.collection('trips').where('paymentReference', '==', q).limit(5).get();
    addSnap(byRef);
    const bookingRef = await db.collection('trips').where('bookingReference', '==', q.toUpperCase()).limit(5).get();
    addSnap(bookingRef);
    const uids = new Set<string>([q]);
    if (q.includes('@')) {
      const users = await db.collection('users').where('email', '==', q.toLowerCase()).limit(5).get();
      users.docs.forEach((u) => uids.add(u.id));
    }
    for (const uid of uids) {
      addSnap(await db.collection('trips').where('passengerUid', '==', uid).orderBy('createdAt', 'desc').limit(limit).get());
      addSnap(await db.collection('trips').where('driverUid', '==', uid).limit(limit).get());
    }
  } else {
    addSnap(await db.collection('trips').where('status', '==', 'COMPLETED').orderBy('createdAt', 'desc').limit(limit * 4).get());
  }

  let rows = [...docs.entries()].map(([id, t]) => paymentRow(id, t));
  const method = String(filter.method || '').toUpperCase();
  if (method) rows = rows.filter((r) => r.rail === method);
  const status = String(filter.status || '').toUpperCase();
  if (status) rows = rows.filter((r) => r.confirmation.state === status || String(r.paymentStatus || '').toUpperCase() === status);
  if (filter.range) {
    const { fromMs, toMs } = filter.range;
    rows = rows.filter((r) => {
      const at = Number(r.completedAt ?? r.createdAt ?? 0);
      return at >= fromMs && at <= toMs;
    });
  }
  rows.sort((a, b) => Number(b.completedAt ?? b.createdAt ?? 0) - Number(a.completedAt ?? a.createdAt ?? 0));
  return { records: rows.slice(0, limit), count: Math.min(rows.length, limit), truncated: rows.length > limit };
}

export type ReconciliationStatus = 'RECONCILED' | 'MISMATCH' | 'PENDING' | 'SHORTFALL' | 'NOT_COMPLETED';

export interface ReconciliationResult {
  status: ReconciliationStatus;
  issues: string[];
  figures: {
    tripFareCents: number;
    passengerPaymentCents: number;
    tokenFeeCents: number;
    commissionCents: number;
    driverNetCents: number;
    refundCents: number;
    elitePayCapturedCents: number | null;
    elitePayRefundedCents: number | null;
    providerVerifiedCents: number | null;
  };
}

/**
 * Checks one trip end to end: ledger split adds up, passenger payment matches the snapshot, and the
 * wallet capture / provider record matches the ledger. Pure — callers load the documents.
 */
export function reconcileTrip(input: {
  trip: Record<string, any>;
  financial: Record<string, any> | null;
  ledger: Array<Record<string, any>>;
  eliteRows: Array<{ id: string } & Record<string, any>>;
  provider: Record<string, any> | null;
}): ReconciliationResult {
  const { trip, financial, ledger, eliteRows, provider } = input;
  const sum = (cat: string) => ledger.filter((l) => l.category === cat).reduce((a, l) => a + int(l.amountCents), 0);
  const rail = paymentRailOf(trip);
  const paymentCategory = { CASH: 'CASH_COLLECTION', CARD: 'CARD_PAYMENT', PAYSHAP: 'PAYSHAP_PAYMENT', ELITE_PAY: 'TOKEN_RIDE_DEBIT' }[rail];
  const capture = eliteRows.find((r) => r.id === `CAPTURE_${trip.tripId ?? ''}` || r.type === 'TOKEN_RIDE_DEBIT');
  const elitePayRefundedCents = eliteRows.filter((r) => r.type === 'TOKEN_REFUND').reduce((a, r) => a + int(r.balanceDeltaCents), 0);
  const figures = {
    tripFareCents: sum('TRIP_FARE'),
    passengerPaymentCents: sum(paymentCategory),
    tokenFeeCents: sum('TOKEN_PAYMENT_FEE'),
    commissionCents: sum('RIDE_COMMISSION'),
    driverNetCents: sum('DRIVER_NET_EARNINGS'),
    refundCents: sum('REFUND'),
    elitePayCapturedCents: rail === 'ELITE_PAY' ? (capture ? -int(capture.balanceDeltaCents) : null) : null,
    elitePayRefundedCents: rail === 'ELITE_PAY' ? elitePayRefundedCents : null,
    providerVerifiedCents: provider && provider.status === 'SUCCESS' ? int(provider.amountCents) : null,
  };
  if (trip.status !== 'COMPLETED') return { status: 'NOT_COMPLETED', issues: [], figures };

  const issues: string[] = [];
  if (ledger.length === 0) return { status: 'PENDING', issues: ['No ledger lines recorded yet.'], figures };

  if (figures.driverNetCents + figures.commissionCents + figures.tokenFeeCents !== figures.tripFareCents) {
    issues.push('Driver earnings + commission + token fee does not equal the trip fare.');
  }
  if (rail !== 'ELITE_PAY' && figures.tokenFeeCents !== 0) issues.push('Token fee recorded on a non Elite Pay ride.');
  const payable = intOrNull(financial?.passengerPayableCents);
  if (payable != null && figures.passengerPaymentCents !== payable) {
    issues.push(`Passenger payment line ${figures.passengerPaymentCents} does not match the snapshot ${payable}.`);
  }
  if (figures.refundCents < 0) issues.push('Negative refund total.');

  let status: ReconciliationStatus = 'RECONCILED';
  if (rail === 'ELITE_PAY') {
    const shortfall = int(trip.elitePayShortfallCents);
    if (figures.elitePayCapturedCents == null) issues.push('No Elite Pay capture row for this ride.');
    else if (figures.elitePayCapturedCents + shortfall !== figures.passengerPaymentCents) {
      issues.push('Elite Pay capture + shortfall does not equal the passenger payment.');
    }
    if (elitePayRefundedCents !== figures.refundCents) issues.push('Wallet refund credits do not match the refund ledger.');
    if (shortfall > 0 && issues.length === 0) status = 'SHORTFALL';
  } else if (rail === 'CARD' || rail === 'PAYSHAP') {
    if (figures.providerVerifiedCents == null) status = 'PENDING';
    else if (figures.providerVerifiedCents !== figures.passengerPaymentCents) {
      issues.push('Verified provider amount does not match the passenger payment.');
    }
  }
  if (issues.length > 0) status = 'MISMATCH';
  return { status, issues, figures };
}

async function loadTripRecords(tripId: string) {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Trip not found.'), { status: 404, code: 'TRIP_NOT_FOUND' });
  }
  const trip: Doc = { tripId, ...tripSnap.data()! };
  const reference = typeof trip.paymentReference === 'string' ? trip.paymentReference : '';
  // Trip-scoped ledgers are small; still hard-cap to avoid accidental full scans.
  const TRIP_LEDGER_MAX = 50;
  const [finSnap, ledgerSnap, eliteSnap, holdSnap, refundSnap, providerSnap] = await Promise.all([
    db.collection('company_trip_financials').doc(tripId).get(),
    db.collection(LEDGER).where('tripId', '==', tripId).limit(TRIP_LEDGER_MAX).get(),
    db.collection('elitePayLedger').where('tripId', '==', tripId).limit(TRIP_LEDGER_MAX).get(),
    db.collection('elitePayHolds').doc(tripId).get(),
    db.collection('trip_refunds').where('tripId', '==', tripId).limit(TRIP_LEDGER_MAX).get(),
    reference ? db.collection('paystack_transactions').doc(reference).get() : Promise.resolve(null),
  ]);
  return {
    trip,
    financial: finSnap.exists ? finSnap.data()! : null,
    ledger: ledgerSnap.docs.map((d): IdDoc => ({ id: d.id, ...d.data() })).sort((a, b) => int(a.createdAt) - int(b.createdAt)),
    eliteRows: eliteSnap.docs.map((d): IdDoc => ({ id: d.id, ...d.data() })).sort((a, b) => int(a.createdAtMs) - int(b.createdAtMs)),
    hold: holdSnap.exists ? (holdSnap.data() as Doc) : null,
    refunds: refundSnap.docs.map((d): Doc => ({ refundId: d.id, ...d.data() })),
    provider: providerSnap && providerSnap.exists ? ({ reference: providerSnap.id, ...providerSnap.data()! } as Doc) : null,
  };
}

/** Full payment detail for one ride, with the related ledger entries, refunds and reconciliation. */
export async function getPaymentDetail(tripId: string) {
  const r = await loadTripRecords(tripId);
  const reconciliation = reconcileTrip(r);
  const fin = r.financial;
  return {
    record: paymentRow(tripId, r.trip),
    pickupAddress: r.trip.pickupLocation?.address ?? null,
    destinationAddress: r.trip.destination?.address ?? null,
    financialSnapshot: fin
      ? {
          grossFareCents: intOrNull(fin.grossFareCents),
          promoDiscountCents: intOrNull(fin.promoDiscountCents),
          passengerPayableCents: intOrNull(fin.passengerPayableCents),
          tokenPaymentFeeCents: intOrNull(fin.tokenPaymentFeeCents),
          commissionRatePercent: intOrNull(fin.commissionRatePercent),
          commissionRateType: fin.commissionRateType ?? null,
          commissionAmountCents: intOrNull(fin.commissionAmountCents),
          driverNetCents: intOrNull(fin.driverNetCents),
          platformNetRevenueCents: intOrNull(fin.platformNetRevenueCents),
          revenueStatus: fin.revenueStatus ?? null,
        }
      : null,
    ledger: r.ledger,
    elitePay: { hold: r.hold, ledger: r.eliteRows },
    provider: r.provider
      ? {
          reference: r.provider.reference,
          status: r.provider.status ?? null,
          amountCents: intOrNull(r.provider.amountCents),
          mode: r.provider.mode ?? null,
          purpose: r.provider.purpose ?? null,
          gatewayResponse: r.provider.gatewayResponse ?? null,
          collectedLive: r.provider.collectedLive === true,
        }
      : null,
    refunds: r.refunds,
    reconciliation,
  };
}

/** Per-ride reconciliation for completed rides in a period (newest first). */
export async function reconciliationReport(range: DateRange, limit = 100) {
  const capped = Math.max(1, Math.min(200, limit));
  // Every ride completed inside the period (was: newest 3x-limit rides by createdAt, THEN date-filtered, which silently
  // omitted rides of an older period). Newest first, cut to the requested page.
  const inRange = (await collectAll(db.collection('trips').where('completedAt', '>=', range.fromMs).where('completedAt', '<=', range.toMs), { label: 'reconciliation-report-trips', ceiling: 50000 }))
    .filter((d) => d.data().status === 'COMPLETED')
    .sort((a, b) => int(b.data().completedAt) - int(a.data().completedAt));
  const ids = inRange.slice(0, capped).map((d) => d.id);
  const rows = [] as Array<Record<string, unknown>>;
  const totals: Record<ReconciliationStatus, number> = { RECONCILED: 0, MISMATCH: 0, PENDING: 0, SHORTFALL: 0, NOT_COMPLETED: 0 };
  for (const id of ids) {
    const r = await loadTripRecords(id);
    const rec = reconcileTrip(r);
    totals[rec.status] += 1;
    const rail = paymentRailOf(r.trip);
    rows.push({
      tripId: id,
      completedAt: r.trip.completedAt ?? null,
      rail,
      methodLabel: paymentRailLabel(rail),
      passengerPaymentCents: rec.figures.passengerPaymentCents,
      providerReference: r.provider?.reference ?? null,
      walletTransactionId: rail === 'ELITE_PAY' ? (r.eliteRows.find((e) => e.type === 'TOKEN_RIDE_DEBIT')?.id ?? null) : null,
      rideFareCents: rec.figures.tripFareCents,
      tokenFeeCents: rec.figures.tokenFeeCents,
      commissionCents: rec.figures.commissionCents,
      driverNetCents: rec.figures.driverNetCents,
      refundCents: rec.figures.refundCents,
      status: rec.status,
      issues: rec.issues,
    });
  }
  return { range, rows, totals, count: rows.length, totalInRange: inRange.length, truncated: inRange.length > rows.length };
}

export interface WalletFlag {
  code: string;
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  message: string;
}

/** Wallet detail with activity, top-ups, ride deductions, refunds and integrity / suspicious-activity flags. */
export async function getWalletDetail(uid: string) {
  // Holds and top-ups are read in full (was: arbitrary 100 / 200), because the integrity flags below are computed from them.
  const [wallet, ledger, holdsDocs, topUpDocs, userSnap] = await Promise.all([
    getEliteWallet(uid),
    listEliteLedger(uid, 200),
    collectAll(db.collection('elitePayHolds').where('uid', '==', uid), { label: 'wallet-detail-holds', ceiling: 50_000 }),
    collectAll(db.collection('paystack_transactions').where('uid', '==', uid).where('purpose', '==', ELITE_PAY_TOPUP_PURPOSE), { label: 'wallet-detail-topups', ceiling: 50_000 }),
    db.collection('users').doc(uid).get(),
  ]);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const flags: WalletFlag[] = [];

  const balanceSum = ledger.reduce((a, r) => a + int(r.balanceDeltaCents), 0);
  const heldSum = ledger.reduce((a, r) => a + int(r.heldDeltaCents), 0);
  if (ledger.length < 200) {
    if (balanceSum !== wallet.purchasedCents + wallet.promoCents) {
      flags.push({ code: 'LEDGER_BALANCE_MISMATCH', severity: 'CRITICAL', message: `Ledger sums to ${balanceSum} cents but the wallet holds ${wallet.purchasedCents + wallet.promoCents}.` });
    }
    if (heldSum !== wallet.heldCents) {
      flags.push({ code: 'LEDGER_HOLD_MISMATCH', severity: 'CRITICAL', message: `Ledger holds sum to ${heldSum} cents but the wallet shows ${wallet.heldCents} held.` });
    }
  }
  if (wallet.availableCents < 0) flags.push({ code: 'NEGATIVE_AVAILABLE', severity: 'CRITICAL', message: 'Available balance is negative.' });

  const topUps = topUpDocs
    .map((d): Doc => ({ reference: d.id, ...d.data() }))
    .sort((a, b) => int(b.createdAtMs) - int(a.createdAtMs));
  const recent = topUps.filter((t) => int(t.createdAtMs) >= now - day);
  const recentSpend = recent.filter((t) => t.status === 'SUCCESS' || t.status === 'INITIALIZED' || t.status === 'PENDING').reduce((a, t) => a + int(t.amountCents), 0);
  if (recentSpend >= ELITE_PAY_DAILY_TOPUP_CAP_CENTS * 0.8) {
    flags.push({ code: 'NEAR_DAILY_PURCHASE_CAP', severity: 'WARN', message: `R${(recentSpend / 100).toFixed(2)} of token purchases in the last 24 hours.` });
  }
  const recentFailed = recent.filter((t) => t.status === 'FAILED' || t.status === 'ABANDONED').length;
  if (recentFailed >= 3) flags.push({ code: 'REPEATED_FAILED_TOP_UPS', severity: 'WARN', message: `${recentFailed} failed token purchases in the last 24 hours.` });
  if (topUps.some((t) => t.gatewayResponse === 'AMOUNT_MISMATCH')) {
    flags.push({ code: 'PROVIDER_AMOUNT_MISMATCH', severity: 'WARN', message: 'A top-up was refused because the provider amount did not match the price.' });
  }

  const holds = holdsDocs.map((d): Doc => ({ tripId: d.id, ...d.data() }));
  const staleHolds = holds.filter((h) => h.status === 'HELD' && int(h.createdAtMs) > 0 && now - int(h.createdAtMs) > 6 * 60 * 60 * 1000);
  if (staleHolds.length) flags.push({ code: 'LONG_RUNNING_HOLD', severity: 'INFO', message: `${staleHolds.length} hold(s) older than 6 hours.` });
  const shortfalls = holds.filter((h) => int(h.shortfallCents) > 0);
  if (shortfalls.length) {
    flags.push({ code: 'UNPAID_SHORTFALL', severity: 'WARN', message: `${shortfalls.length} ride(s) completed with an Elite Pay shortfall.` });
  }

  const user = userSnap.data() ?? {};
  return {
    uid,
    passenger: { fullName: user.fullName ?? null, email: user.email ?? null, accountStatus: user.accountStatus ?? null },
    wallet,
    activity: ledger,
    topUps: topUps.map((t) => ({
      reference: t.reference,
      status: t.status ?? null,
      amountCents: int(t.amountCents),
      tokens: int(t.amountCents) / TOKEN_VALUE_CENTS,
      mode: t.mode ?? null,
      createdAtMs: t.createdAtMs ?? null,
      gatewayResponse: t.gatewayResponse ?? null,
    })),
    rideDeductions: ledger.filter((r) => r.type === 'TOKEN_RIDE_DEBIT'),
    refunds: ledger.filter((r) => r.type === 'TOKEN_REFUND'),
    adjustments: ledger.filter((r) => r.type === 'ADMIN_ADJUSTMENT'),
    holds,
    flags,
  };
}

/** Wallet list: a lookup by uid / e-mail, or the largest balances. */
export async function listWallets(q: string | undefined, limit = 50) {
  const capped = Math.max(1, Math.min(200, limit));
  const term = String(q || '').trim();
  let docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  if (term) {
    const uids = new Set<string>([term]);
    if (term.includes('@')) {
      const users = await db.collection('users').where('email', '==', term.toLowerCase()).limit(5).get();
      users.docs.forEach((u) => uids.add(u.id));
    }
    const snaps = await Promise.all([...uids].map((u) => db.collection('elitePayWallets').doc(u).get()));
    docs = snaps.filter((s) => s.exists) as unknown as FirebaseFirestore.QueryDocumentSnapshot[];
  } else {
    docs = (await db.collection('elitePayWallets').orderBy('purchasedCents', 'desc').limit(capped).get()).docs;
  }
  return {
    wallets: docs.map((d) => {
      const w = d.data();
      const held = int(w.heldPurchasedCents) + int(w.heldPromoCents);
      return {
        uid: d.id,
        purchasedCents: int(w.purchasedCents),
        promoCents: int(w.promoCents),
        heldCents: held,
        availableCents: int(w.purchasedCents) + int(w.promoCents) - held,
        updatedAt: w.updatedAt ?? null,
      };
    }),
  };
}
