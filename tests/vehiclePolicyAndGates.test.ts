import {
  classifyVehicleClass,
  vehicleClassBlocksDriverOnline,
  vehicleEligibilityForService,
} from '../src/services/vehiclePolicy';
import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { findMallEntrances, SA_MALL_ENTRANCES } from '../src/services/maps/placesCategories';
import { getAnnualPeriod, getDailyPeriod } from '../src/services/statementService';

describe('Vehicle class eligibility (Small car, Six-seater, Seven-seater, Minibus)', () => {
  test('classifies small cars, 6-seaters, 7-seaters, and minibuses accurately', () => {
    expect(classifyVehicleClass({ seatCapacity: 4 })).toBe('SMALL_CAR');
    expect(classifyVehicleClass({ seatCapacity: 5 })).toBe('SMALL_CAR');
    expect(classifyVehicleClass({ seatCapacity: 6 })).toBe('SIX_SEATER');
    expect(classifyVehicleClass({ vehicleClass: 'SIX_SEATER' })).toBe('SIX_SEATER');
    expect(classifyVehicleClass({ seatCapacity: 7 })).toBe('SEVEN_SEATER');
    expect(classifyVehicleClass({ vehicleClass: 'SEVEN_SEATER' })).toBe('SEVEN_SEATER');
    expect(classifyVehicleClass({ seatCapacity: 15 })).toBe('MINIBUS');
    expect(classifyVehicleClass({ vehicleClass: 'QUANTUM' })).toBe('MINIBUS');
    expect(classifyVehicleClass({ vehicleClass: 'MINIBUS' })).toBe('MINIBUS');
  });

  test('6-seaters and 7-seaters are eligible for BOTH Driver and Taxi; small cars taxi=NO; minibuses Taxi-only', () => {
    expect(vehicleEligibilityForService('SMALL_CAR')).toEqual({
      vehicleClass: 'SMALL_CAR',
      driverEligible: true,
      taxiEligible: false,
    });
    expect(vehicleEligibilityForService('SIX_SEATER')).toEqual({
      vehicleClass: 'SIX_SEATER',
      driverEligible: true,
      taxiEligible: true,
    });
    expect(vehicleEligibilityForService('SEVEN_SEATER')).toEqual({
      vehicleClass: 'SEVEN_SEATER',
      driverEligible: true,
      taxiEligible: true,
    });
    expect(vehicleEligibilityForService('MINIBUS')).toEqual({
      vehicleClass: 'MINIBUS',
      driverEligible: false,
      taxiEligible: true,
    });
  });

  test('ordinary Driver go-online gate rejects Minibus vehicles and allows approved 7-seaters', () => {
    const baseDriver = {
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      identityVerificationStatus: 'APPROVED',
      selfiePath: 'drivers/test/selfie.jpg',
      documentReview: {
        selfie: { status: 'APPROVED' },
        identity: { status: 'APPROVED' },
        licence: { status: 'APPROVED' },
        prdp: { status: 'APPROVED' },
      },
      licenceInfo: {
        licenceNumber: 'L12345',
        expiryDate: '2030-01-01',
        licenceReviewStatus: 'APPROVED',
        prdpNumber: 'P12345',
        prdpExpiryDate: '2030-01-01',
        prdpReviewStatus: 'APPROVED',
      },
      vehicleInfo: {
        registrationNumber: 'ELG777GP',
        year: 2021,
        vehicleApprovalStatus: 'APPROVED',
        eliteScanStatus: 'APPROVED',
      },
    };
    const discs = [{ status: 'ACTIVE', expiresAt: Date.now() + 30 * 86_400_000 }];

    const sevenSeater = evaluateEliteDriverEligibility(
      { ...baseDriver, vehicleSeatCapacity: 7 },
      discs
    );
    expect(sevenSeater.eligible).toBe(true);

    const sixSeater = evaluateEliteDriverEligibility(
      { ...baseDriver, vehicleSeatCapacity: 6 },
      discs
    );
    expect(sixSeater.eligible).toBe(true);

    const minibus = evaluateEliteDriverEligibility(
      { ...baseDriver, vehicleSeatCapacity: 15 },
      discs
    );
    expect(minibus.eligible).toBe(false);
    expect(minibus.reasons.map((r) => r.code)).toContain('VEHICLE_MINIBUS_TAXI_ONLY');
    expect(vehicleClassBlocksDriverOnline({ capacity: 14 })).toMatch(/Taxi Services only/i);
  });
});

describe('South African shopping mall gates & statement periods', () => {
  test('returns multi-gate pickup zones for major South African shopping malls', () => {
    expect(SA_MALL_ENTRANCES.length).toBeGreaterThanOrEqual(8);
    expect(findMallEntrances('Rustenburg Mall').length).toBeGreaterThanOrEqual(2);
    expect(findMallEntrances('Sandton').length).toBeGreaterThanOrEqual(2);
    expect(findMallEntrances('Waterfall Mall').some((g) => g.gateName.includes('Entrance'))).toBe(true);
  });

  test('computes daily and annual Johannesburg statement periods cleanly', () => {
    const ref = Date.UTC(2026, 11, 6, 12, 0, 0);
    const daily = getDailyPeriod(ref);
    expect(daily.end - daily.start).toBe(86_400_000 - 1);
    const annual = getAnnualPeriod(ref);
    expect(annual.end).toBeGreaterThan(annual.start);
    expect(new Date(annual.start + 2 * 3600_000).getUTCFullYear()).toBe(2026);
  });
});
