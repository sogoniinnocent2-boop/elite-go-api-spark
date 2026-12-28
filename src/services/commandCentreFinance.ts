/**
 * Founder finance aggregation from existing ledger fields.
 * Does not invent commission or treat unpaid/sandbox amounts as collected revenue.
 */

export interface FinanceTripRow {
  id: string;
  status?: unknown;
  paymentMethod?: unknown;
  paymentStatus?: unknown;
  cashCollectedAt?: unknown;
  paymentSandbox?: unknown;
  passengerUid?: unknown;
  driverUid?: unknown;
}

export interface FinanceLedgerRow {
  id: string;
  tripId?: unknown;
  phase?: unknown;
  grossFareCents?: unknown;
  commissionAmountCents?: unknown;
  reconciledRevenueCents?: unknown;
  paymentMethod?: unknown;
  paymentStatus?: unknown;
  paymentSandbox?: unknown;
  collectedLive?: unknown;
  completedAt?: unknown;
}

export interface FinanceBreakdown {
  collectedRevenueCents: number;
  reconciledRevenueCents: number;
  completedTripFareCents: number;
  cashCollectedByDriverCents: number;
  cashDueCents: number;
  sandboxElectronicCents: number;
  successfulElectronicCents: number;
  failedPaymentCents: number;
  refundedCents: number;
  cancelledTripCount: number;
  commissionEarnedCents: number;
  pendingPayoutsCents: number;
  cashTripCount: number;
  electronicTripCount: number;
  excludedTestTripCount: number;
  finalLedgerCount: number;
}

function cents(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function statusOf(raw: unknown): string {
  return String(raw || '').toUpperCase();
}

export function isSandboxPayment(row: { paymentStatus?: unknown; paymentSandbox?: unknown }, liveChargingEnabled: boolean): boolean {
  const status = statusOf(row.paymentStatus);
  return row.paymentSandbox === true || status.includes('SANDBOX') || status === 'PAYSTACK_TEST_SUCCESS' || (!liveChargingEnabled && status !== 'CASH_COLLECTED' && status !== 'UNPAID' && status !== '');
}

export function isCashCollected(trip: FinanceTripRow | undefined, ledger: FinanceLedgerRow): boolean {
  const tripStatus = statusOf(trip?.paymentStatus);
  const ledgerStatus = statusOf(ledger.paymentStatus);
  return (
    tripStatus === 'CASH_COLLECTED' ||
    ledgerStatus === 'CASH_COLLECTED' ||
    trip?.cashCollectedAt != null
  );
}

export function aggregateFounderFinance(params: {
  ledgers: FinanceLedgerRow[];
  tripsById: Map<string, FinanceTripRow>;
  confirmedTestUids: Set<string>;
  startMs: number;
  endMs: number;
  pendingPayoutsCents: number;
  liveChargingEnabled: boolean;
}): FinanceBreakdown {
  const out: FinanceBreakdown = {
    collectedRevenueCents: 0,
    reconciledRevenueCents: 0,
    completedTripFareCents: 0,
    cashCollectedByDriverCents: 0,
    cashDueCents: 0,
    sandboxElectronicCents: 0,
    successfulElectronicCents: 0,
    failedPaymentCents: 0,
    refundedCents: 0,
    cancelledTripCount: 0,
    commissionEarnedCents: 0,
    pendingPayoutsCents: params.pendingPayoutsCents,
    cashTripCount: 0,
    electronicTripCount: 0,
    excludedTestTripCount: 0,
    finalLedgerCount: 0,
  };

  for (const trip of params.tripsById.values()) {
    if (String(trip.status) !== 'CANCELLED') continue;
    const passengerTest = params.confirmedTestUids.has(String(trip.passengerUid || ''));
    const driverTest = params.confirmedTestUids.has(String(trip.driverUid || ''));
    if (!passengerTest && !driverTest) out.cancelledTripCount += 1;
  }

  for (const ledger of params.ledgers) {
    if (String(ledger.phase || '') !== 'FINAL') continue;
    const tripId = String(ledger.tripId || ledger.id);
    const trip = params.tripsById.get(tripId);
    const passengerTest = params.confirmedTestUids.has(String(trip?.passengerUid || ''));
    const driverTest = params.confirmedTestUids.has(String(trip?.driverUid || ''));
    if (passengerTest || driverTest) {
      out.excludedTestTripCount += 1;
      continue;
    }

    const completedAt = typeof ledger.completedAt === 'number' ? ledger.completedAt : 0;
    if (completedAt && (completedAt < params.startMs || completedAt > params.endMs)) continue;

    out.finalLedgerCount += 1;
    const fare = cents(ledger.grossFareCents);
    const commission = cents(ledger.commissionAmountCents);
    const reconciled = cents(ledger.reconciledRevenueCents);
    const method = String(ledger.paymentMethod || trip?.paymentMethod || '').toUpperCase();
    const payStatus = statusOf(trip?.paymentStatus || ledger.paymentStatus);
    const sandbox = isSandboxPayment(
      { paymentStatus: payStatus, paymentSandbox: ledger.paymentSandbox === true || trip?.paymentSandbox === true },
      params.liveChargingEnabled
    );

    out.completedTripFareCents += fare;
    out.commissionEarnedCents += commission;
    out.reconciledRevenueCents += reconciled;

    if (method === 'CASH') {
      out.cashTripCount += 1;
      if (isCashCollected(trip, ledger)) out.cashCollectedByDriverCents += fare;
      else out.cashDueCents += fare;
    } else {
      out.electronicTripCount += 1;
      if (payStatus === 'FAILED' || payStatus === 'PAYMENT_FAILED' || payStatus === 'ABANDONED') {
        out.failedPaymentCents += fare;
      } else if (payStatus === 'REFUNDED' || payStatus === 'SANDBOX_REFUNDED' || payStatus === 'PARTIALLY_REFUNDED') {
        out.refundedCents += fare;
      } else if (sandbox) {
        out.sandboxElectronicCents += fare;
      } else if (payStatus === 'PAID' || payStatus === 'CAPTURED' || ledger.collectedLive === true) {
        out.successfulElectronicCents += fare;
      }
    }
  }

  // Company collected/reconciled revenue is the existing reconciled ledger field.
  // Cash held by a driver is not company-collected revenue. Sandbox is never collected revenue.
  out.collectedRevenueCents = out.reconciledRevenueCents;
  return out;
}
