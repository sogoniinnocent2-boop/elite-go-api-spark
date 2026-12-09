/**
 * Membership payment architecture decision (founder-approved prices locked elsewhere).
 * LIVE_CHARGING_ENABLED remains false until merchant approval + explicit founder live gate.
 *
 * Passengers pay CASH for rides — this module is taxi/fleet subscriptions only.
 */
import {
  APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
  APPROVED_INDEPENDENT_MONTHLY_CENTS,
  subscriptionQuote,
} from './domain';

export type MembershipBillingMode =
  | 'OPS_RECORD_PAYMENT'
  | 'PILOT_SANDBOX_CHECKOUT'
  | 'PAYSTACK_INDEPENDENT_PLAN'
  | 'PAYSTACK_FLEET_INVOICE_CHARGE';

export interface MembershipArchitectureDecision {
  decidedAt: string;
  founderApprovedPrices: {
    independentMonthlyCents: number;
    fleetVehicleMonthlyCents: number;
  };
  independent: {
    mode: 'FIXED_RECURRING_PLAN';
    provider: 'PAYSTACK';
    amountCents: number;
    interval: 'monthly';
    rationale: string;
    status: 'DECIDED_NOT_WIRED';
  };
  fleet: {
    mode: 'SERVER_INVOICE_THEN_CHARGE';
    provider: 'PAYSTACK';
    unitCents: number;
    rationale: string;
    status: 'DECIDED_NOT_WIRED';
    prorationRule: 'NONE_NEXT_CYCLE_ONLY';
  };
  interimRails: MembershipBillingMode[];
  liveChargingEnabled: false;
  neverTrustClientAmount: true;
  passengerRideRail: 'CASH';
}

/** Canonical decision — do not force fleet into a fixed Paystack Plan. */
export const MEMBERSHIP_ARCHITECTURE: MembershipArchitectureDecision = {
  decidedAt: '2026-12-09',
  founderApprovedPrices: {
    independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
  },
  independent: {
    mode: 'FIXED_RECURRING_PLAN',
    provider: 'PAYSTACK',
    amountCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    interval: 'monthly',
    rationale:
      'Paystack Plans support fixed monthly card recurring in SA. Independent membership is a fixed R380/month — map to one Plan (TEST first). Activate only after server verify / signed webhook.',
    status: 'DECIDED_NOT_WIRED',
  },
  fleet: {
    mode: 'SERVER_INVOICE_THEN_CHARGE',
    provider: 'PAYSTACK',
    unitCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    rationale:
      'Paystack Plans are fixed-amount. Fleet due = billableVehicleCount × R210 changes when vehicles are added/removed. Use server-calculated monthly invoices + one-shot initialize/charge (or charge authorization), not a single fixed Plan. Vehicle-count changes adjust the next billing period only unless a separate founder-approved proration rule is added.',
    status: 'DECIDED_NOT_WIRED',
    prorationRule: 'NONE_NEXT_CYCLE_ONLY',
  },
  interimRails: ['OPS_RECORD_PAYMENT', 'PILOT_SANDBOX_CHECKOUT'],
  liveChargingEnabled: false,
  neverTrustClientAmount: true,
  passengerRideRail: 'CASH',
};

export function fleetInvoiceAmountCents(billableVehicleCount: number): number {
  return subscriptionQuote({
    kind: 'FLEET_VEHICLE',
    vehicleCount: Math.max(0, Math.floor(billableVehicleCount)),
    independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
  }).amountCents;
}

export function independentInvoiceAmountCents(): number {
  return APPROVED_INDEPENDENT_MONTHLY_CENTS;
}

/** Reject client-submitted amounts that disagree with server quote. */
export function assertServerAmount(expectedCents: number, clientAmount: unknown): void {
  if (clientAmount == null || clientAmount === '') return;
  const n = Number(clientAmount);
  if (Number.isFinite(n) && n !== expectedCents) {
    const err = new Error(
      `CLIENT_AMOUNT_REJECTED: client sent ${n} but server amount is ${expectedCents}. Frontend amounts are never trusted.`
    );
    (err as any).code = 'CLIENT_AMOUNT_REJECTED';
    (err as any).status = 400;
    throw err;
  }
}

export function getMembershipArchitecturePublic() {
  return {
    ...MEMBERSHIP_ARCHITECTURE,
    fleetExamples: [
      { billableVehicles: 1, amountCents: fleetInvoiceAmountCents(1) },
      { billableVehicles: 5, amountCents: fleetInvoiceAmountCents(5) },
      { billableVehicles: 10, amountCents: fleetInvoiceAmountCents(10) },
      { billableVehicles: 20, amountCents: fleetInvoiceAmountCents(20) },
    ],
    note:
      'Architecture decided. Paystack Plan/invoice charge paths are not live-wired. Interim: ops record-payment + PILOT_ONLY sandbox. LIVE_CHARGING_ENABLED=false.',
  };
}
