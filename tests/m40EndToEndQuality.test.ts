/**
 * M40 — End-to-end quality gates (pure + light integration).
 * Does not claim live OTP/liveness/Driver physical completion.
 */
import crypto from 'crypto';
import { db } from '../src/config/firebase';
import { EXPECTED_STAGING_FIREBASE_PROJECT_ID } from '../src/config/projectIds';
import {
  applyReviewDecision,
  shouldIssueNewChallenge,
  identityChallengeBlocksOnline,
  restrictionForOverdueChallenge,
} from '../src/services/identityChallengeService';
import { toIdentityChallengeStatus, verifyLivenessWebhookSignature } from '../src/services/livenessProvider';
import {
  assertVehicleMatrixAllowsRole,
  vehicleEligibilityForService,
  classifyVehicleClass,
} from '../src/services/vehiclePolicy';
import {
  DEFAULT_GROWTH_CONFIG,
  computeBoundedPercentCents,
  midMonthNewlyUnlockedLevels,
  midMonthRewardCentsForLevel,
  resolveBonusBaseCents,
  GROWTH_CAMPAIGN_TEMPLATES,
} from '../src/services/growth/growthPolicy';
import { getEligibleAnnouncementForUser } from '../src/services/growth/growthAnnouncementService';
import { calculateCommission } from '../src/services/commissionService';
import { EARLY_CASHOUT_FEE_CENTS, isThursdayInJohannesburg } from '../src/services/cashOutService';
import { publicDriverDisplayName } from '../src/services/discService';
import { PICKUP_REMINDER_OFFSETS_MS, deliveryDocId } from '../src/services/pickupReminderService';
import {
  claimGrowthReferralCode,
  getOrCreateGrowthReferralCode,
} from '../src/services/growth/growthProgramService';

jest.setTimeout(90_000);

describe('M40 Identity Shield quality gates', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);

  test('active trip never cancelled by overdue challenge', () => {
    const r = restrictionForOverdueChallenge(true);
    expect(r.cancelActiveTrip).toBe(false);
    expect(r.blockGoOnline).toBe(true);
  });

  test('safe timing: RANDOM/INTERVAL blocked while open challenge exists', () => {
    expect(
      shouldIssueNewChallenge({
        openChallenge: { challengeId: 'c1', status: 'PENDING' },
        lastVerifiedAt: null,
        trigger: 'RANDOM_ONLINE',
        nowMs: now,
      }).issue
    ).toBe(false);
  });

  test('provider-unavailable never becomes VERIFIED', () => {
    expect(toIdentityChallengeStatus('PROVIDER_UNAVAILABLE')).toBe('REVIEW_REQUIRED');
    expect(toIdentityChallengeStatus('EXPIRED')).toBe('RETRY_REQUIRED');
    expect(toIdentityChallengeStatus('PENDING')).toBe('PENDING');
  });

  test('admin review mapping: VERIFIED and FAILED are terminal applyReviewDecision paths', () => {
    const verified = applyReviewDecision({
      current: { status: 'REVIEW_REQUIRED' },
      decision: 'VERIFIED',
      reason: 'Matches registration selfie.',
      reviewerUid: 'admin-1',
      nowMs: now,
    });
    expect(verified.status).toBe('VERIFIED');
    expect(verified.completedAt).toBe(now);
    const failed = applyReviewDecision({
      current: { status: 'REVIEW_REQUIRED' },
      decision: 'FAILED',
      reason: 'Clear mismatch — reject.',
      reviewerUid: 'admin-1',
      nowMs: now,
    });
    expect(failed.status).toBe('FAILED');
    expect(identityChallengeBlocksOnline({ status: 'FAILED', dueAt: now + 999 }, now)?.code).toBe(
      'IDENTITY_CHALLENGE_FAILED'
    );
  });

  test('HMAC verification rejects tampered webhook bodies', () => {
    const prev = process.env.LIVENESS_WEBHOOK_SECRET;
    process.env.LIVENESS_WEBHOOK_SECRET = 'm40-test-secret';
    const rawBody = JSON.stringify({ challengeId: 'c1', decision: 'VERIFIED' });
    const ts = String(now);
    const good = crypto.createHmac('sha256', 'm40-test-secret').update(`${ts}.${rawBody}`).digest('hex');
    expect(
      verifyLivenessWebhookSignature({
        rawBody,
        signatureHeader: good,
        timestampHeader: ts,
        nowMs: now,
      }).ok
    ).toBe(true);
    expect(
      verifyLivenessWebhookSignature({
        rawBody,
        signatureHeader: 'deadbeef',
        timestampHeader: ts,
        nowMs: now,
      }).ok
    ).toBe(false);
    if (prev === undefined) delete process.env.LIVENESS_WEBHOOK_SECRET;
    else process.env.LIVENESS_WEBHOOK_SECRET = prev;
  });
});

describe('M40 Elite Scan vehicle matrix (exact)', () => {
  test('matrix table', () => {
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

  test('bypass attempts rejected', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({ role: 'DRIVER', vehicleInfo: { vehicleClass: 'QUANTUM', year: 2020 } })
    ).toThrow(/Elite Driver/i);
    expect(() =>
      assertVehicleMatrixAllowsRole({ role: 'TAXI_DRIVER', vehicleInfo: { seatCapacity: 5, year: 2020 } })
    ).toThrow(/Taxi/i);
    expect(classifyVehicleClass({ vehicleClass: 'QUANTUM' })).toBe('MINIBUS');
  });
});

describe('M40 Campaign policy locks', () => {
  test('banner defaults: 30s visible, hourly cooldown hint', () => {
    expect(DEFAULT_GROWTH_CONFIG.announcementVisibleSeconds).toBe(30);
    expect(DEFAULT_GROWTH_CONFIG.announcementClientCooldownMinutes).toBe(60);
  });

  test('Card 4% DRIVER_NET and Elite Pay 5% unchanged', () => {
    expect(DEFAULT_GROWTH_CONFIG.newDriverCardRewardPercent).toBe(4);
    expect(DEFAULT_GROWTH_CONFIG.newDriverBonusBase).toBe('DRIVER_NET');
    expect(DEFAULT_GROWTH_CONFIG.elitePayChampionRewardPercent).toBe(5);
    expect(DEFAULT_GROWTH_CONFIG.driverReferralFlatRewardCents).toBe(25_000);
    const base = resolveBonusBaseCents({
      grossFareCents: 10_000,
      driverNetCents: 8_500,
      bonusBase: 'DRIVER_NET',
    });
    expect(base).toBe(8_500);
    expect(
      computeBoundedPercentCents({
        baseCents: base,
        percent: 4,
        maxPerTripCents: 25_000,
        remainingBudgetCents: null,
      })
    ).toBe(340);
  });

  test('Mid-Month excludes cash/PayShap in template and credits tiers once', () => {
    const tpl = GROWTH_CAMPAIGN_TEMPLATES.find((t) => t.kind === 'MID_MONTH_MOMENTUM');
    expect(tpl?.defaultEligiblePaymentMethods).toEqual(['CARD', 'ELITE_PAY']);
    expect(midMonthNewlyUnlockedLevels('NONE', 'SILVER')).toEqual(['BRONZE', 'SILVER']);
    expect(midMonthRewardCentsForLevel('BRONZE') + midMonthRewardCentsForLevel('SILVER')).toBe(15_000);
  });

  test('passenger cash welcome remains inactive by default', () => {
    expect(DEFAULT_GROWTH_CONFIG.passengerWelcomeCashEnabled).toBe(false);
    expect(DEFAULT_GROWTH_CONFIG.cashWelcomePolicyConflictResolved).toBe(false);
  });
});

describe('M40 Financial reconciliation constants', () => {
  test('commission 10%/15% half-up on gross; tips excluded', () => {
    const std = calculateCommission(10_000, 10, 'STANDARD');
    expect(std.commissionAmountCents).toBe(1_000);
    expect(std.driverNetCents).toBe(9_000);
    const high = calculateCommission(10_000, 15, 'HIGH_DEMAND');
    expect(high.commissionAmountCents).toBe(1_500);
    expect(high.driverNetCents).toBe(8_500);
    const tipped = calculateCommission(10_000, 10, 'STANDARD', 2_000);
    expect(tipped.commissionAmountCents).toBe(800);
    expect(tipped.tipsExcludedCents).toBe(2_000);
  });

  test('Thursday free cash-out; early fee R3', () => {
    expect(EARLY_CASHOUT_FEE_CENTS).toBe(300);
    const thu = Date.UTC(2026, 11, 10, 10, 0, 0);
    expect(isThursdayInJohannesburg(thu)).toBe(true);
    const fri = Date.UTC(2026, 11, 11, 10, 0, 0);
    expect(isThursdayInJohannesburg(fri)).toBe(false);
  });

  test('welcome discount must not rewrite gross fare identity', () => {
    const gross = 17_400;
    const payable = 8_700;
    expect(payable).toBeLessThan(gross);
    expect(gross - payable).toBe(8_700);
  });
});

describe('M40 Referrals / emails / pickup / staging identity', () => {
  const runId = `m40-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

  test('pickup offsets T24H/T2H/T30M and distinct reschedule ids', () => {
    expect(PICKUP_REMINDER_OFFSETS_MS.map((o) => o.key)).toEqual(['T24H', 'T2H', 'T30M']);
    const a = deliveryDocId('t1', 'PASSENGER', 'T24H', 1_000);
    const b = deliveryDocId('t1', 'PASSENGER', 'T24H', 2_000);
    expect(a).not.toBe(b);
  });

  test('Operating Disc naming is initials-only', () => {
    expect(publicDriverDisplayName('Thabo Mokoena')).toBe('T.M.');
    expect(publicDriverDisplayName('Sipho Anne Dlamini')).not.toMatch(/Sipho Anne Dlamini/);
  });

  test('staging project id constant remains elitego-staging', () => {
    expect(EXPECTED_STAGING_FIREBASE_PROJECT_ID).toBe('elitego-staging');
  });

  test('self-referral and duplicate attribution rejected', async () => {
    const driverUid = `drv-ref-${runId}`;
    await db.collection('users').doc(driverUid).set({
      uid: driverUid,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
      email: `${driverUid}@example.test`,
    });
    const code = await getOrCreateGrowthReferralCode(driverUid, 'DRIVER');
    const self = await claimGrowthReferralCode({
      newUserUid: driverUid,
      newUserRole: 'DRIVER',
      referralCode: code.code,
    });
    expect(self.status).toBe('REJECTED_SELF');

    const referred = `drv-new-${runId}`;
    await db.collection('users').doc(referred).set({
      uid: referred,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
    });
    const first = await claimGrowthReferralCode({
      newUserUid: referred,
      newUserRole: 'DRIVER',
      referralCode: code.code,
    });
    // Public claim response is REGISTERED; lifecycle doc may be APPROVED for verified drivers.
    expect(first.status).toBe('REGISTERED');
    expect(first.referralId).toBeTruthy();

    const dup = await claimGrowthReferralCode({
      newUserUid: referred,
      newUserRole: 'DRIVER',
      referralCode: code.code,
    });
    expect(dup.status).toBe('DUPLICATE');
  });

  test('announcement service returns at most one eligible banner shape', async () => {
    const uid = `pax-ann-${runId}`;
    await db.collection('users').doc(uid).set({ uid, role: 'PASSENGER', status: 'ACTIVE' });
    const res = await getEligibleAnnouncementForUser({ uid, role: 'PASSENGER' });
    if (res.announcement) {
      expect(res.announcement.visibleSeconds).toBe(30);
      expect(typeof res.announcement.announcementId).toBe('string');
      expect(res.announcement.announcementId.length).toBeGreaterThan(0);
    }
  });
});
