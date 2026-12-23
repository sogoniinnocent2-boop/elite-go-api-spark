import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { identityChallengeBlocksOnline } from '../src/services/identityChallengeService';
import {
  canReportUnverifiedArrival,
  evaluateArrival,
  MANUAL_ARRIVAL_MAX_DISTANCE_M,
} from '../src/services/arrivalVerification';

const NOW = Date.UTC(2026, 11, 8, 8, 0, 0);

function compliantDriver(overrides: Record<string, unknown> = {}) {
  return {
    role: 'DRIVER',
    verificationStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    status: 'ACTIVE',
    identityDocumentType: 'SA_ID',
    selfiePath: 'selfies/x.jpg',
    documentReview: {
      selfie: { status: 'APPROVED' },
      identity: { status: 'APPROVED' },
      licence: { status: 'APPROVED' },
      prdp: { status: 'APPROVED' },
    },
    identityVerificationStatus: 'APPROVED',
    licenceInfo: {
      licenceNumber: '123456',
      expiryDate: '2030-01-01',
      licenceReviewStatus: 'APPROVED',
      prdpNumber: 'P1',
      prdpExpiryDate: '2030-01-01',
      prdpReviewStatus: 'APPROVED',
    },
    vehicleInfo: {
      registrationNumber: 'ABC123GP',
      vehicleApprovalStatus: 'APPROVED',
      year: '2020',
      eliteScanStatus: 'APPROVED',
    },
    ...overrides,
  };
}

const activeDisc = [{ status: 'ACTIVE', expiresAt: NOW + 86_400_000 }];

describe('M18 driver eligibility enforcement', () => {
  test('RESTRICTED / DISABLED / UNDER_REVIEW accounts are not eligible', () => {
    for (const standing of ['RESTRICTED', 'DISABLED', 'UNDER_REVIEW'] as const) {
      const out = evaluateEliteDriverEligibility(
        compliantDriver({ accountStatus: standing }),
        activeDisc,
        NOW
      );
      expect(out.eligible).toBe(false);
      expect(out.reasons[0]?.code).toBe(`ACCOUNT_${standing}`);
    }
  });

  test('Identity Shield PENDING hard-blocks go-online / accept', () => {
    const reason = identityChallengeBlocksOnline(
      { status: 'PENDING', dueAt: NOW + 10 * 60_000 },
      NOW
    );
    expect(reason?.code).toBe('IDENTITY_CHALLENGE_PENDING');
  });

  test('manual arrival claim refused when 106 km away', () => {
    const evaluation = evaluateArrival(
      {
        pickupLocation: { latitude: -26.1076, longitude: 28.0567 },
        driverLocationServer: {
          latitude: -25.6,
          longitude: 27.2,
          accuracy: 10,
          receivedAt: NOW,
          clientTimestampMs: NOW,
        },
      },
      NOW
    );
    expect(evaluation.verified).toBe(false);
    expect(evaluation.reason).toBe('OUTSIDE_PICKUP_RADIUS');
    expect(evaluation.distanceMeters!).toBeGreaterThan(MANUAL_ARRIVAL_MAX_DISTANCE_M);
    const gate = canReportUnverifiedArrival(evaluation);
    expect(gate.ok).toBe(false);
    expect(gate.code).toBe('TOO_FAR_FOR_MANUAL_ARRIVAL');
  });

  test('manual arrival still allowed for near-pickup GPS accuracy failures', () => {
    const evaluation = evaluateArrival(
      {
        pickupLocation: { latitude: -26.1076, longitude: 28.0567 },
        driverLocationServer: {
          latitude: -26.1076,
          longitude: 28.0567,
          accuracy: 80,
          receivedAt: NOW,
          clientTimestampMs: NOW,
        },
      },
      NOW
    );
    expect(evaluation.reason).toBe('GPS_ACCURACY_TOO_LOW');
    expect(canReportUnverifiedArrival(evaluation).ok).toBe(true);
  });
});
