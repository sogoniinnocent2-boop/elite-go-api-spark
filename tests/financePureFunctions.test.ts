/**
 * Quota-independent pure finance tests — NO Firestore / emulator / provider calls.
 * Label: UNIT / MOCKED FIXTURES ONLY — not staging E2E or provider sandbox evidence.
 */
import { calculateCommission, fareToCents } from '../src/services/commissionService';
import {
  computeRefundableCents,
  validateRefundAmount,
} from '../src/services/tripRefundService';
import { validatePaymentDisputeCreate } from '../src/services/paymentDisputeService';
import {
  _resetFirestoreQuotaGuardForTests,
  isFirestoreQuotaError,
  isFirestoreQuotaPaused,
  noteFirestoreQuotaExhausted,
  noteFirestoreQuotaRecovered,
  firestoreQuotaPauseRemainingMs,
} from '../src/platform/firestoreQuotaGuard';

describe('commission calculateCommission (unit)', () => {
  it('applies 10% STANDARD half-up on integer cents', () => {
    const r = calculateCommission(10_000, 10, 'STANDARD');
    expect(r.commissionAmountCents).toBe(1_000);
    expect(r.driverNetCents).toBe(9_000);
    expect(r.tipsExcludedCents).toBe(0);
  });

  it('excludes tips from commission base', () => {
    const r = calculateCommission(10_000, 10, 'STANDARD', 500);
    // base 9500 * 10% = 950
    expect(r.commissionAmountCents).toBe(950);
    expect(r.driverNetCents).toBe(10_000 - 950);
  });

  it('HIGH_DEMAND 15% rounds half-up', () => {
    const r = calculateCommission(9_999, 15, 'HIGH_DEMAND');
    expect(r.commissionAmountCents).toBe(Math.round((9999 * 15) / 100));
  });

  it('fareToCents rounds display floats', () => {
    expect(fareToCents(94.0)).toBe(9400);
    expect(fareToCents(12.345)).toBe(1235);
  });
});

describe('trip refund pure helpers (unit)', () => {
  it('computeRefundableCents residual', () => {
    expect(computeRefundableCents(9400, 0)).toBe(9400);
    expect(computeRefundableCents(9400, 4000)).toBe(5400);
    expect(computeRefundableCents(9400, 9400)).toBe(0);
  });

  it('validateRefundAmount rejects over-refund', () => {
    expect(() => validateRefundAmount(100, 50)).toThrow(/exceeds refundable/);
    expect(() => validateRefundAmount(0, 50)).toThrow(/positive/);
    expect(() => validateRefundAmount(25, 50)).not.toThrow();
  });
});

describe('payment dispute validate (unit)', () => {
  it('accepts valid create payload', () => {
    const v = validatePaymentDisputeCreate({
      amountCentsDisputed: 9400,
      reason: 'DUPLICATE_CHARGE',
      idempotencyKey: 'dispute-key-01',
      evidenceNotes: 'screenshot',
    });
    expect(v.amountCentsDisputed).toBe(9400);
    expect(v.reason).toBe('DUPLICATE_CHARGE');
  });

  it('rejects short idempotency and bad reason', () => {
    expect(() =>
      validatePaymentDisputeCreate({ amountCentsDisputed: 100, reason: 'OTHER', idempotencyKey: 'short' })
    ).toThrow(/idempotencyKey/);
    expect(() =>
      validatePaymentDisputeCreate({
        amountCentsDisputed: 100,
        reason: 'NOT_A_REASON',
        idempotencyKey: 'long-enough-key',
      })
    ).toThrow(/reason must be/);
  });
});

describe('firestoreQuotaGuard (unit)', () => {
  beforeEach(() => _resetFirestoreQuotaGuardForTests());

  it('detects quota errors and pauses without inventing paid success', () => {
    expect(isFirestoreQuotaError(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'))).toBe(true);
    noteFirestoreQuotaExhausted(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'));
    expect(isFirestoreQuotaPaused()).toBe(true);
    expect(firestoreQuotaPauseRemainingMs()).toBeGreaterThan(60_000);
  });

  it('recovers after successful note', () => {
    noteFirestoreQuotaExhausted(new Error('Quota exceeded'));
    noteFirestoreQuotaRecovered();
    expect(isFirestoreQuotaPaused()).toBe(false);
  });
});
