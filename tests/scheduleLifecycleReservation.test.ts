/**
 * Level 1 reservation: future accept stays RESERVED; distant second booking allowed;
 * arrive blocked early; driver cancel rematches; decline SCHEDULED allowed.
 */
import {
  acceptTripRequest,
  activateDueScheduledTrips,
  cancelTripTrusted,
  consentShareSolo,
  declineTripOffer,
  markDriverArrived,
  SCHEDULE_LIVE_DISPATCH_LEAD_MS,
} from '../src/services/tripLifecycle';
import { drainPendingNotifications } from '../src/services/notificationService';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `sched-res-${Date.now()}`;

async function seedDriver(uid: string) {
  await seedCompliantEliteDriver(uid, {
    isOnline: true,
    fullName: 'Schedule Driver',
    lastKnownLocation: { latitude: -25.6, longitude: 27.2, updatedAt: Date.now() },
    femaleOnlyEligible: false,
  });
}

describe('Schedule reservation lifecycle', () => {
  jest.setTimeout(60000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;
  const driver2 = `${PREFIX}-d2`;
  const driver3 = `${PREFIX}-d3`;

  afterAll(async () => {
    await drainPendingNotifications();
    const tripIds = ['t1', 't2', 'ov1', 'ov2', 'arrive', 'rematch', 'decline', 'solo', 'promote'].map(
      (s) => `${PREFIX}-${s}`
    );
    await Promise.all([
      ...tripIds.map((id) => db.collection('trips').doc(id).delete().catch(() => {})),
      ...[passenger, driver, driver2, driver3, `${PREFIX}-d-promote`].map((u) =>
        db.collection('users').doc(u).delete().catch(() => {})
      ),
    ]);
  });

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Schedule Passenger',
    });
    await seedDriver(driver);
    await seedDriver(driver2);
    await seedDriver(driver3);
  });

  it('reserves a far-future schedule without blocking a second non-overlapping reservation', async () => {
    const t1 = `${PREFIX}-t1`;
    const t2 = `${PREFIX}-t2`;
    const far = Date.now() + SCHEDULE_LIVE_DISPATCH_LEAD_MS + 3 * 60 * 60 * 1000;
    const farther = far + 4 * 60 * 60 * 1000;
    for (const [id, when] of [
      [t1, far],
      [t2, farther],
    ] as const) {
      await db.collection('trips').doc(id).set({
        passengerUid: passenger,
        status: 'SCHEDULED',
        bookingType: 'SCHEDULED',
        rideProduct: 'STANDARD',
        scheduledFor: when,
        assignmentStatus: 'NONE',
        estimatedDurationMs: 30 * 60 * 1000,
        pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
        destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
        fareEstimate: 90,
        distanceKm: 12,
        createdAt: Date.now(),
      });
    }

    const a1 = await acceptTripRequest(t1, driver);
    expect(a1.assignmentStatus).toBe('RESERVED');
    expect(a1.status).toBe('SCHEDULED');
    expect(a1.liveDispatch).toBe(false);

    const after1 = (await db.collection('trips').doc(t1).get()).data()!;
    expect(after1.status).toBe('SCHEDULED');
    expect(after1.assignmentStatus).toBe('RESERVED');
    expect(after1.driverUid).toBe(driver);

    const a2 = await acceptTripRequest(t2, driver);
    expect(a2.assignmentStatus).toBe('RESERVED');
    expect((await db.collection('trips').doc(t2).get()).data()!.driverUid).toBe(driver);
  });

  it('blocks overlapping second reservation', async () => {
    const t1 = `${PREFIX}-ov1`;
    const t2 = `${PREFIX}-ov2`;
    const far = Date.now() + SCHEDULE_LIVE_DISPATCH_LEAD_MS + 5 * 60 * 60 * 1000;
    await db.collection('trips').doc(t1).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'STANDARD',
      scheduledFor: far,
      assignmentStatus: 'NONE',
      estimatedDurationMs: 60 * 60 * 1000,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 100,
      createdAt: Date.now(),
    });
    await db.collection('trips').doc(t2).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'STANDARD',
      scheduledFor: far + 20 * 60 * 1000,
      assignmentStatus: 'NONE',
      estimatedDurationMs: 60 * 60 * 1000,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 100,
      createdAt: Date.now(),
    });
    await acceptTripRequest(t1, driver2);
    await expect(acceptTripRequest(t2, driver2)).rejects.toThrow(/overlap|active live/i);
  });

  it('blocks arrive on RESERVED and too-early ACCEPTED schedule', async () => {
    const tripId = `${PREFIX}-arrive`;
    const scheduledFor = Date.now() + 4 * 60 * 60 * 1000;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      driverUid: driver,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      assignmentStatus: 'RESERVED',
      scheduledFor,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 80,
      createdAt: Date.now(),
    });
    await expect(markDriverArrived(tripId, driver)).rejects.toThrow(/reservation|NOT_LIVE|Arrive/i);

    await db.collection('trips').doc(tripId).update({
      status: 'ACCEPTED',
      assignmentStatus: 'LIVE',
      acceptedAt: Date.now(),
    });
    await expect(markDriverArrived(tripId, driver)).rejects.toThrow(/TOO_EARLY|pre-pickup|window/i);
  });

  it('driver cancel on reservation rematches (clears driver, keeps open)', async () => {
    const tripId = `${PREFIX}-rematch`;
    const scheduledFor = Date.now() + SCHEDULE_LIVE_DISPATCH_LEAD_MS + 2 * 60 * 60 * 1000;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      driverUid: driver,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      assignmentStatus: 'RESERVED',
      scheduledFor,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 70,
      createdAt: Date.now(),
    });
    const res = await cancelTripTrusted(tripId, driver, 'DRIVER');
    expect(res.rematch).toBe(true);
    expect(res.status).toBe('SCHEDULED');
    const after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.driverUid).toBeFalsy();
    expect(after.assignmentStatus).toBe('NONE');
    expect(after.cancelAudit?.autoFeeZar).toBe(0);
  });

  it('allows decline of unassigned SCHEDULED', async () => {
    const tripId = `${PREFIX}-decline`;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'CITY_TO_CITY',
      scheduledFor: Date.now() + 6 * 60 * 60 * 1000,
      departureCity: 'Rustenburg',
      destinationCity: 'Pretoria',
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.7, longitude: 28.2 },
      distanceKm: 100,
      fareEstimate: 400,
      createdAt: Date.now(),
    });
    const res = await declineTripOffer(tripId, driver);
    expect(res.status).toBe('DECLINED');
    const rejected = await db.collection('users').doc(driver).collection('rejectedTrips').doc(tripId).get();
    expect(rejected.exists).toBe(true);
  });

  it('requires Share SOLO consent before SOLO conversion on accept', async () => {
    const tripId = `${PREFIX}-solo`;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'SHARE',
      shareStatus: 'SEEKING_MATCH',
      seatsRequested: 1,
      scheduledFor: Date.now() + SCHEDULE_LIVE_DISPATCH_LEAD_MS + 90 * 60 * 1000,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.65, longitude: 27.25 },
      fareEstimate: 50,
      shareFareEstimateZar: 35,
      privateFareEstimateZar: 50,
      createdAt: Date.now(),
    });
    await acceptTripRequest(tripId, driver3);
    let after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.shareStatus).toBe('SEEKING_MATCH');
    expect(after.soloConsentAt).toBeFalsy();

    await consentShareSolo(tripId, passenger);
    after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.soloConsentAt).toBeTruthy();
    expect(after.shareStatus).toBe('SOLO');
  });

  it('promotes reserved booking to LIVE on activation window', async () => {
    const tripId = `${PREFIX}-promote`;
    const promoteDriver = `${PREFIX}-d-promote`;
    await seedDriver(promoteDriver);
    // Inside the 15-minute activation lead so activateDueScheduledTrips must see it.
    const scheduledFor = Date.now() + 5 * 60 * 1000;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      driverUid: promoteDriver,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      assignmentStatus: 'RESERVED',
      scheduledFor,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 60,
      createdAt: Date.now(),
    });
    const result = await activateDueScheduledTrips(Date.now(), { passengerUid: passenger });
    expect(result.tripIds).toContain(tripId);
    const after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.status).toBe('ACCEPTED');
    expect(after.assignmentStatus).toBe('LIVE');
  });
});
