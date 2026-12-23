import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { compliantEliteDriver } from './fixtures/eliteDriver';
import {
  VEHICLE_COMPLIANCE_REMINDER_DAYS,
  evaluateCompliance,
  parseComplianceExpiry,
} from '../src/services/vehicleCompliancePolicy';
import { applicableReminder as docApplicableReminder } from '../src/services/documentExpiryPolicy';

describe('vehicleCompliancePolicy', () => {
  const NOW = Date.parse('2026-12-06T10:00:00.000Z');

  it('parses epoch ms and YYYY-MM-DD expiry fields', () => {
    expect(parseComplianceExpiry('2030-01-15')).toBe(Date.parse('2030-01-15T23:59:59.999Z'));
    expect(parseComplianceExpiry(NOW)).toBe(NOW);
    expect(parseComplianceExpiry('')).toBeNull();
  });

  it('uses 30/14/7/3/0 reminder windows', () => {
    expect(VEHICLE_COMPLIANCE_REMINDER_DAYS).toEqual([30, 14, 7, 3, 0]);
    expect(docApplicableReminder(10, VEHICLE_COMPLIANCE_REMINDER_DAYS)).toEqual({ intervalDays: 14, level: 'IMPORTANT' });
    expect(docApplicableReminder(0, VEHICLE_COMPLIANCE_REMINDER_DAYS)).toEqual({ intervalDays: 0, level: 'EXPIRY' });
    expect(docApplicableReminder(31, VEHICLE_COMPLIANCE_REMINDER_DAYS)).toBeNull();
  });

  it('blocks when a mandatory vehicle compliance doc is expired', () => {
    const past = NOW - 2 * 86_400_000;
    const evaln = evaluateCompliance(
      compliantEliteDriver({
        vehicleInfo: {
          ...compliantEliteDriver().vehicleInfo,
          roadworthyExpiresAt: past,
          operatingLicenceExpiresAt: NOW + 90 * 86_400_000,
          insuranceExpiresAt: NOW + 90 * 86_400_000,
        },
        eliteScanLedger: { renewalDueAtMs: NOW + 90 * 86_400_000 },
      }),
      NOW
    );
    expect(evaln.blocked).toBe(true);
    expect(evaln.reasons.some((r) => r.code === 'VEHICLE_COMPLIANCE_ROADWORTHY_EXPIRED')).toBe(true);
  });

  it('honours a temporary admin override', () => {
    const past = NOW - 86_400_000;
    const evaln = evaluateCompliance(
      compliantEliteDriver({
        vehicleInfo: {
          ...compliantEliteDriver().vehicleInfo,
          roadworthyExpiresAt: past,
          operatingLicenceExpiresAt: NOW + 10 * 86_400_000,
          insuranceExpiresAt: NOW + 10 * 86_400_000,
        },
        eliteScanLedger: { renewalDueAtMs: NOW + 10 * 86_400_000 },
      }),
      NOW,
      { active: true, reason: 'Awaiting scan appointment', expiresAtMs: NOW + 7 * 86_400_000 }
    );
    expect(evaln.overrideActive).toBe(true);
    expect(evaln.blocked).toBe(false);
  });

  it('flags expiring docs inside reminder windows', () => {
    const inSevenDays = NOW + 7 * 86_400_000;
    const evaln = evaluateCompliance(
      compliantEliteDriver({
        vehicleInfo: {
          ...compliantEliteDriver().vehicleInfo,
          roadworthyExpiresAt: inSevenDays,
          operatingLicenceExpiresAt: NOW + 120 * 86_400_000,
          insuranceExpiresAt: NOW + 120 * 86_400_000,
        },
        eliteScanLedger: { renewalDueAtMs: NOW + 120 * 86_400_000 },
      }),
      NOW
    );
    expect(evaln.blocked).toBe(false);
    expect(evaln.expiringSoon.some((e) => e.kind === 'ROADWORTHY')).toBe(true);
  });
});

describe('driverOnlineEligibility + vehicle compliance', () => {
  const discs = [{ status: 'ACTIVE', expiresAt: Date.now() + 30 * 86_400_000 }];

  it('adds VEHICLE_COMPLIANCE_* codes when insurance is mandatory for the vehicle', () => {
    const past = Date.parse('2026-01-01T00:00:00.000Z');
    const out = evaluateEliteDriverEligibility(
      compliantEliteDriver({
        vehicleInfo: {
          ...compliantEliteDriver().vehicleInfo,
          insuranceRequired: true,
          insuranceExpiresAt: past,
          roadworthyExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
          operatingLicenceExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
        },
        eliteScanLedger: { renewalDueAtMs: Date.parse('2031-01-01T00:00:00.000Z') },
      }),
      discs,
      Date.parse('2026-12-06T10:00:00.000Z')
    );
    expect(out.eligible).toBe(false);
    expect(out.reasons.map((r) => r.code)).toContain('VEHICLE_COMPLIANCE_INSURANCE_EXPIRED');
  });

  it('does not block Online for optional missing/expired insurance', () => {
    const past = Date.parse('2026-01-01T00:00:00.000Z');
    const out = evaluateEliteDriverEligibility(
      compliantEliteDriver({
        vehicleInfo: {
          ...compliantEliteDriver().vehicleInfo,
          insuranceRequired: false,
          insuranceExpiresAt: past,
          roadworthyExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
          operatingLicenceExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
        },
        eliteScanLedger: { renewalDueAtMs: Date.parse('2031-01-01T00:00:00.000Z') },
      }),
      discs,
      Date.parse('2026-12-06T10:00:00.000Z')
    );
    expect(out.reasons.map((r) => r.code)).not.toContain('VEHICLE_COMPLIANCE_INSURANCE_EXPIRED');
  });
});
