/**
 * M11/M21 Stage 3 — pure money rules: Share fare, settlement, ledger lines, refund allocation, promo codes.
 */
import { describe, it, expect } from '@jest/globals';
import {
  allocateRefund,
  amountDueCents,
  computeTripFinancials,
  refundLedgerLines,
  shareFareCents,
  tripLedgerLines,
  type TripFinancials,
} from '../src/services/pricing/tripFinancials';
import { evaluatePromoCode, promoDiscountCents, type PromoCodeDefinition } from '../src/services/pricing/promoCodePolicy';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const by = (lines: Array<{ category: string; amountCents: number }>, c: string) =>
  sum(lines.filter((l) => l.category === c).map((l) => l.amountCents));

describe('Share a Ride fare', () => {
  it('is 70% of the private fare, rounded half-up to the cent', () => {
    expect(shareFareCents(10_000)).toBe(7_000);
    expect(shareFareCents(12_345)).toBe(8_642); // 8641.5 → 8642
    expect(shareFareCents(12_344)).toBe(8_641); // 8640.8 → 8641
    expect(shareFareCents(1)).toBe(1);
    expect(shareFareCents(10_000, 6_500)).toBe(6_500);
  });
  it('rejects invalid rates', () => {
    expect(() => shareFareCents(10_000, 0)).toThrow();
    expect(() => shareFareCents(10_000, 10_001)).toThrow();
    expect(() => shareFareCents(100.5)).toThrow();
  });
});

describe('Trip settlement', () => {
  it('R20 token ride: R0.50 fee, 10% on R19.50, driver R17.55', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    expect(f.tokenPaymentFeeCents).toBe(50);
    expect(f.commissionBaseCents).toBe(1950);
    expect(f.commissionCents).toBe(195);
    expect(f.driverNetCents).toBe(1755);
  });
  it('R20 token ride at high demand: driver R16.58, commission R2.92', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 15, commissionRateType: 'HIGH_DEMAND', paymentMethod: 'TOKENS' });
    expect(f.driverNetCents).toBe(1658);
    expect(f.commissionCents).toBe(292);
    expect(f.tokenPaymentFeeCents).toBe(50);
  });
  it('never charges the token fee on cash, card or PayShap', () => {
    for (const paymentMethod of ['CASH', 'CARD', 'PAYSHAP'] as const) {
      const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod });
      expect(f.tokenPaymentFeeCents).toBe(0);
      expect(f.commissionCents).toBe(200);
      expect(f.driverNetCents).toBe(1800);
    }
  });
  it('a promotion reduces only the passenger payment; driver gross and commission are unchanged', () => {
    const base = computeTripFinancials({ agreedFareCents: 8642, waitingChargesCents: 300, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CASH' });
    const promo = computeTripFinancials({
      agreedFareCents: 8642,
      waitingChargesCents: 300,
      promoDiscountCents: 2000,
      promoFundingSource: 'SPONSOR',
      promoSponsorId: 'sponsor-1',
      commissionRatePercent: 10,
      commissionRateType: 'STANDARD',
      paymentMethod: 'CASH',
    });
    expect(promo.grossFareCents).toBe(8942);
    expect(promo.passengerPayableCents).toBe(6942);
    expect(promo.commissionCents).toBe(base.commissionCents);
    expect(promo.driverNetCents).toBe(base.driverNetCents);
    expect(promo.sponsorLiabilityCents).toBe(2000);
    expect(promo.platformPromoCostCents).toBe(0);
  });
  it('a discount larger than the fare is capped at the fare; waiting is still payable', () => {
    const f = computeTripFinancials({ agreedFareCents: 1500, waitingChargesCents: 200, promoDiscountCents: 5000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CARD' });
    expect(f.promoDiscountCents).toBe(1500);
    expect(f.passengerPayableCents).toBe(200);
  });
  it('rejects non-integer cents and client-style rates', () => {
    expect(() => computeTripFinancials({ agreedFareCents: 20.5, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CASH' })).toThrow();
    expect(() => computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 12.5, commissionRateType: 'STANDARD', paymentMethod: 'CASH' })).toThrow();
  });
  it('reconciles to the cent for 2 000 random trips (rounding)', () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 2000; i++) {
      const methods = ['CASH', 'CARD', 'PAYSHAP', 'TOKENS'] as const;
      const f = computeTripFinancials({
        agreedFareCents: 100 + rnd(100_000),
        waitingChargesCents: rnd(3) === 0 ? rnd(2000) : 0,
        promoDiscountCents: rnd(2) === 0 ? rnd(5000) : 0,
        promoFundingSource: rnd(2) === 0 ? 'SPONSOR' : 'ELITE_GO',
        promoSponsorId: rnd(2) === 0 ? 's' : null,
        commissionRatePercent: rnd(2) === 0 ? 10 : 15,
        commissionRateType: 'STANDARD',
        paymentMethod: methods[rnd(4)],
      });
      expect(f.passengerPayableCents + f.promoDiscountCents).toBe(f.grossFareCents);
      expect(f.driverNetCents + f.commissionCents + f.tokenPaymentFeeCents).toBe(f.grossFareCents);
      const lines = tripLedgerLines(f, { passengerUid: 'p', driverUid: 'd' });
      for (const l of lines) expect(Number.isInteger(l.amountCents)).toBe(true);
      expect(by(lines, 'DRIVER_NET_EARNINGS') + by(lines, 'RIDE_COMMISSION') + by(lines, 'TOKEN_PAYMENT_FEE')).toBe(by(lines, 'TRIP_FARE'));
    }
  });
});

describe('Ledger lines', () => {
  it('TOKEN_PAYMENT_FEE and RIDE_COMMISSION are separate lines; payment category follows the method', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    const lines = tripLedgerLines(f, { passengerUid: 'p', driverUid: 'd' });
    expect(by(lines, 'TOKEN_PAYMENT_FEE')).toBe(50);
    expect(by(lines, 'RIDE_COMMISSION')).toBe(195);
    expect(by(lines, 'TOKEN_RIDE_DEBIT')).toBe(2000);
    const cash = tripLedgerLines(
      computeTripFinancials({ agreedFareCents: 2000, promoDiscountCents: 500, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CASH' }),
      { passengerUid: 'p', driverUid: 'd' }
    );
    expect(by(cash, 'CASH_COLLECTION')).toBe(1500);
    expect(by(cash, 'PROMOTION_DISCOUNT')).toBe(500);
    expect(by(cash, 'PROMOTION_PLATFORM_COST')).toBe(500);
    expect(cash.find((l) => l.category === 'TOKEN_PAYMENT_FEE')).toBeUndefined();
  });
});

describe('Refund allocation', () => {
  const f: TripFinancials = computeTripFinancials({
    agreedFareCents: 8642,
    waitingChargesCents: 300,
    promoDiscountCents: 1333,
    promoFundingSource: 'ELITE_GO',
    commissionRatePercent: 15,
    commissionRateType: 'HIGH_DEMAND',
    paymentMethod: 'CARD',
  });

  it('a full refund reverses every allocation exactly', () => {
    const a = allocateRefund(f, f.passengerPayableCents);
    expect(a.promoReversalCents).toBe(f.promoDiscountCents);
    expect(a.grossReversalCents).toBe(f.grossFareCents);
    expect(a.commissionReversalCents).toBe(f.commissionCents);
    expect(a.driverNetReversalCents).toBe(f.driverNetCents);
  });

  it('partial refunds that add up to the payment reverse exactly the original (no rounding drift)', () => {
    const parts = [1, 333, 2500, 777];
    parts.push(f.passengerPayableCents - sum(parts));
    let already = 0;
    const allocs = parts.map((p) => {
      const a = allocateRefund(f, p, already);
      already += p;
      expect(a.refundCents + a.promoReversalCents).toBe(a.grossReversalCents);
      expect(a.driverNetReversalCents + a.commissionReversalCents + a.tokenFeeReversalCents).toBe(a.grossReversalCents);
      return a;
    });
    expect(sum(allocs.map((a) => a.promoReversalCents))).toBe(f.promoDiscountCents);
    expect(sum(allocs.map((a) => a.commissionReversalCents))).toBe(f.commissionCents);
    expect(sum(allocs.map((a) => a.driverNetReversalCents))).toBe(f.driverNetCents);
  });

  it('refuses refunds above the paid amount', () => {
    expect(() => allocateRefund(f, f.passengerPayableCents + 1)).toThrow(/refundable/);
    expect(() => allocateRefund(f, 100, f.passengerPayableCents - 50)).toThrow(/refundable/);
  });

  it('refund ledger lines net the original trip lines to zero on a full refund', () => {
    const parties = { passengerUid: 'p', driverUid: 'd' };
    const original = tripLedgerLines(f, parties);
    const reversal = refundLedgerLines(f, allocateRefund(f, f.passengerPayableCents), parties);
    for (const c of ['TRIP_FARE', 'RIDE_COMMISSION', 'DRIVER_NET_EARNINGS', 'PROMOTION_DISCOUNT', 'PROMOTION_PLATFORM_COST']) {
      expect(by(original, c) + by(reversal, c)).toBe(0);
    }
    expect(by(reversal, 'REFUND')).toBe(f.passengerPayableCents);
  });
});

describe('Amount due for payment initialisation', () => {
  it('uses the discounted payable plus waiting, or the completed receipt', () => {
    expect(amountDueCents({ status: 'IN_PROGRESS', fareEstimateCents: 5000, passengerPayableCents: 4000, waitingChargesCents: 250 })).toBe(4250);
    expect(amountDueCents({ status: 'REQUESTED', fareEstimateCents: 5000 })).toBe(5000);
    expect(amountDueCents({ status: 'COMPLETED', finalFareCents: 5250, receipt: { passengerPayableCents: 4250 } })).toBe(4250);
  });
});

describe('Promo code rules', () => {
  const now = Date.UTC(2026, 11, 7, 12);
  const def = (o: Partial<PromoCodeDefinition> = {}): PromoCodeDefinition => ({
    id: 'p1',
    code: 'SAVE20',
    name: 'Save 20%',
    active: true,
    percentOff: 20,
    amountOffCents: null,
    perAccountLimit: 1,
    fundingSource: 'ELITE_GO',
    ...o,
  } as PromoCodeDefinition);
  const ctx = (o: Record<string, unknown> = {}) => ({
    fareCents: 10_000,
    nowMs: now,
    categoryId: 'standard',
    rideProduct: 'RIDE_NOW',
    pickup: { latitude: -26.1, longitude: 28.05 },
    passengerCompletedTrips: 3,
    passengerUses: 0,
    ...o,
  });

  it('percent and fixed discounts with max-discount cap, never above the fare', () => {
    expect(promoDiscountCents(def(), 10_000)).toBe(2000);
    expect(promoDiscountCents(def({ maxDiscountCents: 1500 }), 10_000)).toBe(1500);
    expect(promoDiscountCents(def({ percentOff: null, amountOffCents: 2500 }), 10_000)).toBe(2500);
    expect(promoDiscountCents(def({ percentOff: null, amountOffCents: 2500 }), 1800)).toBe(1800);
  });

  it('shows original fare, discount, payable and name when eligible', () => {
    const e = evaluatePromoCode(def(), ctx());
    expect(e).toMatchObject({ eligible: true, originalFareCents: 10_000, discountCents: 2000, payableCents: 8000, promoName: 'Save 20%' });
  });

  it.each([
    ['INACTIVE', { active: false }, {}],
    ['NOT_STARTED', { startsAt: now + 1000 }, {}],
    ['EXPIRED', { expiresAt: now - 1 }, {}],
    ['MIN_FARE', { minFareCents: 20_000 }, {}],
    ['USAGE_LIMIT_REACHED', { usageLimit: 5, redeemedCount: 4, reservedCount: 1 }, {}],
    ['ACCOUNT_LIMIT_REACHED', {}, { passengerUses: 1 }],
    ['FIRST_RIDE_ONLY', { firstRideOnly: true }, {}],
    ['CATEGORY_NOT_ELIGIBLE', { categories: ['premium'] }, {}],
    ['PRODUCT_NOT_ELIGIBLE', { rideProducts: ['SHARE'] }, {}],
    ['OUTSIDE_AREA', { geo: { latitude: -33.9, longitude: 18.4, radiusKm: 10 } }, {}],
  ])('rejects %s', (reasonCode, d, c) => {
    const e = evaluatePromoCode(def(d as Partial<PromoCodeDefinition>), ctx(c));
    expect(e.eligible).toBe(false);
    expect(e.reasonCode).toBe(reasonCode);
    expect(e.discountCents).toBe(0);
    expect(e.payableCents).toBe(10_000);
  });

  it('first-ride promo applies to a passenger with no completed trips; sponsored funding is recorded', () => {
    const e = evaluatePromoCode(def({ firstRideOnly: true, fundingSource: 'SPONSOR', sponsorId: 'mall-1', sponsorName: 'Mall' }), ctx({ passengerCompletedTrips: 0 }));
    expect(e.eligible).toBe(true);
    expect(e.fundingSource).toBe('SPONSOR');
    expect(e.sponsorId).toBe('mall-1');
  });
});
