/**
 * M7 pure financial risk coverage — no Firestore / no live Paystack calls.
 */
import { createHmac } from 'crypto';
import {
  calculateCommission,
  fareToCents,
} from '../src/services/commissionService';
import {
  assertIntegerCents,
  assertNonZeroIntegerCents,
} from '../src/services/ledgerService';
import {
  computeCategoryFareZar,
  MARKETPLACE_QUOTE_CATEGORY_IDS,
} from '../src/services/fareQuoteService';
import {
  computeRefundableCents,
  validateRefundAmount,
} from '../src/services/tripRefundService';
import { payoutProviderReadiness } from '../src/services/cashOutService';
import {
  verifyPaystackSignature,
  resolvePaystackMode,
} from '../src/platform/paystackProvider';
import { LIVE_CHARGING_ENABLED } from '../src/platform/liveGates';
import { TRIP_COMPANY_LEAK_FIELDS } from '../src/services/companyTripFinancials';
import {
  resolveEventType,
  NOTIFICATION_EVENT_CATALOGUE,
} from '../src/services/notificationEventCatalogue';

describe('M7 LIVE_CHARGING_ENABLED gate', () => {
  it('remains false — no live charges in this milestone', () => {
    expect(LIVE_CHARGING_ENABLED).toBe(false);
  });
});

describe('M7 ledger validation', () => {
  it('rejects non-integer cents', () => {
    expect(() => assertIntegerCents(10.5)).toThrow(/integer/);
  });
  it('rejects zero for non-zero asserts', () => {
    expect(() => assertNonZeroIntegerCents(0)).toThrow(/non-zero/);
  });
  it('accepts signed integer cents', () => {
    expect(() => assertIntegerCents(-1500)).not.toThrow();
    expect(() => assertNonZeroIntegerCents(-1500)).not.toThrow();
  });
});

describe('M7 fare + commission', () => {
  it('keeps passenger fare = commission + driver net for STANDARD 10%', () => {
    const fareCents = fareToCents(102.3);
    const result = calculateCommission(fareCents, 10, 'STANDARD');
    expect(result.commissionAmountCents + result.driverNetCents).toBe(fareCents);
    expect(result.commissionRatePercent).toBe(10);
  });

  it('applies HIGH_DEMAND 15%', () => {
    const fareCents = 10000;
    const result = calculateCommission(fareCents, 15, 'HIGH_DEMAND');
    expect(result.commissionAmountCents).toBe(1500);
    expect(result.driverNetCents).toBe(8500);
  });

  it('rejects negative fare', () => {
    expect(() => calculateCommission(-1, 10, 'STANDARD')).toThrow();
  });

  it('marketplace categories produce non-negative integer cents', () => {
    for (const id of MARKETPLACE_QUOTE_CATEGORY_IDS) {
      const zar = computeCategoryFareZar(id, 5.2);
      const cents = fareToCents(Math.round(zar));
      expect(Number.isInteger(cents)).toBe(true);
      expect(cents).toBeGreaterThan(0);
      const c = calculateCommission(cents, 10, 'STANDARD');
      expect(c.commissionAmountCents + c.driverNetCents).toBe(cents);
    }
  });

  it('preserves company leak field list', () => {
    expect(TRIP_COMPANY_LEAK_FIELDS).toEqual(
      expect.arrayContaining([
        'commissionAmountCents',
        'driverNetCents',
        'commissionRatePercent',
      ])
    );
  });
});

describe('M7 refund amount rules', () => {
  it('computes refundable residual', () => {
    expect(computeRefundableCents(15000, 0)).toBe(15000);
    expect(computeRefundableCents(15000, 5000)).toBe(10000);
    expect(computeRefundableCents(15000, 15000)).toBe(0);
  });

  it('rejects refund above refundable', () => {
    expect(() => validateRefundAmount(10001, 10000)).toThrow(/exceeds/);
  });

  it('rejects non-positive refund', () => {
    expect(() => validateRefundAmount(0, 10000)).toThrow();
    expect(() => validateRefundAmount(-1, 10000)).toThrow();
  });

  it('allows partial refund within residual', () => {
    expect(() => validateRefundAmount(2500, 10000)).not.toThrow();
  });
});

describe('M7 payout provider readiness', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it('reports UNAVAILABLE when bank transfer not configured', () => {
    delete process.env.PAYOUT_PROVIDER_ENABLED;
    delete process.env.PAYOUT_PROVIDER_API_KEY;
    const r = payoutProviderReadiness();
    expect(r.status).toBe('UNAVAILABLE');
    expect(r.bankTransferConfigured).toBe(false);
  });
});

describe('M7 Paystack webhook signature + mode', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it('rejects invalid signatures', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_m7';
    const body = JSON.stringify({ event: 'charge.success' });
    expect(verifyPaystackSignature(body, undefined).ok).toBe(false);
    expect(verifyPaystackSignature(body, 'bad').ok).toBe(false);
  });

  it('accepts valid HMAC-SHA512', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_m7';
    const body = JSON.stringify({ event: 'charge.success', data: { id: '1' } });
    const sig = createHmac('sha512', 'sk_test_m7').update(body).digest('hex');
    expect(verifyPaystackSignature(body, sig).ok).toBe(true);
  });

  it('maps sk_test_ to TEST and sk_live_ to LIVE_BLOCKED while gate false', () => {
    expect(resolvePaystackMode('sk_test_abc')).toBe('TEST');
    expect(resolvePaystackMode('sk_live_abc')).toBe('LIVE_BLOCKED');
    expect(resolvePaystackMode(null)).toBe('DISABLED');
  });
});

describe('M7 financial notification catalogue', () => {
  it('resolves M7 aliases to existing M6 ids', () => {
    expect(resolveEventType('PAYMENT_SUCCESSFUL')).toBe('PAYMENT_SUCCESS');
    expect(resolveEventType('RECEIPT_AVAILABLE')).toBe('RECEIPT_READY');
    expect(resolveEventType('REFUND_UPDATED')).toBe('PAYMENT_REFUND');
    expect(resolveEventType('DRIVER_PAYOUT_UPDATED')).toBe('EARNINGS_UPDATE');
  });

  it('keeps payment events in catalogue', () => {
    const ids = [
      ...new Set(
        NOTIFICATION_EVENT_CATALOGUE.filter((e) => e.category === 'PAYMENTS').map((e) => e.id)
      ),
    ];
    expect(ids).toEqual(
      expect.arrayContaining([
        'PAYMENT_SUCCESS',
        'PAYMENT_FAILED',
        'RECEIPT_READY',
        'PAYMENT_REFUND',
        'EARNINGS_UPDATE',
      ])
    );
  });
});

describe('M7 receipt paid-kind pure policy', () => {
  function receiptKind(paymentMethod: string, paymentStatus: string, paymentSandbox?: boolean) {
    const method = paymentMethod.toUpperCase();
    const status = paymentStatus.toUpperCase();
    const paidStatuses = new Set([
      'PAID',
      'CAPTURED',
      'SANDBOX_CAPTURED',
      'PAYSTACK_TEST_SUCCESS',
      'REFUNDED',
      'SANDBOX_REFUNDED',
      'PARTIALLY_REFUNDED',
      'SANDBOX_PARTIALLY_REFUNDED',
    ]);
    const isCashSettled = method === 'CASH';
    const providerConfirmedPaid = paidStatuses.has(status);
    const isPaidReceipt = isCashSettled || providerConfirmedPaid;
    if (!isPaidReceipt) return 'UNPAID';
    if (status.includes('SANDBOX') || status === 'PAYSTACK_TEST_SUCCESS' || paymentSandbox) {
      return 'SANDBOX_PAID';
    }
    return 'PAID';
  }

  it('does not mark unpaid electronic as paid receipt', () => {
    expect(receiptKind('ELECTRONIC', 'UNPAID')).toBe('UNPAID');
    expect(receiptKind('ELECTRONIC', 'PENDING_PROVIDER')).toBe('UNPAID');
  });

  it('marks Paystack TEST success as SANDBOX_PAID', () => {
    expect(receiptKind('ELECTRONIC', 'PAYSTACK_TEST_SUCCESS')).toBe('SANDBOX_PAID');
  });

  it('marks cash completed path as PAID kind', () => {
    expect(receiptKind('CASH', 'UNPAID')).toBe('PAID');
  });
});
