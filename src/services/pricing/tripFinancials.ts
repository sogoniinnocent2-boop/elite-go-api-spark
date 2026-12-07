/**
 * Elite Go — the one authoritative trip money calculation (pure, integer cents, no I/O).
 *
 *   agreed fare        = quoted fare (× share rate for Share a Ride), or the passenger's accepted offer
 *   gross fare         = agreed fare + waiting charges               → driver gross earnings
 *   promotion discount = min(discount, agreed fare)                  → owed by Elite Go or a sponsor
 *   passenger payable  = gross fare − promotion discount            → the amount charged / collected
 *   token fee          = R0.50 on token-paid rides only (M11)
 *   commission         = rate × (gross fare − token fee)
 *   driver net         = gross fare − token fee − commission
 *
 * A promotion never reduces driver earnings or commission: the funder owes the discount.
 * Every figure the passenger, driver, payment provider, ledger and admin see comes from here.
 */

import {
  settleRide,
  TOKEN_PAYMENT_FEE_CENTS,
  type FinancialLedgerCategory,
  type RidePaymentMethod,
} from './tokenEconomics';

export const DEFAULT_SHARE_FARE_BP = 7_000;

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be a non-negative integer, got ${value}`);
  }
}

/** Integer division rounded half-up (n, d ≥ 0, d > 0). */
export function divHalfUp(n: number, d: number): number {
  return Math.floor((2 * n + d) / (2 * d));
}

/** Share a Ride booking fare: the configured share of the private fare, rounded half-up to the cent. */
export function shareFareCents(privateFareCents: number, shareFareBp = DEFAULT_SHARE_FARE_BP): number {
  assertNonNegativeInt('privateFareCents', privateFareCents);
  if (!Number.isInteger(shareFareBp) || shareFareBp <= 0 || shareFareBp > 10_000) {
    throw new Error(`INVALID_ARGUMENT: shareFareBp must be an integer 1-10000, got ${shareFareBp}`);
  }
  return divHalfUp(privateFareCents * shareFareBp, 10_000);
}

export type PromoFunder = 'PLATFORM' | 'SPONSOR';

export function promoFunderOf(fundingSource: string | null | undefined, sponsorId?: string | null): PromoFunder {
  return sponsorId || String(fundingSource || '').toUpperCase() === 'SPONSOR' ? 'SPONSOR' : 'PLATFORM';
}

export interface TripFinancialInput {
  agreedFareCents: number;
  waitingChargesCents?: number;
  promoDiscountCents?: number;
  promoFundingSource?: string | null;
  promoSponsorId?: string | null;
  commissionRatePercent: number;
  commissionRateType: string;
  paymentMethod: RidePaymentMethod;
  tokenPaymentFeeCents?: number;
}

export interface TripFinancials {
  currency: 'ZAR';
  paymentMethod: RidePaymentMethod;
  agreedFareCents: number;
  waitingChargesCents: number;
  grossFareCents: number;
  promoDiscountCents: number;
  promoFunder: PromoFunder | null;
  promoFundingSource: string | null;
  promoSponsorId: string | null;
  sponsorLiabilityCents: number;
  platformPromoCostCents: number;
  passengerPayableCents: number;
  tokenPaymentFeeCents: number;
  commissionBaseCents: number;
  commissionRatePercent: number;
  commissionRateType: string;
  commissionCents: number;
  driverNetCents: number;
  /** Commission + token fee − promotions Elite Go funds itself. Can be negative on heavily promoted trips. */
  platformNetRevenueCents: number;
}

export function computeTripFinancials(input: TripFinancialInput): TripFinancials {
  const waitingChargesCents = input.waitingChargesCents ?? 0;
  assertNonNegativeInt('agreedFareCents', input.agreedFareCents);
  assertNonNegativeInt('waitingChargesCents', waitingChargesCents);
  if (!Number.isInteger(input.commissionRatePercent) || input.commissionRatePercent < 0 || input.commissionRatePercent > 100) {
    throw new Error(`INVALID_ARGUMENT: commissionRatePercent must be an integer 0-100, got ${input.commissionRatePercent}`);
  }
  const requestedDiscount = input.promoDiscountCents ?? 0;
  assertNonNegativeInt('promoDiscountCents', requestedDiscount);

  const grossFareCents = input.agreedFareCents + waitingChargesCents;
  // Waiting time is always paid by the passenger; a promotion only discounts the agreed fare.
  const promoDiscountCents = Math.min(requestedDiscount, input.agreedFareCents);
  const promoFunder = promoDiscountCents > 0 ? promoFunderOf(input.promoFundingSource, input.promoSponsorId) : null;

  let tokenPaymentFeeCents = 0;
  let commissionCents: number;
  let driverNetCents: number;
  if (input.paymentMethod === 'TOKENS') {
    const s = settleRide({
      grossFareCents,
      paymentMethod: 'TOKENS',
      commissionRatePercent: input.commissionRatePercent,
      tokenPaymentFeeCents: input.tokenPaymentFeeCents ?? TOKEN_PAYMENT_FEE_CENTS,
    });
    tokenPaymentFeeCents = s.tokenPaymentFeeCents;
    commissionCents = s.commissionCents;
    driverNetCents = s.driverNetCents;
  } else {
    // Same half-up commission rounding as commissionService.calculateCommission (decision D2 pending).
    commissionCents = divHalfUp(grossFareCents * input.commissionRatePercent, 100);
    driverNetCents = grossFareCents - commissionCents;
  }

  const sponsorLiabilityCents = promoFunder === 'SPONSOR' ? promoDiscountCents : 0;
  const platformPromoCostCents = promoFunder === 'PLATFORM' ? promoDiscountCents : 0;

  const result: TripFinancials = {
    currency: 'ZAR',
    paymentMethod: input.paymentMethod,
    agreedFareCents: input.agreedFareCents,
    waitingChargesCents,
    grossFareCents,
    promoDiscountCents,
    promoFunder,
    promoFundingSource: promoDiscountCents > 0 ? input.promoFundingSource ?? null : null,
    promoSponsorId: promoFunder === 'SPONSOR' ? input.promoSponsorId ?? null : null,
    sponsorLiabilityCents,
    platformPromoCostCents,
    passengerPayableCents: grossFareCents - promoDiscountCents,
    tokenPaymentFeeCents,
    commissionBaseCents: grossFareCents - tokenPaymentFeeCents,
    commissionRatePercent: input.commissionRatePercent,
    commissionRateType: input.commissionRateType,
    commissionCents,
    driverNetCents,
    platformNetRevenueCents: commissionCents + tokenPaymentFeeCents - platformPromoCostCents,
  };
  assertTripFinancialsReconcile(result);
  return result;
}

/** Throws when any allocation fails to add up. Run on every settlement before anything is stored. */
export function assertTripFinancialsReconcile(f: TripFinancials): void {
  const ints: Array<[string, number]> = [
    ['grossFareCents', f.grossFareCents],
    ['promoDiscountCents', f.promoDiscountCents],
    ['passengerPayableCents', f.passengerPayableCents],
    ['tokenPaymentFeeCents', f.tokenPaymentFeeCents],
    ['commissionCents', f.commissionCents],
    ['driverNetCents', f.driverNetCents],
  ];
  for (const [name, v] of ints) assertNonNegativeInt(name, v);
  if (f.passengerPayableCents + f.promoDiscountCents !== f.grossFareCents) {
    throw new Error('RECONCILIATION_FAILED: passenger payment + promotion funding must equal the gross fare.');
  }
  if (f.driverNetCents + f.commissionCents + f.tokenPaymentFeeCents !== f.grossFareCents) {
    throw new Error('RECONCILIATION_FAILED: driver net + commission + token fee must equal the gross fare.');
  }
  if (f.sponsorLiabilityCents + f.platformPromoCostCents !== f.promoDiscountCents) {
    throw new Error('RECONCILIATION_FAILED: every promotion cent must have exactly one funder.');
  }
}

export type LedgerParty = 'PASSENGER' | 'DRIVER' | 'PLATFORM' | 'SPONSOR';

export interface PlatformLedgerLine {
  category: FinancialLedgerCategory;
  amountCents: number;
  party: LedgerParty;
  partyId: string | null;
  note: string;
}

const PAYMENT_CATEGORY: Record<RidePaymentMethod, FinancialLedgerCategory> = {
  CASH: 'CASH_COLLECTION',
  CARD: 'CARD_PAYMENT',
  PAYSHAP: 'PAYSHAP_PAYMENT',
  TOKENS: 'TOKEN_RIDE_DEBIT',
};

/** One immutable line per money movement of a completed trip. Zero promotion / token rows are omitted. */
export function tripLedgerLines(
  f: TripFinancials,
  parties: { passengerUid: string | null; driverUid: string | null }
): PlatformLedgerLine[] {
  const lines: PlatformLedgerLine[] = [
    { category: 'TRIP_FARE', amountCents: f.grossFareCents, party: 'DRIVER', partyId: parties.driverUid, note: 'Gross fare (agreed fare + waiting)' },
    {
      category: PAYMENT_CATEGORY[f.paymentMethod],
      amountCents: f.passengerPayableCents,
      party: 'PASSENGER',
      partyId: parties.passengerUid,
      note: 'Amount payable by the passenger',
    },
  ];
  if (f.promoDiscountCents > 0) {
    lines.push({ category: 'PROMOTION_DISCOUNT', amountCents: f.promoDiscountCents, party: 'PASSENGER', partyId: parties.passengerUid, note: 'Promotion discount given to the passenger' });
    if (f.sponsorLiabilityCents > 0) {
      lines.push({ category: 'PROMOTION_SPONSOR_LIABILITY', amountCents: f.sponsorLiabilityCents, party: 'SPONSOR', partyId: f.promoSponsorId, note: 'Owed by the promotion sponsor' });
    }
    if (f.platformPromoCostCents > 0) {
      lines.push({ category: 'PROMOTION_PLATFORM_COST', amountCents: f.platformPromoCostCents, party: 'PLATFORM', partyId: null, note: f.promoFundingSource || 'Elite Go promotion budget' });
    }
  }
  if (f.tokenPaymentFeeCents > 0) {
    lines.push({ category: 'TOKEN_PAYMENT_FEE', amountCents: f.tokenPaymentFeeCents, party: 'PLATFORM', partyId: null, note: 'Token payment fee' });
  }
  lines.push(
    { category: 'RIDE_COMMISSION', amountCents: f.commissionCents, party: 'PLATFORM', partyId: null, note: `${f.commissionRatePercent}% ${f.commissionRateType} commission` },
    { category: 'DRIVER_NET_EARNINGS', amountCents: f.driverNetCents, party: 'DRIVER', partyId: parties.driverUid, note: 'Driver net earnings (ZAR)' }
  );
  return lines;
}

export interface RefundAllocation {
  refundCents: number;
  promoReversalCents: number;
  grossReversalCents: number;
  tokenFeeReversalCents: number;
  commissionReversalCents: number;
  driverNetReversalCents: number;
}

/**
 * Splits a passenger refund across every allocation in proportion to the original trip,
 * so the reversed figures reconcile exactly like the originals. A full refund reverses everything.
 */
export function allocateRefund(f: TripFinancials, refundCents: number, alreadyRefundedCents = 0): RefundAllocation {
  assertNonNegativeInt('refundCents', refundCents);
  assertNonNegativeInt('alreadyRefundedCents', alreadyRefundedCents);
  if (refundCents === 0) throw new Error('INVALID_ARGUMENT: refundCents must be positive.');
  if (refundCents + alreadyRefundedCents > f.passengerPayableCents) {
    throw new Error(`INVALID_ARGUMENT: refund exceeds the refundable balance of ${f.passengerPayableCents - alreadyRefundedCents} cents.`);
  }
  // Allocate on the cumulative refunded amount and take the difference, so partial refunds that add up
  // to the full payment reverse exactly the original promotion, fee and commission (no rounding drift).
  const cumulative = (refunded: number) => {
    const promo = f.passengerPayableCents > 0 ? divHalfUp(f.promoDiscountCents * refunded, f.passengerPayableCents) : 0;
    const gross = refunded + promo;
    const fee = f.grossFareCents > 0 ? divHalfUp(f.tokenPaymentFeeCents * gross, f.grossFareCents) : 0;
    const commission = f.grossFareCents > 0 ? divHalfUp(f.commissionCents * gross, f.grossFareCents) : 0;
    return { promo, gross, fee, commission };
  };
  const before = cumulative(alreadyRefundedCents);
  const after = cumulative(alreadyRefundedCents + refundCents);
  const grossReversalCents = after.gross - before.gross;
  const tokenFeeReversalCents = after.fee - before.fee;
  const commissionReversalCents = after.commission - before.commission;
  return {
    refundCents,
    promoReversalCents: after.promo - before.promo,
    grossReversalCents,
    tokenFeeReversalCents,
    commissionReversalCents,
    driverNetReversalCents: grossReversalCents - tokenFeeReversalCents - commissionReversalCents,
  };
}

/**
 * Reversal lines for a refund: a positive REFUND to the passenger plus negative lines against each
 * original allocation. Originals are never edited; the net of both sets is the post-refund position.
 */
export function refundLedgerLines(
  f: TripFinancials,
  a: RefundAllocation,
  parties: { passengerUid: string | null; driverUid: string | null }
): PlatformLedgerLine[] {
  const lines: PlatformLedgerLine[] = [
    { category: 'REFUND', amountCents: a.refundCents, party: 'PASSENGER', partyId: parties.passengerUid, note: 'Refund to the passenger' },
    { category: 'TRIP_FARE', amountCents: -a.grossReversalCents, party: 'DRIVER', partyId: parties.driverUid, note: 'Gross fare reversed by refund' },
  ];
  if (a.promoReversalCents > 0) {
    lines.push({ category: 'PROMOTION_DISCOUNT', amountCents: -a.promoReversalCents, party: 'PASSENGER', partyId: parties.passengerUid, note: 'Promotion discount reversed by refund' });
    lines.push(
      f.sponsorLiabilityCents > 0
        ? { category: 'PROMOTION_SPONSOR_LIABILITY', amountCents: -a.promoReversalCents, party: 'SPONSOR', partyId: f.promoSponsorId, note: 'Sponsor liability reversed by refund' }
        : { category: 'PROMOTION_PLATFORM_COST', amountCents: -a.promoReversalCents, party: 'PLATFORM', partyId: null, note: 'Promotion cost reversed by refund' }
    );
  }
  if (a.tokenFeeReversalCents > 0) {
    lines.push({ category: 'TOKEN_PAYMENT_FEE', amountCents: -a.tokenFeeReversalCents, party: 'PLATFORM', partyId: null, note: 'Token payment fee reversed by refund' });
  }
  lines.push(
    { category: 'RIDE_COMMISSION', amountCents: -a.commissionReversalCents, party: 'PLATFORM', partyId: null, note: 'Commission reversed by refund' },
    { category: 'DRIVER_NET_EARNINGS', amountCents: -a.driverNetReversalCents, party: 'DRIVER', partyId: parties.driverUid, note: 'Driver net earnings reversed by refund' }
  );
  return lines;
}

export function ridePaymentMethodOf(trip: { paymentMethod?: unknown; paymentProvider?: unknown }): RidePaymentMethod {
  if (trip.paymentMethod === 'TOKENS') return 'TOKENS';
  if (trip.paymentMethod === 'ELECTRONIC') return trip.paymentProvider === 'PAYSHAP' ? 'PAYSHAP' : 'CARD';
  return 'CASH';
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The amount the passenger owes for a trip — the only figure a payment may be initialised for. */
export function amountDueCents(trip: Record<string, any>): number {
  const receipt = trip.receipt && typeof trip.receipt === 'object' ? trip.receipt : null;
  if (trip.status === 'COMPLETED') {
    return int(receipt?.passengerPayableCents) ?? int(trip.finalFareCents) ?? int(receipt?.finalFareCents) ?? 0;
  }
  return (int(trip.passengerPayableCents) ?? int(trip.fareEstimateCents) ?? 0) + Math.max(0, int(trip.waitingChargesCents) ?? 0);
}
