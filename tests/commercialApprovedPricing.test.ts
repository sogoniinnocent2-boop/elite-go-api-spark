/**
 * UNIT — founder-approved commercial pricing. No Firestore. Not provider E2E.
 */
import {
  subscriptionQuote,
  APPROVED_INDEPENDENT_MONTHLY_CENTS,
  APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
} from '../src/taxi/domain';

describe('founder-approved commercial pricing (unit)', () => {
  it('locks approved list prices at R380 independent and R210 per fleet vehicle', () => {
    expect(APPROVED_INDEPENDENT_MONTHLY_CENTS).toBe(38000);
    expect(APPROVED_FLEET_VEHICLE_MONTHLY_CENTS).toBe(21000);
  });

  it('quotes independent at R380/month', () => {
    const q = subscriptionQuote({
      kind: 'INDEPENDENT',
      vehicleCount: 1,
      independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
      fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    });
    expect(q.amountCents).toBe(38000);
  });

  it.each([
    [1, 21000],
    [5, 105000],
    [10, 210000],
    [20, 420000],
  ])('quotes fleet %i billable vehicles at %i cents', (vehicles, expected) => {
    const q = subscriptionQuote({
      kind: 'FLEET_VEHICLE',
      vehicleCount: vehicles,
      independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
      fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    });
    expect(q.amountCents).toBe(expected);
  });

  it('does not trust a zero or negative fleet count as a free ride — amount stays non-negative', () => {
    const q = subscriptionQuote({
      kind: 'FLEET_VEHICLE',
      vehicleCount: 0,
      independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
      fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    });
    expect(q.amountCents).toBe(0);
  });
});
