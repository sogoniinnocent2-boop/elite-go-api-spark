import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  adminReverseGrowthTransaction,
  claimGrowthReferralCode,
  evaluatePassengerPromoForQuote,
  exportGrowthTransactionsCsv,
  finalizePassengerPromoAndLoyaltyOnComplete,
  getDriverGrowthDashboard,
  getGrowthLiabilitiesReport,
  getOrCreateGrowthReferralCode,
  getPassengerGrowthDashboard,
  processDriverTripGrowthOnComplete,
  releasePassengerPromoOnCancel,
  reservePassengerPromoForTrip,
  reverseGrowthRewardsForRefund,
} from '../src/services/growth/growthProgramService';
import { createGrowthCampaign, updateGrowthCampaign } from '../src/services/growth/growthConfigService';
import {
  adminReviewAssistanceApplication,
  getDriverCareDashboard,
  setDriverCareMonthlyGoal,
  submitEmergencyAssistanceApplication,
} from '../src/services/growth/driverCareService';
import { addDriverExpense } from '../src/services/driverExperienceService';
import { drainPendingNotifications } from '../src/services/notificationService';

jest.setTimeout(60_000);

describe('Growth, Rewards, Referrals, Loyalty & Month-End Driver Care (Parts 1–9)', () => {
  const runId = `gw-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const adminUid = `admin-${runId}`;
  const createdCampaignIds: string[] = [];

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({
      uid: adminUid,
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      isActive: true,
    });
  });

  afterAll(async () => {
    await drainPendingNotifications();
    await Promise.all(
      createdCampaignIds.map((id) => db.collection('growthCampaigns').doc(id).delete().catch(() => {}))
    );
    await db.collection('admin_users').doc(adminUid).delete().catch(() => {});
  });

  async function seedDriver(uid: string, extra: Record<string, any> = {}) {
    await db.collection('users').doc(uid).set({
      uid,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
      fullName: `Driver ${uid}`,
      ...extra,
    });
  }

  async function seedPassenger(uid: string, extra: Record<string, any> = {}) {
    await db.collection('users').doc(uid).set({
      uid,
      role: 'PASSENGER',
      status: 'ACTIVE',
      fullName: `Passenger ${uid}`,
      ...extra,
    });
  }

  test('1-4 & 9-10: New driver 49 locked, 50 unlocks, 5% card reward vs cash excluded, cancel & duplicate trip idempotency', async () => {
    const drv = `drv-50-${runId}`;
    await seedDriver(drv);

    // 49 eligible trips -> locked
    for (let i = 1; i <= 49; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `t50-${runId}-${i}`,
        driverUid: drv,
        finalFareCents: 10_000,
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
      });
    }
    let dash = await getDriverGrowthDashboard(drv);
    expect(dash.newDriverAchievement.completedTrips).toBe(49);
    expect(dash.newDriverAchievement.tripsRemaining).toBe(1);
    expect(dash.newDriverAchievement.unlocked).toBe(false);
    expect(dash.newDriverAchievement.totalRewardEarnedCents).toBe(0);

    // Excluded / cancelled-like test trip IDs must NOT count
    const skippedRes = await processDriverTripGrowthOnComplete({
      tripId: `test-cancelled-${runId}`,
      driverUid: drv,
      finalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(skippedRes.skipped).toBe(true);
    dash = await getDriverGrowthDashboard(drv);
    expect(dash.newDriverAchievement.completedTrips).toBe(49);

    // Trip 50 -> unlocks 5% card reward!
    const unlockRes = await processDriverTripGrowthOnComplete({
      tripId: `t50-${runId}-50`,
      driverUid: drv,
      finalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(unlockRes.newDriverUnlockedNow).toBe(true);
    expect(unlockRes.eligibleTripsAfter).toBe(50);

    // Trip 51 CARD (R200 = 20000 cents) -> earns 5% = R10 (1000 cents)
    const cardRes = await processDriverTripGrowthOnComplete({
      tripId: `t50-${runId}-51-card`,
      driverUid: drv,
      finalFareCents: 20_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(cardRes.newDriverRewardCents).toBe(1_000);

    // Duplicate retry on Trip 51 MUST NOT credit duplicate rewards
    const dupRes = await processDriverTripGrowthOnComplete({
      tripId: `t50-${runId}-51-card`,
      driverUid: drv,
      finalFareCents: 20_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(dupRes.skipped).toBe(true);

    // Trip 52 CASH (R200 = 20000 cents) -> excluded from 5% card reward (0 cents)
    const cashRes = await processDriverTripGrowthOnComplete({
      tripId: `t50-${runId}-52-cash`,
      driverUid: drv,
      finalFareCents: 20_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(cashRes.newDriverRewardCents).toBe(0);

    dash = await getDriverGrowthDashboard(drv);
    expect(dash.newDriverAchievement.unlocked).toBe(true);
    expect(dash.newDriverAchievement.totalRewardEarnedCents).toBe(1_000);
    expect(dash.loyaltyClub.tier).toBe('BRONZE');
  });

  test('5 & 12: Driver referral 2% card reward unlocks after referred driver hits 50 trips; fraud blocked', async () => {
    const referrer = `drv-ref-r-${runId}`;
    const referred = `drv-ref-d-${runId}`;
    const fraudClone = `drv-ref-f-${runId}`;
    await seedDriver(referrer, { phoneE164: `+2782${runId.slice(-7)}1`, deviceFingerprint: `dev-a-${runId}` });
    await seedDriver(referred, { phoneE164: `+2782${runId.slice(-7)}2`, deviceFingerprint: `dev-b-${runId}` });
    await seedDriver(fraudClone, { phoneE164: `+2782${runId.slice(-7)}1`, deviceFingerprint: `dev-a-${runId}` });

    const refCode = await getOrCreateGrowthReferralCode(referrer, 'DRIVER');

    // Self-referral blocked
    const selfRes = await claimGrowthReferralCode({
      newUserUid: referrer,
      newUserRole: 'DRIVER',
      referralCode: refCode.code,
    });
    expect(selfRes.status).toBe('REJECTED_SELF');

    // Duplicate phone/device clone blocked by anti-fraud
    const fraudRes = await claimGrowthReferralCode({
      newUserUid: fraudClone,
      newUserRole: 'DRIVER',
      referralCode: refCode.code,
    });
    expect(fraudRes.status).toBe('BLOCKED_FRAUD');

    // Genuine referred driver registers
    const okRef = await claimGrowthReferralCode({
      newUserUid: referred,
      newUserRole: 'DRIVER',
      referralCode: refCode.code,
    });
    expect(okRef.status).toBe('REGISTERED');

    // Complete 50 trips on referred driver
    for (let i = 1; i <= 50; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `ref50-${runId}-${i}`,
        driverUid: referred,
        finalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
    }

    // Referrer now unlocked 2% card reward
    const refDash = await getDriverGrowthDashboard(referrer);
    expect(refDash.referralProgramme.unlocked).toBe(true);
    expect(refDash.referralProgramme.referrals[0].status).toBe('REWARD_UNLOCKED');

    // Referrer completes CARD trip (R100) -> 2% = R2 (200 cents); CASH trip -> 0
    const refCard = await processDriverTripGrowthOnComplete({
      tripId: `ref-earn-card-${runId}`,
      driverUid: referrer,
      finalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(refCard.referralRewardCents).toBe(200);

    const refCash = await processDriverTripGrowthOnComplete({
      tripId: `ref-earn-cash-${runId}`,
      driverUid: referrer,
      finalFareCents: 10_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(refCash.referralRewardCents).toBe(0);
  });

  test('6, 7, 8 & 9: Passenger welcome (50% x 5 card, 50% x 2 cash with driver subsidy), referral 30% x 3, cancel release & multi-account check', async () => {
    const pax = `pax-w-${runId}`;
    const drv = `drv-w-${runId}`;
    const friend = `pax-f-${runId}`;
    const clonePax = `pax-clone-${runId}`;

    await seedDriver(drv);
    await seedPassenger(pax, { phoneE164: `+2783${runId.slice(-7)}1`, deviceFingerprint: `dev-pax-${runId}-1` });
    await seedPassenger(friend, { phoneE164: `+2783${runId.slice(-7)}2`, deviceFingerprint: `dev-pax-${runId}-2` });
    await seedPassenger(clonePax, { phoneE164: `+2783${runId.slice(-7)}1`, deviceFingerprint: `dev-pax-${runId}-1` });

    // Multi-account welcome abuse check: first initialize pax, then clone sharing same phone/device is blocked
    await evaluatePassengerPromoForQuote({ passengerUid: pax, fareCents: 10_000 });
    const cloneEval = await evaluatePassengerPromoForQuote({ passengerUid: clonePax, fareCents: 10_000 });
    expect(cloneEval.welcomeCardRemaining).toBe(0);

    // 1. Cancel test: reserve welcome card slot, then cancel -> slot must release back to 5!
    const cancelTripId = `pax-cancel-${runId}`;
    const resCancel = await reservePassengerPromoForTrip({
      tripId: cancelTripId,
      passengerUid: pax,
      originalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(resCancel.discountCents).toBe(5_000);
    await releasePassengerPromoOnCancel(cancelTripId);
    let paxDash = await getPassengerGrowthDashboard(pax);
    expect(paxDash.welcomePromotion.cardTripsRemaining).toBe(5);

    // 2. Complete 5 CARD trips -> 50% off each
    for (let i = 1; i <= 5; i++) {
      const tid = `pax-c-${runId}-${i}`;
      const ev = await reservePassengerPromoForTrip({
        tripId: tid,
        passengerUid: pax,
        originalFareCents: 10_000,
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
      });
      expect(ev.discountCents).toBe(5_000);
      await finalizePassengerPromoAndLoyaltyOnComplete({
        tripId: tid,
        passengerUid: pax,
        driverUid: drv,
        finalFareCents: 10_000,
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
      });
    }
    // 6th CARD trip -> 0% welcome discount!
    const sixthCard = await reservePassengerPromoForTrip({
      tripId: `pax-c-${runId}-6`,
      passengerUid: pax,
      originalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
    });
    expect(sixthCard.discountCents).toBe(0);

    // 3. Complete 2 CASH trips -> 50% off each + driver subsidy credited so driver doesn't lose R50!
    for (let i = 1; i <= 2; i++) {
      const tid = `pax-cash-${runId}-${i}`;
      const ev = await reservePassengerPromoForTrip({
        tripId: tid,
        passengerUid: pax,
        originalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
      expect(ev.promoKind).toBe('PASSENGER_WELCOME_CASH');
      expect(ev.discountCents).toBe(5_000);
      await finalizePassengerPromoAndLoyaltyOnComplete({
        tripId: tid,
        passengerUid: pax,
        driverUid: drv,
        finalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
    }
    // Verify driver cash subsidy recorded
    const drvDash = await getDriverGrowthDashboard(drv);
    expect(drvDash.rewardsWallet.totalCashPromoSubsidiesCents).toBe(10_000);

    // 4. Passenger referral: 30% off 3 trips
    const paxCode = await getOrCreateGrowthReferralCode(pax, 'PASSENGER');
    const friendClaim = await claimGrowthReferralCode({
      newUserUid: friend,
      newUserRole: 'PASSENGER',
      referralCode: paxCode.code,
    });
    expect(friendClaim.status).toBe('REGISTERED');

    // Use referral when friend's welcome is exhausted or verify 30% rule directly:
    // Note: welcome is 50% (>30%), so test referral discount once welcome slots are used or check best promo!
    // Exhaust friend's 2 cash welcome slots first, then 3rd cash trip gets 30% referral!
    for (let i = 1; i <= 2; i++) {
      const tid = `fr-w-cash-${runId}-${i}`;
      await reservePassengerPromoForTrip({
        tripId: tid,
        passengerUid: friend,
        originalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
      await finalizePassengerPromoAndLoyaltyOnComplete({
        tripId: tid,
        passengerUid: friend,
        driverUid: drv,
        finalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
    }
    const refTrip = await reservePassengerPromoForTrip({
      tripId: `fr-ref-cash-${runId}-1`,
      passengerUid: friend,
      originalFareCents: 10_000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(refTrip.promoKind).toBe('PASSENGER_REFERRAL');
    expect(refTrip.discountPercent).toBe(30);
    expect(refTrip.discountCents).toBe(3_000);
  });

  test('11, 13-16, 17-20: Week 3/4 campaigns, budget cap, instant pause, refund reversal, Driver Care assistance, safe non-distracting alerts & HTTP APIs', async () => {
    const drv = `drv-care-${runId}`;
    await seedDriver(drv, {
      lastKnownLocation: { latitude: -26.1, longitude: 28.05, speedMps: 18.0, updatedAt: Date.now() },
    });

    // Seed 12 completed trips so driver is eligible for Driver Care assistance (>= 10 trips)
    for (let i = 1; i <= 12; i++) {
      await processDriverTripGrowthOnComplete({
        tripId: `care-seed-${runId}-${i}`,
        driverUid: drv,
        finalFareCents: 10_000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      });
    }

    const nowMs = Date.now();
    // Week 3 Fuel Assistance campaign with tight budget cap = R15 (1500 cents), R10 (1000 cents) after 1 trip
    const week3Camp = await createGrowthCampaign(adminUid, {
      title: `Week 3 Fuel Boost ${runId}`,
      description: 'Fuel wallet assistance for Week 3',
      audience: 'DRIVER',
      kind: 'FUEL_ASSISTANCE',
      startsAt: nowMs - 60_000,
      endsAt: nowMs + 86_400_000,
      targetTripCount: 1,
      fixedRewardCents: 1_000,
      budgetCents: 1_500,
      fundingSource: 'ELITE_GO_WEEK3_FUEL_BUDGET',
    });
    createdCampaignIds.push(week3Camp.campaignId);

    // Week 4 Month-End Bonus configured outside today (next week) -> must NOT trigger today!
    const week4Future = await createGrowthCampaign(adminUid, {
      title: `Week 4 Future Bonus ${runId}`,
      description: 'Starts later',
      audience: 'DRIVER',
      kind: 'MONTH_END_WEEK_4',
      startsAt: nowMs + 7 * 86_400_000,
      endsAt: nowMs + 14 * 86_400_000,
      targetTripCount: 1,
      fixedRewardCents: 5_000,
      budgetCents: 50_000,
    });
    createdCampaignIds.push(week4Future.campaignId);

    // Trip 13 completes -> Week 3 fuel grants 1000 cents (500 left in budget); Week 4 future ignored
    const c1 = await processDriverTripGrowthOnComplete({
      tripId: `care-camp-1-${runId}`,
      driverUid: drv,
      finalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      nowMs,
    });
    expect(c1.campaignRewardsCents).toBe(1_000);

    // Refund on Trip 13 reverses the campaign reward and restores campaign budget!
    const rev = await reverseGrowthRewardsForRefund({
      tripId: `care-camp-1-${runId}`,
      refundId: `rf-${runId}`,
      reason: 'Customer refund',
    });
    expect(rev.reversedCount).toBeGreaterThanOrEqual(1);
    expect(rev.reversedTotalCents).toBe(1_000);

    // Admin pauses Week 3 campaign immediately via HTTP
    const pauseRes = await request(app)
      .patch(`/api/v1/growth/admin/campaigns/${week3Camp.campaignId}`)
      .set('Authorization', `Bearer mock-token-${adminUid}`)
      .send({ status: 'PAUSED' });
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.campaign.status).toBe('PAUSED');

    // Trip 14 after PAUSE -> 0 campaign reward!
    const c2 = await processDriverTripGrowthOnComplete({
      tripId: `care-camp-2-${runId}`,
      driverUid: drv,
      finalFareCents: 10_000,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      nowMs: nowMs + 5_000,
    });
    expect(c2.campaignRewardsCents).toBe(0);

    // Budget cap enforcement on another Week 4 cashback campaign (50% cashback, budget R8 = 800 cents)
    const capCamp = await createGrowthCampaign(adminUid, {
      title: `Week 4 Cashback Cap ${runId}`,
      description: 'Capped cashback',
      audience: 'DRIVER',
      kind: 'MONTH_END_CASHBACK',
      startsAt: nowMs - 60_000,
      endsAt: nowMs + 86_400_000,
      rewardPercent: 50,
      budgetCents: 800,
    });
    createdCampaignIds.push(capCamp.campaignId);
    const c3 = await processDriverTripGrowthOnComplete({
      tripId: `care-camp-3-${runId}`,
      driverUid: drv,
      finalFareCents: 10_000, // 50% would be 5000, clamped strictly to 800 budget!
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      nowMs: nowMs + 10_000,
    });
    expect(c3.campaignRewardsCents).toBe(800);
    await updateGrowthCampaign(adminUid, capCamp.campaignId, { status: 'PAUSED' });

    // Driver Care: log fuel expense, set monthly goal, check disclaimer + emergency assistance review
    await addDriverExpense(drv, { category: 'FUEL', amountCents: 35_000, incurredAt: nowMs });
    await setDriverCareMonthlyGoal(drv, 800_000, 'December Net Goal');

    const careHttp = await request(app)
      .get('/api/v1/growth/driver/care')
      .set('Authorization', `Bearer mock-token-${drv}`);
    expect(careHttp.status).toBe(200);
    expect(careHttp.body.monthEarnings.fuelExpensesCents).toBeGreaterThanOrEqual(35_000);
    expect(careHttp.body.monthEarnings.isEstimate).toBe(true);
    expect(careHttp.body.earningsPlanner.monthlyNetGoalCents).toBe(800_000);
    expect(careHttp.body.monthEndDispatchPriority.supported).toBe(false);

    // Submit voluntary emergency assistance (must stay SUBMITTED — no auto-loans)
    const appRes = await submitEmergencyAssistanceApplication(drv, {
      kind: 'FUEL_ASSISTANCE',
      requestedAmountCents: 50_000,
      reason: 'Month-end fuel bridge support for active driver.',
    });
    expect(appRes.status).toBe('SUBMITTED');
    const reviewed = await adminReviewAssistanceApplication({
      adminUid,
      applicationId: appRes.applicationId,
      decision: 'APPROVED',
      approvedAmountCents: 40_000,
      notes: 'Approved under December Fuel Bridge',
    });
    expect(reviewed.status).toBe('APPROVED');
    expect(reviewed.approvedAmountCents).toBe(40_000);

    // Admin reports & CSV export & transaction reversal
    const liab = await getGrowthLiabilitiesReport();
    expect(liab.currency).toBe('ZAR');
    const csv = await exportGrowthTransactionsCsv(50);
    expect(csv).toContain('transactionId,transactionRef,uid,role,type,amountCents');

    const txSnap = await db.collection('growthTransactions').where('uid', '==', drv).where('paymentStatus', '==', 'CREDITED_WALLET').limit(1).get();
    if (!txSnap.empty) {
      const revAdmin = await adminReverseGrowthTransaction(adminUid, txSnap.docs[0].id, 'Audit adjustment test');
      expect(revAdmin.reversed).toBe(true);
    }

    // Active-driving broadcast notification safety: driver moving at 18 m/s must be DEFERRED, not sent immediately!
    const broadcastRes = await request(app)
      .post('/api/v1/growth/admin/driver-care/notify')
      .set('Authorization', `Bearer mock-token-${adminUid}`)
      .send({ campaignTitle: `Care ${runId}`, driverUids: [drv] });
    expect(broadcastRes.status).toBe(200);
    expect(broadcastRes.body.deferred).toBeGreaterThanOrEqual(1);

    // POPIA marketing unsubscribe endpoint
    const unsub = await request(app)
      .post('/api/v1/growth/marketing/unsubscribe')
      .set('Authorization', `Bearer mock-token-${drv}`)
      .send({});
    expect(unsub.status).toBe(200);
    expect(unsub.body.preferences.marketingPushEnabled).toBe(false);
    expect(unsub.body.preferences.marketingEmailEnabled).toBe(false);
  });
});
