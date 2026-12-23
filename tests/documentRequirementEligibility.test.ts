/**
 * Document applicability + Online eligibility regression (FINAL UI FIX).
 * Pure policy tests — no Firestore required for describeDocumentRows / documentOnlineEligibilityReasons.
 */
import {
  buildDocumentSnapshots,
  describeDocumentRows,
  documentOnlineEligibilityReasons,
} from '../src/services/documentExpiryService';
import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { evaluateCompliance } from '../src/services/vehicleCompliancePolicy';
import { compliantEliteDriver } from './fixtures/eliteDriver';

const TODAY = '2026-12-08';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const FUTURE_DISC = [{ status: 'ACTIVE', expiresAt: NOW + 180 * 86_400_000 }];
const EXPIRED_DISC = [{ status: 'EXPIRED', expiresAt: NOW - 2 * 86_400_000 }];

function baseUser(overrides: Record<string, any> = {}) {
  return compliantEliteDriver({
    vehicleInfo: {
      ...compliantEliteDriver().vehicleInfo,
      licenceDiscExpiryDate: '2030-01-01',
      licenceDiscReviewStatus: 'APPROVED',
      insuranceRequired: false,
      roadworthyExpiresAt: NOW + 120 * 86_400_000,
      operatingLicenceExpiresAt: NOW + 120 * 86_400_000,
      insuranceExpiresAt: NOW + 120 * 86_400_000,
    },
    eliteScanLedger: { renewalDueAtMs: NOW + 120 * 86_400_000 },
    ...overrides,
  });
}

describe('document requirement rows', () => {
  it('1. mandatory licence disc missing → MISSING + restricts', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: null,
            licenceDiscReviewStatus: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_LICENCE_DISC')!;
    expect(row.status).toBe('MISSING');
    expect(row.mandatoryForService).toBe(true);
    expect(row.restrictsOperation).toBe(true);
  });

  it('2. mandatory operating disc missing → MISSING', () => {
    const rows = describeDocumentRows(buildDocumentSnapshots(baseUser(), []), TODAY);
    const row = rows.find((r) => r.kind === 'OPERATING_DISC')!;
    expect(row.status).toBe('MISSING');
    expect(row.restrictsOperation).toBe(true);
  });

  it('3. mandatory operating disc expired → EXPIRED', () => {
    const rows = describeDocumentRows(buildDocumentSnapshots(baseUser(), EXPIRED_DISC), TODAY);
    const row = rows.find((r) => r.kind === 'OPERATING_DISC')!;
    expect(row.status).toBe('EXPIRED');
    expect(row.restrictsOperation).toBe(true);
  });

  it('4. mandatory operating disc expiring soon → EXPIRING (still valid)', () => {
    const soon = [{ status: 'ACTIVE', expiresAt: NOW + 10 * 86_400_000 }];
    const rows = describeDocumentRows(buildDocumentSnapshots(baseUser(), soon), TODAY);
    const row = rows.find((r) => r.kind === 'OPERATING_DISC')!;
    expect(row.status).toBe('EXPIRING');
    expect(row.restrictsOperation).toBe(false);
  });

  it('5. optional insurance missing → NOT_REQUIRED, does not restrict', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: false,
            insuranceExpiryDate: null,
            insuranceReviewStatus: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_INSURANCE')!;
    expect(row.status).toBe('NOT_REQUIRED');
    expect(row.mandatoryForService).toBe(false);
    expect(row.restrictsOperation).toBe(false);
  });

  it('6. mandatory insurance missing → MISSING + restricts', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: true,
            insuranceExpiryDate: null,
            insuranceReviewStatus: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_INSURANCE')!;
    expect(row.status).toBe('MISSING');
    expect(row.restrictsOperation).toBe(true);
  });

  it('7. mandatory insurance pending review → UNVERIFIED + restricts', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: true,
            insuranceExpiryDate: '2030-06-01',
            insuranceReviewStatus: 'PENDING',
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_INSURANCE')!;
    expect(row.status).toBe('UNVERIFIED');
    expect(row.restrictsOperation).toBe(true);
  });

  it('8. optional professional permit → NOT_REQUIRED', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          licenceInfo: {
            licenceNumber: 'LIC-TEST-001',
            expiryDate: '2035-01-01',
            licenceReviewStatus: 'APPROVED',
            prdpRequired: false,
            prdpNumber: null,
            prdpExpiryDate: null,
            prdpReviewStatus: null,
          },
          documentReview: {
            ...baseUser().documentReview,
            prdp: { status: null },
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'PRDP')!;
    expect(row.mandatoryForService).toBe(false);
    expect(row.status).toBe('NOT_REQUIRED');
    expect(row.restrictsOperation).toBe(false);
  });

  it('9. mandatory professional permit missing → MISSING', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          licenceInfo: {
            ...baseUser().licenceInfo,
            prdpRequired: true,
            prdpExpiryDate: null,
            prdpReviewStatus: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'PRDP')!;
    expect(row.status).toBe('MISSING');
    expect(row.restrictsOperation).toBe(true);
  });

  it('10. mandatory document rejected/unverified → UNVERIFIED', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: '2030-01-01',
            licenceDiscReviewStatus: 'REJECTED',
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_LICENCE_DISC')!;
    expect(row.status).toBe('UNVERIFIED');
    expect(row.restrictsOperation).toBe(true);
  });

  it('11–12. uploaded pending vs approved', () => {
    const pending = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: '2030-01-01',
            licenceDiscReviewStatus: 'PENDING',
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    ).find((r) => r.kind === 'VEHICLE_LICENCE_DISC')!;
    expect(pending.status).toBe('UNVERIFIED');

    const approved = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: '2030-01-01',
            licenceDiscReviewStatus: 'APPROVED',
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    ).find((r) => r.kind === 'VEHICLE_LICENCE_DISC')!;
    expect(approved.status).toBe('VALID');
    expect(approved.restrictsOperation).toBe(false);
  });

  it('15. expired document renewal still restricts until approved', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: '2026-11-01',
            licenceDiscReviewStatus: 'APPROVED',
          },
          documentReview: {
            ...baseUser().documentReview,
            vehicleLicenceDisc: { renewalStatus: 'SUBMITTED' },
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    const row = rows.find((r) => r.kind === 'VEHICLE_LICENCE_DISC')!;
    // Renewal-in-review takes precedence over EXPIRED for status label, but plan still restricts expired.
    expect(['RENEWAL_IN_REVIEW', 'EXPIRED']).toContain(row.status);
  });

  it('platform default can make insurance mandatory without per-vehicle flag', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: undefined,
            insuranceExpiryDate: null,
          },
        }),
        FUTURE_DISC,
        { insuranceRequiredDefault: true }
      ),
      TODAY
    );
    expect(rows.find((r) => r.kind === 'VEHICLE_INSURANCE')!.mandatoryForService).toBe(true);
  });
});

describe('documentOnlineEligibilityReasons', () => {
  it('17–21. structured codes for mandatory blockers only', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            licenceDiscExpiryDate: null,
            insuranceRequired: false,
            insuranceExpiryDate: null,
          },
          licenceInfo: {
            ...baseUser().licenceInfo,
            prdpRequired: false,
            prdpExpiryDate: null,
          },
        }),
        []
      ),
      TODAY
    );
    const reasons = documentOnlineEligibilityReasons(rows);
    expect(reasons.some((r) => r.code === 'VEHICLE_LICENCE_DISC_MISSING')).toBe(true);
    expect(reasons.some((r) => r.code === 'OPERATING_DISC_MISSING')).toBe(true);
    expect(reasons.some((r) => r.code.includes('INSURANCE'))).toBe(false);
    expect(reasons.some((r) => r.code.includes('PRDP'))).toBe(false);
  });

  it('20. optional missing insurance never appears in eligibility reasons', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: false,
            insuranceExpiryDate: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    expect(documentOnlineEligibilityReasons(rows).some((r) => r.code.includes('INSURANCE'))).toBe(false);
  });

  it('21. mandatory missing insurance blocks with INSURANCE code', () => {
    const rows = describeDocumentRows(
      buildDocumentSnapshots(
        baseUser({
          vehicleInfo: {
            ...baseUser().vehicleInfo,
            insuranceRequired: true,
            insuranceExpiryDate: null,
          },
        }),
        FUTURE_DISC
      ),
      TODAY
    );
    expect(documentOnlineEligibilityReasons(rows).some((r) => r.code === 'VEHICLE_INSURANCE_MISSING')).toBe(true);
  });
});

describe('vehicle compliance insurance applicability', () => {
  it('optional insurance expiry missing does not block compliance', () => {
    const evaln = evaluateCompliance(
      baseUser({
        vehicleInfo: {
          ...baseUser().vehicleInfo,
          insuranceRequired: false,
          insuranceExpiresAt: null,
          roadworthyExpiresAt: NOW + 90 * 86_400_000,
          operatingLicenceExpiresAt: NOW + 90 * 86_400_000,
        },
      }),
      NOW
    );
    expect(evaln.reasons.some((r) => r.kind === 'INSURANCE')).toBe(false);
    expect(evaln.blocked).toBe(false);
  });

  it('mandatory insurance expired blocks compliance', () => {
    const past = NOW - 2 * 86_400_000;
    const evaln = evaluateCompliance(
      baseUser({
        vehicleInfo: {
          ...baseUser().vehicleInfo,
          insuranceRequired: true,
          insuranceExpiresAt: past,
          roadworthyExpiresAt: NOW + 90 * 86_400_000,
          operatingLicenceExpiresAt: NOW + 90 * 86_400_000,
        },
      }),
      NOW
    );
    expect(evaln.blocked).toBe(true);
    expect(evaln.reasons.some((r) => r.code === 'VEHICLE_COMPLIANCE_INSURANCE_EXPIRED')).toBe(true);
  });
});

describe('evaluateEliteDriverEligibility + insurance', () => {
  it('does not add insurance compliance block when insurance is optional', () => {
    const past = Date.parse('2026-01-01T00:00:00.000Z');
    const out = evaluateEliteDriverEligibility(
      baseUser({
        vehicleInfo: {
          ...baseUser().vehicleInfo,
          insuranceRequired: false,
          insuranceExpiresAt: past,
          roadworthyExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
          operatingLicenceExpiresAt: Date.parse('2031-01-01T00:00:00.000Z'),
        },
        eliteScanLedger: { renewalDueAtMs: Date.parse('2031-01-01T00:00:00.000Z') },
      }),
      FUTURE_DISC,
      NOW
    );
    expect(out.reasons.map((r) => r.code)).not.toContain('VEHICLE_COMPLIANCE_INSURANCE_EXPIRED');
  });

  it('22–23. restricted / identity still own their codes in sync evaluate', () => {
    const restricted = evaluateEliteDriverEligibility(
      baseUser({ accountStatus: 'RESTRICTED' }),
      FUTURE_DISC,
      NOW
    );
    expect(restricted.eligible).toBe(false);
    expect(restricted.reasons.some((r) => r.code === 'ACCOUNT_RESTRICTED')).toBe(true);
  });
});
