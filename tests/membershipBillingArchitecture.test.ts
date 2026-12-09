/**
 * UNIT / mocked — membership architecture decision. No Firestore. Not auth E2E. Not provider E2E.
 */
import {
  MEMBERSHIP_ARCHITECTURE,
  fleetInvoiceAmountCents,
  independentInvoiceAmountCents,
  assertServerAmount,
  getMembershipArchitecturePublic,
} from '../src/taxi/membershipBillingArchitecture';

describe('membershipBillingArchitecture (unit)', () => {
  it('decides fixed Paystack plan for independent and invoice+charge for fleet', () => {
    expect(MEMBERSHIP_ARCHITECTURE.independent.mode).toBe('FIXED_RECURRING_PLAN');
    expect(MEMBERSHIP_ARCHITECTURE.fleet.mode).toBe('SERVER_INVOICE_THEN_CHARGE');
    expect(MEMBERSHIP_ARCHITECTURE.fleet.prorationRule).toBe('NONE_NEXT_CYCLE_ONLY');
    expect(MEMBERSHIP_ARCHITECTURE.liveChargingEnabled).toBe(false);
    expect(MEMBERSHIP_ARCHITECTURE.passengerRideRail).toBe('CASH');
  });

  it('never uses a fixed plan amount for variable fleet counts', () => {
    expect(fleetInvoiceAmountCents(1)).toBe(21000);
    expect(fleetInvoiceAmountCents(5)).toBe(105000);
    expect(fleetInvoiceAmountCents(10)).toBe(210000);
    expect(fleetInvoiceAmountCents(20)).toBe(420000);
    expect(independentInvoiceAmountCents()).toBe(38000);
  });

  it('rejects client amounts that disagree with the server', () => {
    expect(() => assertServerAmount(38000, 1)).toThrow(/CLIENT_AMOUNT_REJECTED/);
    expect(() => assertServerAmount(38000, 38000)).not.toThrow();
    expect(() => assertServerAmount(38000, undefined)).not.toThrow();
  });

  it('exposes fleet examples on the public architecture payload', () => {
    const pub = getMembershipArchitecturePublic();
    expect(pub.fleetExamples).toEqual([
      { billableVehicles: 1, amountCents: 21000 },
      { billableVehicles: 5, amountCents: 105000 },
      { billableVehicles: 10, amountCents: 210000 },
      { billableVehicles: 20, amountCents: 420000 },
    ]);
    expect(pub.independent.status).toBe('DECIDED_NOT_WIRED');
    expect(pub.fleet.status).toBe('DECIDED_NOT_WIRED');
  });
});
