import crypto from 'crypto';
import { db } from '../src/config/firebase';
import { runScheduledJobWithLease } from '../src/services/schedulerLeaseService';
import { activateDueScheduledTrips } from '../src/services/tripLifecycle';
import { drainPendingNotifications } from '../src/services/notificationService';

function uid(label: string) {
  return `sched-lease-${label}-${crypto.randomBytes(4).toString('hex')}`;
}

describe('Scheduler lease & multi-instance safety', () => {
  const createdTripIds: string[] = [];
  const createdLeaseIds: string[] = [];
  const createdUserIds: string[] = [];

  afterAll(async () => {
    await drainPendingNotifications();
    await Promise.all([
      ...createdTripIds.map((id) => db.collection('trips').doc(id).delete().catch(() => {})),
      ...createdLeaseIds.map((id) => db.collection('schedulerLeases').doc(id).delete().catch(() => {})),
      ...createdUserIds.map((id) => db.collection('users').doc(id).delete().catch(() => {})),
    ]);
  });

  it('allows only one concurrent instance to acquire the lease for an interval', async () => {
    const jobName = uid('job');
    createdLeaseIds.push(jobName);
    let runs = 0;

    const [a, b] = await Promise.all([
      runScheduledJobWithLease({
        jobName,
        ttlMs: 30_000,
        minIntervalMs: 10_000,
        extractCount: () => 2,
        run: async () => {
          await new Promise((r) => setTimeout(r, 80));
          runs += 1;
          return { processed: 2 };
        },
      }),
      runScheduledJobWithLease({
        jobName,
        ttlMs: 30_000,
        minIntervalMs: 10_000,
        extractCount: () => 2,
        run: async () => {
          await new Promise((r) => setTimeout(r, 80));
          runs += 1;
          return { processed: 2 };
        },
      }),
    ]);

    expect(runs).toBe(1);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['SKIPPED_LEASE_HELD', 'SUCCEEDED']);
  });

  it('recovers when a previous instance left an expired lease (crash recovery)', async () => {
    const jobName = uid('crash');
    createdLeaseIds.push(jobName);
    await db.collection('schedulerLeases').doc(jobName).set({
      jobName,
      status: 'RUNNING',
      leaseUntilMs: Date.now() - 5_000,
      ownerInstanceId: 'crashed-host',
    });

    const res = await runScheduledJobWithLease({
      jobName,
      ttlMs: 30_000,
      extractCount: (v) => v.count,
      run: async () => ({ count: 5 }),
    });
    expect(res.status).toBe('SUCCEEDED');
    expect(res.recordsProcessed).toBe(5);
  });

  it('retries a transient error once and sanitizes PII from failure logs', async () => {
    const jobName = uid('retry');
    createdLeaseIds.push(jobName);
    let attempts = 0;

    const okRes = await runScheduledJobWithLease({
      jobName,
      maxRetries: 1,
      extractCount: () => 1,
      run: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient timeout');
        return { ok: true };
      },
    });
    expect(okRes.status).toBe('SUCCEEDED');
    expect(okRes.retryCount).toBe(1);

    const failJob = uid('fail');
    createdLeaseIds.push(failJob);
    const failRes = await runScheduledJobWithLease({
      jobName: failJob,
      maxRetries: 0,
      run: async () => {
        throw new Error('delivery failed for driver@example.com +27821234567');
      },
    });
    expect(failRes.status).toBe('FAILED');
    expect(failRes.errorMessage).not.toContain('driver@example.com');
    expect(failRes.errorMessage).not.toContain('27821234567');
  });

  it('promotes due scheduled trips atomically without duplicating activation across concurrent ticks', async () => {
    const pax = uid('pax');
    const drv = uid('drv');
    const tripId = uid('trip');
    createdUserIds.push(pax, drv);
    createdTripIds.push(tripId);

    await db.collection('users').doc(pax).set({ role: 'PASSENGER', accountStatus: 'ACTIVE', fullName: 'Lease Pax' });
    await db.collection('users').doc(drv).set({ role: 'DRIVER', verificationStatus: 'APPROVED', accountStatus: 'ACTIVE', isOnline: true });
    await db.collection('trips').doc(tripId).set({
      passengerUid: pax,
      driverUid: drv,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      assignmentStatus: 'RESERVED',
      scheduledFor: Date.now() + 4 * 60 * 1000,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 75,
      createdAt: Date.now(),
    });

    const [r1, r2] = await Promise.all([
      activateDueScheduledTrips(Date.now()),
      activateDueScheduledTrips(Date.now()),
    ]);
    const totalFound =
      (r1.tripIds.includes(tripId) ? 1 : 0) + (r2.tripIds.includes(tripId) ? 1 : 0);
    // The invariant under test is NO DUPLICATE activation. A developer API server (npm run dev) that shares this
    // emulator runs its own 30 s scheduled-trip tick and can legitimately activate the trip a moment before these
    // two ticks look (reproduced: an idle trip in the window was activated by that server after 18.5 s). In that
    // case neither local tick finds it (0), which is still not a duplicate. Two finds (2) would be the defect.
    expect(totalFound).toBeLessThanOrEqual(1);
    const after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.status).toBe('ACCEPTED');
    expect(after.assignmentStatus).toBe('LIVE');
  });
});
