/**
 * UNIT — membership Paystack purpose helpers. No network. Not auth E2E.
 */
import { isMembershipPaystackPurpose, PURPOSE_FLEET, PURPOSE_INDEPENDENT } from '../src/taxi/membershipPaystack';
import { fleetInvoiceAmountCents, independentInvoiceAmountCents } from '../src/taxi/membershipBillingArchitecture';

describe('membershipPaystack purposes (unit)', () => {
  it('recognizes independent and fleet membership purposes only', () => {
    expect(isMembershipPaystackPurpose(PURPOSE_INDEPENDENT)).toBe(true);
    expect(isMembershipPaystackPurpose(PURPOSE_FLEET)).toBe(true);
    expect(isMembershipPaystackPurpose('ELITE_TOPUP')).toBe(false);
    expect(isMembershipPaystackPurpose('TAXI_MEMBERSHIP')).toBe(false);
  });

  it('keeps fleet amount variable and independent fixed', () => {
    expect(independentInvoiceAmountCents()).toBe(38000);
    expect(fleetInvoiceAmountCents(5)).toBe(105000);
    expect(fleetInvoiceAmountCents(5)).not.toBe(independentInvoiceAmountCents());
  });
});
