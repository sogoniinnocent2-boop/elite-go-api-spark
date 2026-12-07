import { describe, it, expect } from '@jest/globals';
import {
  TOKEN_PAYMENT_FEE_CENTS,
  TOKEN_VALUE_CENTS,
  canPayWithTokens,
  centsToTokenDisplay,
  quoteTokenPurchase,
  settleRide,
  splitCommission,
  type RidePaymentMethod,
} from '../src/services/pricing/tokenEconomics';

describe('M11 token purchase', () => {
  it('10 tokens charge R25.00 and credit R25.00 of token value with no purchase fee', () => {
    const q = quoteTokenPurchase(10);
    expect(TOKEN_VALUE_CENTS).toBe(250);
    expect(q.cardChargeCents).toBe(2500);
    expect(q.walletCreditCents).toBe(2500);
    expect(q.feeCents).toBe(0);
  });

  it('rejects zero, fractional and oversized purchases', () => {
    expect(() => quoteTokenPurchase(0)).toThrow(/INVALID_ARGUMENT/);
    expect(() => quoteTokenPurchase(1.5)).toThrow(/INVALID_ARGUMENT/);
    expect(() => quoteTokenPurchase(5000)).toThrow(/INVALID_ARGUMENT/);
  });
});

describe('M11 R20 token-paid ride', () => {
  it('normal demand: fee R0.50, commission R1.95, driver R17.55, 8 tokens debited', () => {
    const s = settleRide({ grossFareCents: 2000, paymentMethod: 'TOKENS', commissionRatePercent: 10 });
    expect(s.tokenPaymentFeeCents).toBe(50);
    expect(s.commissionBaseCents).toBe(1950);
    expect(s.commissionCents).toBe(195);
    expect(s.driverNetCents).toBe(1755);
    expect(s.tokenDebitCents).toBe(2000);
    expect(centsToTokenDisplay(s.tokenDebitCents)).toBe('8.00');
  });

  it('high demand: fee R0.50, commission R2.925 → R2.92, driver R16.575 → R16.58', () => {
    const s = settleRide({ grossFareCents: 2000, paymentMethod: 'TOKENS', commissionRatePercent: 15 });
    expect(s.tokenPaymentFeeCents).toBe(50);
    expect(s.commissionBaseCents).toBe(1950);
    expect(s.driverNetCents).toBe(1658);
    expect(s.commissionCents).toBe(292);
  });

  it('fee is charged once per ride, not per token', () => {
    const s = settleRide({ grossFareCents: 25_000, paymentMethod: 'TOKENS', commissionRatePercent: 10 });
    expect(s.tokenPaymentFeeCents).toBe(TOKEN_PAYMENT_FEE_CENTS);
  });

  it('fares are never rounded to a whole token', () => {
    expect(centsToTokenDisplay(2050)).toBe('8.20');
    const s = settleRide({ grossFareCents: 2050, paymentMethod: 'TOKENS', commissionRatePercent: 10 });
    expect(s.tokenDebitCents).toBe(2050);
  });
});

describe('M11 other payment methods carry no token fee', () => {
  const methods: RidePaymentMethod[] = ['CASH', 'CARD', 'PAYSHAP'];
  for (const paymentMethod of methods) {
    it(`${paymentMethod}: R20 at 10% → commission R2.00, driver R18.00, no token debit`, () => {
      const s = settleRide({ grossFareCents: 2000, paymentMethod, commissionRatePercent: 10 });
      expect(s.tokenPaymentFeeCents).toBe(0);
      expect(s.commissionCents).toBe(200);
      expect(s.driverNetCents).toBe(1800);
      expect(s.tokenDebitCents).toBe(0);
    });
    it(`${paymentMethod}: R20 at 15% → commission R3.00, driver R17.00`, () => {
      const s = settleRide({ grossFareCents: 2000, paymentMethod, commissionRatePercent: 15 });
      expect(s.commissionCents).toBe(300);
      expect(s.driverNetCents).toBe(1700);
    });
  }
});

describe('M11 no double deductions', () => {
  it('fee + commission + driver net always equals the gross fare', () => {
    for (const fare of [0, 1, 49, 50, 51, 999, 2000, 16_100, 123_457]) {
      for (const rate of [10, 15]) {
        for (const method of ['CASH', 'CARD', 'PAYSHAP', 'TOKENS'] as RidePaymentMethod[]) {
          const s = settleRide({ grossFareCents: fare, paymentMethod: method, commissionRatePercent: rate });
          expect(s.tokenPaymentFeeCents + s.commissionCents + s.driverNetCents).toBe(fare);
          expect(s.driverNetCents).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('token fee never exceeds the fare', () => {
    const s = settleRide({ grossFareCents: 30, paymentMethod: 'TOKENS', commissionRatePercent: 10 });
    expect(s.tokenPaymentFeeCents).toBe(30);
    expect(s.driverNetCents).toBe(0);
  });

  it('splitCommission gives the half cent to the driver', () => {
    expect(splitCommission(1950, 15)).toEqual({ commissionCents: 292, driverNetCents: 1658 });
    expect(splitCommission(1950, 10)).toEqual({ commissionCents: 195, driverNetCents: 1755 });
  });
});

describe('M11 wallet balance check', () => {
  it('insufficient balance cannot pay', () => {
    expect(canPayWithTokens(1999, 2000)).toBe(false);
    expect(canPayWithTokens(2000, 2000)).toBe(true);
  });
  it('rejects non-integer amounts', () => {
    expect(() => canPayWithTokens(10.5, 2000)).toThrow(/INVALID_ARGUMENT/);
    expect(() => settleRide({ grossFareCents: 20.5, paymentMethod: 'CASH', commissionRatePercent: 10 })).toThrow();
  });
});
