import { VEHICLE_DEFECT_TYPES } from '../src/services/vehicleDefectReportService';
import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { compliantEliteDriver } from './fixtures/eliteDriver';

describe('vehicle defect reporting', () => {
  test('canonical defect types cover directive categories', () => {
    expect(VEHICLE_DEFECT_TYPES).toEqual(
      expect.arrayContaining([
        'DAMAGED_VEHICLE',
        'DIRTY_VEHICLE',
        'UNSAFE_TYRES',
        'BROKEN_SEATBELTS',
        'UNSAFE_DRIVING',
        'INCORRECT_VEHICLE',
        'REGISTRATION_MISMATCH',
      ])
    );
  });

  test('active vehicleComplianceHold blocks go-online', () => {
    const now = Date.now();
    const user = compliantEliteDriver({
      vehicleComplianceHold: { active: true, reason: 'Unsafe tyres reported', reportId: 'vd-test' },
    });
    const result = evaluateEliteDriverEligibility(
      user,
      [{ status: 'ACTIVE', expiresAt: now + 30 * 24 * 3600 * 1000 }],
      now,
      [
        { slot: 'SELFIE', status: 'UPLOADED', reviewStatus: 'APPROVED' },
        { slot: 'IDENTITY_DOCUMENT', status: 'UPLOADED', reviewStatus: 'APPROVED' },
        { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'APPROVED' },
      ]
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.code === 'VEHICLE_DEFECT_HOLD')).toBe(true);
  });
});
