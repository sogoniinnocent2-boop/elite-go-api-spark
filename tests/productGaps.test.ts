/**
 * Product-gap unit coverage: vehicle year, recognition thresholds, tip presets.
 */
import {
  MIN_VEHICLE_YEAR,
  assertVehicleYearEligible,
  parseVehicleYear,
  vehicleYearBlocksOnline,
} from '../src/services/vehiclePolicy';
import { RECOGNITION_THRESHOLDS } from '../src/services/driverIntelligenceService';
import { ALLOWED_TIP_CENTS } from '../src/validation/schemas';

describe('vehiclePolicy year ≥ 2006', () => {
  it('parses year strings and numbers', () => {
    expect(parseVehicleYear('2015')).toBe(2015);
    expect(parseVehicleYear(2012)).toBe(2012);
    expect(parseVehicleYear('')).toBeNull();
  });

  it('rejects years below floor', () => {
    expect(() => assertVehicleYearEligible(2005)).toThrow(/2006/);
    expect(() => assertVehicleYearEligible('1999')).toThrow(/not eligible/);
  });

  it('accepts years on or after floor', () => {
    expect(assertVehicleYearEligible(MIN_VEHICLE_YEAR)).toBe(2006);
    expect(assertVehicleYearEligible(2006)).toBe(2006);
    expect(assertVehicleYearEligible('2022')).toBe(2022);
  });

  it('blocks go-online for old vehicles', () => {
    expect(vehicleYearBlocksOnline({ year: '2005' })).toMatch(/2006/);
    expect(vehicleYearBlocksOnline({ year: '2006' })).toBeNull();
    expect(vehicleYearBlocksOnline({ year: '2018' })).toBeNull();
    expect(vehicleYearBlocksOnline(null)).toBeNull();
  });
});

describe('recognition thresholds are transparent', () => {
  it('exposes Bronze/Silver/Gold trip + rating + acceptance floors', () => {
    expect(RECOGNITION_THRESHOLDS.BRONZE.minCompletedTrips).toBe(5);
    expect(RECOGNITION_THRESHOLDS.SILVER.minCompletedTrips).toBe(25);
    expect(RECOGNITION_THRESHOLDS.GOLD.minCompletedTrips).toBe(75);
    expect(RECOGNITION_THRESHOLDS.GOLD.minAverageRating).toBeGreaterThanOrEqual(4.5);
    expect(RECOGNITION_THRESHOLDS.BRONZE.minAcceptanceRatePercent).toBeGreaterThan(0);
  });
});

describe('tip presets', () => {
  it('includes 0/500/1000/2000 style amounts', () => {
    expect(ALLOWED_TIP_CENTS).toEqual(expect.arrayContaining([0, 500, 1000, 2000]));
  });
});
