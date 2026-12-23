/**
 * FINAL restriction regression — Online→RESTRICTED, Identity Shield PENDING while Online,
 * outstanding offer accept reject, matching exclusion, active-trip preservation.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { getMatchedOffers } from '../src/services/driverPortalService';
import { drainPendingNotifications, notifyTripRequested } from '../src/services/notificationService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const run = `m18r-${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const lat = -26.1076;
const lng = 28.0567;

function loc() {
  return { latitude: lat, longitude: lng, updatedAt: Date.now() };
}

async function seedRequestedTrip(tripId: string, passengerUid: string) {
  await db.collection('trips').doc(tripId).set({
    passengerUid,
    status: 'REQUESTED',
    rideCategory: 'standard',
    tripCategory: 'LOCAL',
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60_000,
    fareEstimate: 97,
    fareEstimateCents: 9700,
    distanceKm: 4,
    offerVersion: 1,
    pickupLocation: { latitude: lat, longitude: lng, address: 'Sandton City (regression)' },
    destination: { latitude: lat + 0.02, longitude: lng, address: 'Rosebank Mall (regression)' },
  });
}

async function adminRestrict(adminUid: string, driverUid: string, status = 'RESTRICTED') {
  return request(app)
    .patch(`/api/v1/admin/drivers/${driverUid}/account-status`)
    .set(auth(adminUid))
    .send({ newStatus: status, reason: 'M18 regression restriction probe' });
}

describe('M18 Online→Restricted / PENDING / accept / matching regression', () => {
  const admin = `${run}-admin`;
  const passenger = `${run}-pax`;

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Regression Passenger' });
    await db.collection('users').doc(admin).set({ role: 'ADMIN', fullName: 'Regression Admin' });
    await db
      .collection('admin_users')
      .doc(admin)
      .set({ uid: admin, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
  });

  afterAll(async () => {
    await drainPendingNotifications();
  });

  it('Test1: admin restrict force-offlines an already-Online driver and clears matching', async () => {
    const uid = `${run}-t1`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });

    const before = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(before.status).toBe(200);
    expect(before.body.eligible).toBe(true);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(true);

    const restrict = await adminRestrict(admin, uid, 'RESTRICTED');
    expect(restrict.status).toBe(200);
    expect(restrict.body.forcedOffline).toBe(true);
    expect(restrict.body.accountStatus).toBe('RESTRICTED');

    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.isOnline).toBe(false);
    expect(user.accountStatus).toBe('RESTRICTED');
    expect(user.matchingLocation == null || user.matchingLocation === undefined).toBe(true);

    const elig = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(elig.body.eligible).toBe(false);
    expect(elig.body.reasons.map((r: { code: string }) => r.code)).toContain('ACCOUNT_RESTRICTED');

    const hb = await request(app)
      .post('/api/v1/driver/heartbeat')
      .set(auth(uid))
      .send({ isOnline: true, latitude: lat, longitude: lng, locationUpdatedAt: Date.now(), accuracyMeters: 20 });
    expect(hb.status).toBe(403);
    expect(hb.body.code).toBe('ONLINE_NOT_ELIGIBLE');

    const offers = await getMatchedOffers(uid);
    expect(offers.offers).toEqual([]);
  });

  it('Test2: Identity Shield PENDING while Online force-offlines and blocks offers', async () => {
    const uid = `${run}-t2`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(true);

    const challengeId = `${uid}-shield`;
    await db.collection('identity_challenges').doc(challengeId).set({
      challengeId,
      driverUid: uid,
      status: 'PENDING',
      trigger: 'INTERVAL',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      dueAt: Date.now() + 15 * 60_000,
    });

    const elig = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(elig.body.eligible).toBe(false);
    expect(elig.body.reasons.map((r: { code: string }) => r.code)).toContain('IDENTITY_CHALLENGE_PENDING');

    // Location-only heartbeat while still marked online must force offline.
    await db.collection('users').doc(uid).set({ isOnline: true }, { merge: true });
    const hb = await request(app)
      .post('/api/v1/driver/heartbeat')
      .set(auth(uid))
      .send({ latitude: lat, longitude: lng, locationUpdatedAt: Date.now(), accuracyMeters: 20 });
    expect(hb.status).toBe(403);
    expect(hb.body.code).toBe('ONLINE_NOT_ELIGIBLE');
    expect(hb.body.forcedOffline).toBe(true);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(false);

    const offers = await getMatchedOffers(uid);
    expect(offers.offers).toEqual([]);
  });

  it('Test3+4: outstanding offer accept rejected after restrict (API, not UI)', async () => {
    const uid = `${run}-t3`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });
    const tripId = `${run}-offer`;
    await seedRequestedTrip(tripId, passenger);

    const beforeOffers = await getMatchedOffers(uid);
    expect(beforeOffers.offers.map((o) => o.tripId)).toContain(tripId);

    const restrict = await adminRestrict(admin, uid, 'RESTRICTED');
    expect(restrict.body.forcedOffline).toBe(true);

    const accept = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(uid)).send({});
    expect(accept.status).toBe(403);
    expect(['ACCOUNT_RESTRICTED', 'ONLINE_NOT_ELIGIBLE']).toContain(accept.body.code);

    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(trip.status).toBe('REQUESTED');
    expect(trip.driverUid == null || trip.driverUid === undefined || trip.driverUid === '').toBe(true);

    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  it('Test5: restricted / suspended / Identity PENDING excluded from notify fan-out and offers', async () => {
    const restrictedUid = `${run}-t5r`;
    const suspendedUid = `${run}-t5s`;
    const pendingUid = `${run}-t5p`;
    const okUid = `${run}-t5ok`;

    for (const [uid, standing] of [
      [restrictedUid, 'RESTRICTED'],
      [suspendedUid, 'SUSPENDED'],
    ] as const) {
      await seedCompliantEliteDriver(uid, {
        isOnline: true,
        lastKnownLocation: loc(),
        matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
        accountStatus: standing,
        status: standing,
      });
    }
    await seedCompliantEliteDriver(pendingUid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });
    await db.collection('identity_challenges').doc(`${pendingUid}-ch`).set({
      challengeId: `${pendingUid}-ch`,
      driverUid: pendingUid,
      status: 'PENDING',
      trigger: 'INTERVAL',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      dueAt: Date.now() + 15 * 60_000,
    });
    await seedCompliantEliteDriver(okUid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });

    const tripId = `${run}-t5-trip`;
    await seedRequestedTrip(tripId, passenger);
    await notifyTripRequested(tripId, passenger, 'Sandton City', {
      rideCategory: 'standard',
      pickupLatitude: lat,
      pickupLongitude: lng,
    });
    await drainPendingNotifications();

    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    const notified = (trip.notifiedDriverUids || []) as string[];
    expect(notified).not.toContain(restrictedUid);
    expect(notified).not.toContain(suspendedUid);
    expect(notified).not.toContain(pendingUid);
    expect(notified).toContain(okUid);

    for (const uid of [restrictedUid, suspendedUid, pendingUid]) {
      expect((await getMatchedOffers(uid)).offers.map((o) => o.tripId)).not.toContain(tripId);
    }
    expect((await getMatchedOffers(okUid)).offers.map((o) => o.tripId)).toContain(tripId);

    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  it('Test6: after restrict, re-auth eligibility stays false (no stale Online restore)', async () => {
    const uid = `${run}-t6`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      lastKnownLocation: loc(),
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });
    await adminRestrict(admin, uid, 'RESTRICTED');

    // Simulate client refresh / reconnect by only reading eligibility + attempting Online again.
    const elig1 = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(elig1.body.eligible).toBe(false);
    const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
    expect(hb.status).toBe(403);
    const elig2 = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(elig2.body.eligible).toBe(false);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(false);
  });

  it('Test7: active ACCEPTED trip preserved when driver is restricted; no new accept', async () => {
    const uid = `${run}-t7`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      lastKnownLocation: loc(),
      matchingLocation: { ...loc(), source: 'PILOT_MATCHING_PIN' },
      accountStatus: 'ACTIVE',
      status: 'ACTIVE',
    });
    const activeTripId = `${run}-active`;
    const newOfferId = `${run}-new`;
    await db.collection('trips').doc(activeTripId).set({
      passengerUid: passenger,
      driverUid: uid,
      status: 'ACCEPTED',
      rideCategory: 'standard',
      createdAt: Date.now(),
      fareEstimate: 80,
      fareEstimateCents: 8000,
      pickupLocation: { latitude: lat, longitude: lng, address: 'Active pickup' },
      destination: { latitude: lat + 0.01, longitude: lng, address: 'Active drop' },
    });
    await seedRequestedTrip(newOfferId, passenger);

    await adminRestrict(admin, uid, 'RESTRICTED');

    const active = (await db.collection('trips').doc(activeTripId).get()).data()!;
    expect(active.status).toBe('ACCEPTED');
    expect(active.driverUid).toBe(uid);

    const acceptNew = await request(app).post(`/api/v1/trips/${newOfferId}/accept`).set(auth(uid)).send({});
    expect(acceptNew.status).toBe(403);
    expect((await db.collection('trips').doc(newOfferId).get()).data()!.status).toBe('REQUESTED');
    expect((await getMatchedOffers(uid)).offers).toEqual([]);

    await db.collection('trips').doc(activeTripId).update({ status: 'CANCELLED', cancelReason: 'REGRESSION_CLEANUP' });
    await db.collection('trips').doc(newOfferId).update({ status: 'CANCELLED' });
  });
});
