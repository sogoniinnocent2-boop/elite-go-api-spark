import {
  assertVehicleMatrixAllowsRole,
  classifyVehicleClass,
} from '../src/services/vehiclePolicy';
import {
  computeMidMonthMomentumLevel,
  midMonthNewlyUnlockedLevels,
  midMonthRewardCentsForLevel,
  midMonthWindowKey,
  GROWTH_CAMPAIGN_TEMPLATES,
} from '../src/services/growth/growthPolicy';
import { toIdentityChallengeStatus } from '../src/services/livenessProvider';

describe('Elite Scan vehicle matrix enforcement helpers', () => {
  test('blocks Minibus approval for ordinary Driver audience', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({
        role: 'DRIVER',
        vehicleInfo: { seatCapacity: 15, year: 2022 },
      })
    ).toThrow(/not eligible for Elite Driver/i);
  });

  test('blocks Small car approval for Taxi audience', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({
        role: 'TAXI_DRIVER',
        vehicleInfo: { seatCapacity: 4, year: 2021 },
      })
    ).toThrow(/not eligible for Taxi/i);
  });

  test('allows Six/Seven seater for both audiences and Minibus for Taxi', () => {
    expect(
      assertVehicleMatrixAllowsRole({
        role: 'DRIVER',
        vehicleInfo: { seatCapacity: 6, year: 2020 },
      }).vehicleClass
    ).toBe('SIX_SEATER');
    expect(
      assertVehicleMatrixAllowsRole({
        role: 'TAXI_DRIVER',
        vehicleInfo: { seatCapacity: 7, year: 2019 },
      }).vehicleClass
    ).toBe('SEVEN_SEATER');
    expect(
      assertVehicleMatrixAllowsRole({
        role: 'TAXI_DRIVER',
        vehicleInfo: { vehicleClass: 'MINIBUS', year: 2018 },
      }).vehicleClass
    ).toBe('MINIBUS');
  });

  test('rejects known years below the floor', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({
        role: 'DRIVER',
        // Owner-approved floor is 2006 (inclusive); 2005 is the highest year that must be rejected.
        vehicleInfo: { seatCapacity: 4, year: 2005 },
      })
    ).toThrow(/below the minimum/i);
  });

  test('accepts the floor year itself (2006 is inclusive) — year alone never proves roadworthiness', () => {
    expect(
      assertVehicleMatrixAllowsRole({
        role: 'DRIVER',
        vehicleInfo: { seatCapacity: 4, year: 2006 },
      }).vehicleClass
    ).toBe('SMALL_CAR');
  });

  test('classifyVehicleClass remains stable for matrix inputs', () => {
    expect(classifyVehicleClass({ seatCapacity: 5 })).toBe('SMALL_CAR');
    expect(classifyVehicleClass({ seatCapacity: 10 })).toBe('MINIBUS');
  });
});

describe('Mid-Month Momentum pure policy', () => {
  test('window key uses Africa/Johannesburg calendar month', () => {
    // 2026-12-07 22:00 UTC → still 2026-12 in Johannesburg (UTC+2)
    expect(midMonthWindowKey(Date.UTC(2026, 11, 7, 22, 0, 0))).toBe('2026-12');
  });

  test('computes bronze/silver/gold thresholds and incremental unlocks', () => {
    expect(computeMidMonthMomentumLevel(19).level).toBe('NONE');
    expect(computeMidMonthMomentumLevel(20).level).toBe('BRONZE');
    expect(computeMidMonthMomentumLevel(35).level).toBe('SILVER');
    expect(computeMidMonthMomentumLevel(50).level).toBe('GOLD');

    expect(midMonthNewlyUnlockedLevels('NONE', 'BRONZE')).toEqual(['BRONZE']);
    expect(midMonthNewlyUnlockedLevels('BRONZE', 'GOLD')).toEqual(['SILVER', 'GOLD']);
    expect(midMonthNewlyUnlockedLevels('GOLD', 'GOLD')).toEqual([]);

    expect(midMonthRewardCentsForLevel('BRONZE')).toBe(5_000);
    expect(midMonthRewardCentsForLevel('SILVER')).toBe(10_000);
    expect(midMonthRewardCentsForLevel('GOLD')).toBe(20_000);
  });

  test('mid-month template excludes cash and PayShap', () => {
    const tpl = GROWTH_CAMPAIGN_TEMPLATES.find((t) => t.templateId === 'tpl_mid_month_momentum');
    expect(tpl?.defaultEligiblePaymentMethods).toEqual(['CARD', 'ELITE_PAY']);
  });
});

describe('Identity Shield — no false VERIFIED mapping', () => {
  test('provider unavailable/expired/pending never map to VERIFIED', () => {
    expect(toIdentityChallengeStatus('PROVIDER_UNAVAILABLE')).toBe('REVIEW_REQUIRED');
    expect(toIdentityChallengeStatus('EXPIRED')).toBe('RETRY_REQUIRED');
    expect(toIdentityChallengeStatus('PENDING')).toBe('PENDING');
    expect(toIdentityChallengeStatus('REVIEW_REQUIRED')).toBe('REVIEW_REQUIRED');
    expect(toIdentityChallengeStatus('VERIFIED')).toBe('VERIFIED');
  });
});
