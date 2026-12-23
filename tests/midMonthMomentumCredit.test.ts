import crypto from 'crypto';
import { db } from '../src/config/firebase';
import { processDriverTripGrowthOnComplete } from '../src/services/growth/growthProgramService';

jest.setTimeout(90_000);

describe('Mid-Month Momentum ledger credit', () => {
  const runId = `mm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const driverUid = `drv-mm-${runId}`;

  beforeAll(async () => {
    await db.collection('users').doc(driverUid).set({
      uid: driverUid,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
    });
    await db.collection('growthDriverWallets').doc(driverUid).delete().catch(() => {});
  });

  afterAll(async () => {
    await db.collection('users').doc(driverUid).delete().catch(() => {});
    await db.collection('growthDriverWallets').doc(driverUid).delete().catch(() => {});
  });

  test('cash and PayShap trips do not advance mid-month counters', async () => {
    await processDriverTripGrowthOnComplete({
      tripId: `trip-cash-${runId}`,
      driverUid,
      finalFareCents: 10_000,
      driverNetCents: 8_500,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    const w = (await db.collection('growthDriverWallets').doc(driverUid).get()).data()!;
    expect(w.midMonthEligibleTrips || 0).toBe(0);
  });

  test('credits Bronze once at 20 CARD trips with idempotent ledger key', async () => {
    // Seed 19 card trips already counted in the current window.
    const nowMs = Date.now();
    const windowKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Johannesburg',
      year: 'numeric',
      month: '2-digit',
    })
      .formatToParts(new Date(nowMs))
      .reduce((acc, p) => {
        if (p.type === 'year') acc.y = p.value;
        if (p.type === 'month') acc.m = p.value;
        return acc;
      }, { y: '0000', m: '00' } as { y: string; m: string });
    const key = `${windowKey.y}-${windowKey.m}`;

    await db.collection('growthDriverWallets').doc(driverUid).set(
      {
        midMonthWindowKey: key,
        midMonthEligibleTrips: 19,
        midMonthHighestLevel: 'NONE',
        midMonthTotalRewardsCents: 0,
        eligibleCompletedTrips: 19,
        eligibleCardCompletedTrips: 19,
        elitePayCompletedTrips: 0,
        rewardWalletBalanceCents: 0,
        totalCampaignRewardsCents: 0,
        fraudFlagged: false,
        updatedAt: nowMs,
      },
      { merge: true }
    );

    const tripId = `trip-bronze-${runId}`;
    const result = await processDriverTripGrowthOnComplete({
      tripId,
      driverUid,
      finalFareCents: 12_000,
      driverNetCents: 10_200,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      nowMs,
    });
    expect(result.skipped).not.toBe(true);

    const w = (await db.collection('growthDriverWallets').doc(driverUid).get()).data()!;
    expect(w.midMonthEligibleTrips).toBe(20);
    expect(w.midMonthHighestLevel).toBe('BRONZE');
    expect(w.midMonthTotalRewardsCents).toBe(5_000);
    expect(w.rewardWalletBalanceCents).toBeGreaterThanOrEqual(5_000);

    const idem = crypto
      .createHash('sha256')
      .update(`mid-month:${driverUid}:${key}:BRONZE`)
      .digest('hex')
      .slice(0, 24);
    const txSnap = await db.collection('growthTransactions').doc(idem).get();
    expect(txSnap.exists).toBe(true);
    expect(txSnap.data()?.type).toBe('MID_MONTH_MOMENTUM');
    expect(txSnap.data()?.amountCents).toBe(5_000);

    // Duplicate trip claim must not re-credit.
    const again = await processDriverTripGrowthOnComplete({
      tripId,
      driverUid,
      finalFareCents: 12_000,
      driverNetCents: 10_200,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      nowMs,
    });
    expect(again.skipped).toBe(true);
    const w2 = (await db.collection('growthDriverWallets').doc(driverUid).get()).data()!;
    expect(w2.midMonthTotalRewardsCents).toBe(5_000);
  });
});
