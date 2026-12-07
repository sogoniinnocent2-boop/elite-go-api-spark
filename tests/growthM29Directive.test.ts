/**
 * M29 — Align campaigns with directive (server-authoritative).
 * Coverage: eligibility, duplicate prevention, cash campaign protection,
 * R250 flat referral, bonus not double-counted.
 */

import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  claimGrowthReferralCode,
  evaluatePassengerPromoForQuote,
  getOrCreateGrowthReferralCode,
  processDriverTripGrowthOnComplete,
  reservePassengerPromoForTrip,
} from '../src/services/growth/growthProgramService';
import {
  getGrowthConfig,
  listGrowthCampaignTemplates,
  updateGrowthConfig,
} from '../src/services/growth/growthConfigService';
import { getEligibleAnnouncementForUser } from '../src/services/growth/growthAnnouncementService';
import {
  DEFAULT_GROWTH_CONFIG,
  GROWTH_CAMPAIGN_TEMPLATES,
  computeBoundedPercentCents,
  isPassengerCashWelcomeActive,
  resolveBonusBaseCents,
  evaluatePassengerBestDiscount,
} from '../src/services/growth/growthPolicy';

jest.setTimeout(60_000);

describe('M29 growth directive alignment', () => {
  const runId = `m29-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const adminUid = `admin-${runId}`;

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({
      uid: adminUid,
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      isActive: true,
    });
    // Reset to defaults for isolated assertions
    await db.collection('growthConfig').doc('programs').delete().catch(() => {});
  });

  afterAll(async () => {
    await db.collection('admin_users').doc(adminUid).delete().catch(() => {});
    await db.collection('growthConfig').doc('programs').delete().catch(() => {});
  });

  async function seedDriver(uid: string, extra: Record<string, unknown> = {}) {
    await db.collection('users').doc(uid).set({
      uid,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
      fullName: `Driver ${uid}`,
      ...extra,
    });
  }

  async function seedPassenger(uid: string, extra: Record<string, unknown> = {}) {
    await db.collection('users').doc(uid).set({
      uid,
      role: 'PASSENGER',
      status: 'ACTIVE',
      fullName: `Passenger ${uid}`,
      ...extra,
    });
  }

  test('defaults: Card Champion 4% DRIVER_NET, Elite Pay 5%, cash welcome off, 10 templates', async () => {
    const cfg = await getGrowthConfig();
    expect(cfg.newDriverCardRewardPercent).toBe(4);
    expect(cfg.newDriverBonusBase).toBe('DRIVER_NET');
    expect(cfg.newDriverCountCardTripsOnly).toBe(true);
    expect(cfg.elitePayChampionRewardPercent).toBe(5);
    expect(cfg.driverReferralFlatRewardCents).toBe(25_000);
    expect(cfg.passengerWelcomeCardPercent).toBe(30);
    expect(cfg.passengerWelcomeCardLimit).toBe(2);
    expect(cfg.passengerWelcomeElitePayPercent).toBe(50);
    expect(cfg.passengerWelcomeElitePayLimit).toBe(3);
    expect(cfg.passengerWelcomeCashEnabled).toBe(false);
    expect(cfg.cashWelcomePolicyConflictResolved).toBe(false);
    expect(isPassengerCashWelcomeActive(cfg)).toBe(false);
    expect(GROWTH_CAMPAIGN_TEMPLATES).toHaveLength(10);
    expect(listGrowthCampaignTemplates()).toHaveLength(10);
    expect(cfg.midMonthMomentum.bronzeTrips).toBe(20);
    expect(cfg.midMonthMomentum.silverTrips).toBe(35);
    expect(cfg.midMonthMomentum.goldTrips).toBe(50);
  });

  test('cash welcome cannot be activated until cashWelcomePolicyConflictResolved=true', async () => {
    await expect(
      updateGrowthConfig(adminUid, { passengerWelcomeCashEnabled: true })
    ).rejects.toMatchObject({ code: 'CASH_WELCOME_POLICY_BLOCKED' });

    const unlocked = await updateGrowthConfig(adminUid, {
      cashWelcomePolicyConflictResolved: true,
      passengerWelcomeCashEnabled: true,
    });
    expect(unlocked.passengerWelcomeCashEnabled).toBe(true);
    expect(isPassengerCashWelcomeActive(unlocked)).toBe(true);

    // Restore directive defaults
    await updateGrowthConfig(adminUid, {
      passengerWelcomeCashEnabled: false,
      cashWelcomePolicyConflictResolved: false,
    });
  });

  test('passenger welcome: Elite Pay 50%x3 and Card 30%x2; cash disabled by default', async () => {
    const pax = `pax-wel-${runId}`;
    await seedPassenger(pax, {
      phoneE164: `+2784${runId.slice(-7)}1`,
      deviceFingerprint: `dev-m29-pax-${runId}`,
    });

    const elite = await evaluatePassengerPromoForQuote({
      passengerUid: pax,
      fareCents: 10_000,
      paymentChannel: 'ELITE_PAY',
    });
    expect(elite.bestPromo.promoKind).toBe('PASSENGER_WELCOME_ELITE_PAY');
    expect(elite.bestPromo.discountPercent).toBe(50);
    expect(elite.bestPromo.discountCents).toBe(5_000);

    const card = await evaluatePassengerPromoForQuote({
      passengerUid: pax,
      fareCents: 10_000,
      paymentChannel: 'CARD',
    });
    expect(card.bestPromo.promoKind).toBe('PASSENGER_WELCOME_CARD');
    expect(card.bestPromo.discountPercent).toBe(30);
    expect(card.bestPromo.discountCents).toBe(3_000);

    const cash = await evaluatePassengerPromoForQuote({
      passengerUid: pax,
      fareCents: 10_000,
      paymentChannel: 'CASH',
    });
    expect(cash.bestPromo.promoKind).not.toBe('PASSENGER_WELCOME_CASH');
    expect(cash.bestPromo.discountCents).toBe(0);
  });

  test('Card Payment Champion: 50 card trips unlock +4% DRIVER_NET; duplicate trip not double-counted', async () => {
    const drv = `drv-card-${runId}`;
    await seedDriver(drv);

    for (let i = 1; i <= 50; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `card50-${runId}-${i}`,
        driverUid: drv,
        finalFareCents: 10_000,
        driverNetCents: 9_000,
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
      });
    }

    // Cash trip after unlock does not earn card champion bonus
    const cash = await processDriverTripGrowthOnComplete({
      tripId: `card50-${runId}-cash`,
      driverUid: drv,
      finalFareCents: 10_000,
      driverNetCents: 9_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(cash.newDriverRewardCents).toBe(0);

    const earn = await processDriverTripGrowthOnComplete({
      tripId: `card50-${runId}-earn`,
      driverUid: drv,
      finalFareCents: 10_000,
      driverNetCents: 9_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    // 4% of DRIVER_NET 9000 = 360
    expect(earn.newDriverRewardCents).toBe(360);

    const dup = await processDriverTripGrowthOnComplete({
      tripId: `card50-${runId}-earn`,
      driverUid: drv,
      finalFareCents: 10_000,
      driverNetCents: 9_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(dup.skipped).toBe(true);

    const expected = computeBoundedPercentCents({ baseCents: 9_000, percent: 4 });
    expect(expected).toBe(360);
    expect(resolveBonusBaseCents({ grossFareCents: 10_000, driverNetCents: 9_000, bonusBase: 'DRIVER_NET' })).toBe(9_000);
  });

  test('Elite Pay Champion: 50 Elite Pay trips unlock +5%; bonuses are separate ledger types', async () => {
    const drv = `drv-ep-${runId}`;
    await seedDriver(drv);

    for (let i = 1; i <= 50; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `ep50-${runId}-${i}`,
        driverUid: drv,
        finalFareCents: 10_000,
        driverNetCents: 9_000,
        paymentMethod: 'TOKENS',
        paymentProvider: null,
      });
    }

    const earn = await processDriverTripGrowthOnComplete({
      tripId: `ep50-${runId}-earn`,
      driverUid: drv,
      finalFareCents: 10_000,
      driverNetCents: 9_000,
      paymentMethod: 'TOKENS',
      paymentProvider: null,
    });
    expect(earn.elitePayChampionRewardCents).toBe(450); // 5% of 9000

    const txs = await db.collection('growthTransactions').where('uid', '==', drv).get();
    const types = txs.docs.map((d) => d.data().type);
    expect(types).toContain('ELITE_PAY_CHAMPION');
    // Card champion must not fire on Elite Pay trips
    expect(types.filter((t) => t === 'CARD_PAYMENT_CHAMPION').length).toBe(0);
  });

  test('Refer a Driver: R250 flat after 50 verified trips; idempotent; fraud blocked', async () => {
    const referrer = `drv-rflat-r-${runId}`;
    const referred = `drv-rflat-d-${runId}`;
    const clone = `drv-rflat-f-${runId}`;
    await seedDriver(referrer, { phoneE164: `+2785${runId.slice(-7)}1`, deviceFingerprint: `dev-rf-a-${runId}` });
    await seedDriver(referred, { phoneE164: `+2785${runId.slice(-7)}2`, deviceFingerprint: `dev-rf-b-${runId}` });
    await seedDriver(clone, { phoneE164: `+2785${runId.slice(-7)}1`, deviceFingerprint: `dev-rf-a-${runId}` });

    const code = await getOrCreateGrowthReferralCode(referrer, 'DRIVER');
    const fraud = await claimGrowthReferralCode({
      newUserUid: clone,
      newUserRole: 'DRIVER',
      referralCode: code.code,
    });
    expect(fraud.status).toBe('BLOCKED_FRAUD');

    const ok = await claimGrowthReferralCode({
      newUserUid: referred,
      newUserRole: 'DRIVER',
      referralCode: code.code,
    });
    expect(ok.status).toBe('REGISTERED');

    for (let i = 1; i <= 50; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `rflat-${runId}-${i}`,
        driverUid: referred,
        finalFareCents: 8_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
    }

    const flatTxs = await db
      .collection('growthTransactions')
      .where('uid', '==', referrer)
      .where('type', '==', 'DRIVER_REFERRAL_FLAT')
      .get();
    expect(flatTxs.size).toBe(1);
    expect(flatTxs.docs[0].data().amountCents).toBe(25_000);

    // Completing more referred trips must not re-pay the flat reward
    await processDriverTripGrowthOnComplete({
      tripId: `rflat-${runId}-51`,
      driverUid: referred,
      finalFareCents: 8_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    const flatTxs2 = await db
      .collection('growthTransactions')
      .where('uid', '==', referrer)
      .where('type', '==', 'DRIVER_REFERRAL_FLAT')
      .get();
    expect(flatTxs2.size).toBe(1);
  });

  test('M28 announcement eligibility returns at most one banner for role', async () => {
    const drv = `drv-ann-${runId}`;
    const pax = `pax-ann-${runId}`;
    await seedDriver(drv);
    await seedPassenger(pax, {
      phoneE164: `+2786${runId.slice(-7)}9`,
      deviceFingerprint: `dev-ann-${runId}`,
    });

    const d = await getEligibleAnnouncementForUser({ uid: drv, role: 'DRIVER' });
    expect(d.announcement).not.toBeNull();
    expect(d.announcement!.audience).toBe('DRIVER');
    expect(d.announcement!.clientCooldownMinutes).toBe(60);
    expect(d.announcement!.visibleSeconds).toBe(30);

    const p = await getEligibleAnnouncementForUser({ uid: pax, role: 'PASSENGER' });
    expect(p.announcement).not.toBeNull();
    expect(p.announcement!.audience).toBe('PASSENGER');
    expect(p.announcement!.body.toLowerCase()).not.toContain('cash');
  });

  test('pure policy: cash welcome gated; bonus bases explicit', () => {
    const cashOff = evaluatePassengerBestDiscount({
      originalFareCents: 10_000,
      paymentChannel: 'CASH',
      welcomeCardRemaining: 0,
      welcomeCashRemaining: 3,
      referralRemaining: 0,
      config: DEFAULT_GROWTH_CONFIG,
    });
    expect(cashOff.eligible).toBe(false);

    const cashOn = evaluatePassengerBestDiscount({
      originalFareCents: 10_000,
      paymentChannel: 'CASH',
      welcomeCardRemaining: 0,
      welcomeCashRemaining: 3,
      referralRemaining: 0,
      config: {
        ...DEFAULT_GROWTH_CONFIG,
        passengerWelcomeCashEnabled: true,
        cashWelcomePolicyConflictResolved: true,
      },
    });
    expect(cashOn.promoKind).toBe('PASSENGER_WELCOME_CASH');
    expect(cashOn.discountPercent).toBe(20);

    expect(resolveBonusBaseCents({ grossFareCents: 10_000, bonusBase: 'GROSS_FARE' })).toBe(10_000);
    expect(resolveBonusBaseCents({ grossFareCents: 10_000, bonusBase: 'DRIVER_NET' })).toBe(9_000);
  });

  test('reserve cash welcome blocked while policy unresolved', async () => {
    const pax = `pax-cashblock-${runId}`;
    await seedPassenger(pax, {
      phoneE164: `+2787${runId.slice(-7)}3`,
      deviceFingerprint: `dev-cashblock-${runId}`,
    });
    const ev = await reservePassengerPromoForTrip({
      tripId: `cashblock-${runId}`,
      passengerUid: pax,
      originalFareCents: 10_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(ev.promoKind).not.toBe('PASSENGER_WELCOME_CASH');
    expect(ev.discountCents).toBe(0);
  });
});
