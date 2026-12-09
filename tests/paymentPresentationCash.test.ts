/**
 * UNIT — cash confirmation semantics. No Firestore. Not provider E2E.
 */
import {
  paymentConfirmationOf,
  isPaymentConfirmed,
} from '../src/services/payments/paymentPresentation';

describe('paymentConfirmationOf cash (unit)', () => {
  it('does not treat COMPLETED alone as cash collected', () => {
    const c = paymentConfirmationOf({
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      paymentStatus: 'UNPAID',
    });
    expect(c.state).toBe('CASH_DUE');
    expect(isPaymentConfirmed(c)).toBe(false);
  });

  it('marks CASH_COLLECTED only after explicit paymentStatus', () => {
    const c = paymentConfirmationOf({
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      paymentStatus: 'CASH_COLLECTED',
      cashCollectedAt: Date.now(),
    });
    expect(c.state).toBe('CASH_COLLECTED');
    expect(isPaymentConfirmed(c)).toBe(true);
  });

  it('in-progress cash remains due', () => {
    const c = paymentConfirmationOf({
      status: 'IN_PROGRESS',
      paymentMethod: 'CASH',
      paymentStatus: 'UNPAID',
    });
    expect(c.state).toBe('CASH_DUE');
  });
});
