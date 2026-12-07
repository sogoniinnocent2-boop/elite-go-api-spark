import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  evaluateArrival,
  ARRIVAL_RADIUS_M,
  ARRIVAL_GPS_MAX_AGE_MS,
  ARRIVAL_GPS_MAX_ACCURACY_M,
} from '../src/services/arrivalVerification';
import { hashPickupPin } from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const NOW = 1_800_000_000_000;

function tripWith(server: Record<string, unknown> | null, pickup: Record<string, unknown> | null = PICKUP) {
  return { pickupLocation: pickup, ...(server ? { driverLocationServer: server } : {}) };
}

describe('evaluateArrival (pure)', () => {
  test('approved thresholds', () => {
    expect(ARRIVAL_RADIUS_M).toBe(100);
    expect(ARRIVAL_GPS_MAX_AGE_MS).toBe(30_000);
    expect(ARRIVAL_GPS_MAX_ACCURACY_M).toBe(35);
  });

  test('verified when fresh, accurate and within 100 m', () => {
    const e = evaluateArrival(
      tripWith({ latitude: -26.1077, longitude: 28.0568, accuracy: 10, receivedAt: NOW - 5_000 }),
      NOW
    );
    expect(e.verified).toBe(true);
    expect(e.reason).toBe('VERIFIED');
    expect(e.distanceMeters).toBeLessThan(100);
  });

  test('missing pickup coordinates', () => {
    const e = evaluateArrival(tripWith({ latitude: 1, longitude: 1, accuracy: 5, receivedAt: NOW }, null), NOW);
    expect(e.reason).toBe('PICKUP_COORDINATES_MISSING');
    expect(e.verified).toBe(false);
  });

  test('no server location (client-written driverLocation is ignored)', () => {
    const e = evaluateArrival(
      {
        pickupLocation: PICKUP,
        driverLocation: { latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 5, updatedAt: NOW },
      },
      NOW
    );
    expect(e.reason).toBe('NO_SERVER_LOCATION');
    expect(e.gpsAvailable).toBe(false);
  });

  test('stale beyond 30 s', () => {
    const e = evaluateArrival(
      tripWith({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 5, receivedAt: NOW - 30_001 }),
      NOW
    );
    expect(e.reason).toBe('GPS_STALE');
    expect(e.locationAgeMs).toBe(30_001);
  });

  test('freshness uses the older device fix time', () => {
    const e = evaluateArrival(
      tripWith({
        latitude: PICKUP.latitude,
        longitude: PICKUP.longitude,
        accuracy: 5,
        receivedAt: NOW - 1_000,
        clientTimestampMs: NOW - 31_000,
      }),
      NOW
    );
    expect(e.reason).toBe('GPS_STALE');
  });

  test('exactly 30 s old is still fresh', () => {
    const e = evaluateArrival(
      tripWith({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 5, receivedAt: NOW - 30_000 }),
      NOW
    );
    expect(e.verified).toBe(true);
  });

  test('accuracy worse than 35 m', () => {
    const e = evaluateArrival(
      tripWith({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 36, receivedAt: NOW }),
      NOW
    );
    expect(e.reason).toBe('GPS_ACCURACY_TOO_LOW');
    expect(e.accuracyMeters).toBe(36);
  });

  test('unknown accuracy is not accepted', () => {
    const e = evaluateArrival(tripWith({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, receivedAt: NOW }), NOW);
    expect(e.reason).toBe('GPS_ACCURACY_TOO_LOW');
  });

  test('outside radius reports distance', () => {
    // Rustenburg, ~95 km straight-line from Sandton
    const e = evaluateArrival(tripWith({ latitude: -25.6676, longitude: 27.2421, accuracy: 8, receivedAt: NOW }), NOW);
    expect(e.reason).toBe('OUTSIDE_PICKUP_RADIUS');
    expect(e.distanceMeters!).toBeGreaterThan(90_000);
    expect(e.message).toMatch(/km from the pickup/);
  });

  test('~150 m away is outside', () => {
    const e = evaluateArrival(tripWith({ latitude: -26.1063, longitude: 28.0567, accuracy: 8, receivedAt: NOW }), NOW);
    expect(e.reason).toBe('OUTSIDE_PICKUP_RADIUS');
    expect(e.distanceMeters!).toBeGreaterThan(100);
    expect(e.distanceMeters!).toBeLessThan(200);
  });
});

describe('Arrival verification API (emulator)', () => {
  let ready = false;
  const run = `arr${Date.now().toString(36)}`;

  beforeAll(async () => {
    try {
      await Promise.race([
        db.collection('_health').doc('arrivalVerification').set({ at: Date.now() }, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('firestore-timeout')), 4000)),
      ]);
      ready = true;
    } catch {
      console.warn('[arrivalVerification.test] Firestore emulator unavailable; API flows skipped.');
    }
  });

  // Seeds an ACCEPTED live trip directly (create/accept are covered by tripLifecycle.test) so this
  // suite stays under the per-IP sensitive-operation rate limit.
  async function acceptedTrip(tag: string) {
    const passenger = `${run}-p-${tag}`;
    const driver = `${run}-d-${tag}`;
    const tripId = `${run}-trip-${tag}`;
    const pin = '4826';
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Arrival P', email: `${passenger}@example.com` });
    await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'Arrival D', email: `${driver}@example.com` });
    const now = Date.now();
    await db.collection('trips').doc(tripId).set({
      tripId,
      passengerUid: passenger,
      driverUid: driver,
      status: 'ACCEPTED',
      assignmentStatus: 'LIVE',
      bookingType: 'NOW',
      pickupLocation: PICKUP,
      destination: { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 },
      fareEstimate: 180,
      pickupPinHash: hashPickupPin(pin),
      createdAt: now,
      acceptedAt: now,
      updatedAt: now,
    });
    return { tripId, passenger, driver, pin };
  }

  function ping(tripId: string, driver: string, lat: number, lng: number, accuracy = 10) {
    return request(app)
      .post(`/api/v1/trips/${tripId}/driver-location`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ latitude: lat, longitude: lng, accuracy, clientTimestampMs: Date.now() });
  }

  function arrive(tripId: string, driver: string, body: Record<string, unknown> = {}) {
    return request(app)
      .post(`/api/v1/trips/${tripId}/arrive`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send(body);
  }

  test('no GPS → 409 with reason; trip stays ACCEPTED with no waiting clock', async () => {
    if (!ready) return;
    const { tripId, driver } = await acceptedTrip('nogps');
    const res = await arrive(tripId, driver);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ARRIVAL_NOT_VERIFIED');
    expect(res.body.verification.reason).toBe('NO_SERVER_LOCATION');
    const t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.status).toBe('ACCEPTED');
    expect(t.arrivedAt).toBeUndefined();
    expect(t.waitingStartedAt).toBeUndefined();
  });

  test('far GPS → 409 with distance; client-written driverLocation cannot spoof arrival', async () => {
    if (!ready) return;
    const { tripId, driver } = await acceptedTrip('far');
    expect((await ping(tripId, driver, -26.1, 28.07)).status).toBe(200);
    // Simulate a direct client write of driverLocation at pickup (allowed by rules) — must be ignored.
    await db.collection('trips').doc(tripId).update({
      driverLocation: { latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 3, updatedAt: Date.now() },
    });
    const res = await arrive(tripId, driver);
    expect(res.status).toBe(409);
    expect(res.body.verification.reason).toBe('OUTSIDE_PICKUP_RADIUS');
    expect(res.body.verification.distanceMeters).toBeGreaterThan(1000);
    expect(res.body.verification.radiusMeters).toBe(100);
  });

  test('inaccurate GPS → 409 GPS_ACCURACY_TOO_LOW', async () => {
    if (!ready) return;
    const { tripId, driver } = await acceptedTrip('acc');
    expect((await ping(tripId, driver, PICKUP.latitude, PICKUP.longitude, 60)).status).toBe(200);
    const res = await arrive(tripId, driver);
    expect(res.status).toBe(409);
    expect(res.body.verification.reason).toBe('GPS_ACCURACY_TOO_LOW');
  });

  test('stale GPS → 409 GPS_STALE', async () => {
    if (!ready) return;
    const { tripId, driver } = await acceptedTrip('stale');
    expect((await ping(tripId, driver, PICKUP.latitude, PICKUP.longitude)).status).toBe(200);
    const old = Date.now() - 45_000;
    await db.collection('trips').doc(tripId).update({
      'driverLocationServer.receivedAt': old,
      'driverLocationServer.clientTimestampMs': old,
    });
    const res = await arrive(tripId, driver);
    expect(res.status).toBe(409);
    expect(res.body.verification.reason).toBe('GPS_STALE');
  });

  test('unverified claim → ACCEPTED + review flag, no timer, idempotent; passenger confirm starts timer', async () => {
    if (!ready) return;
    const { tripId, driver, passenger } = await acceptedTrip('claim');
    const claim = await arrive(tripId, driver, { reportUnverified: true });
    expect(claim.status).toBe(200);
    expect(claim.body.status).toBe('ACCEPTED');
    expect(claim.body.arrivalState).toBe('ARRIVED_GPS_UNVERIFIED');

    let t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.status).toBe('ACCEPTED');
    expect(t.arrivalState).toBe('ARRIVED_GPS_UNVERIFIED');
    expect(t.arrivalReviewRequired).toBe(true);
    expect(t.arrivalClaim.driverUid).toBe(driver);
    expect(t.arrivalClaim.gpsAvailable).toBe(false);
    expect(t.arrivalClaim.reason).toBe('NO_SERVER_LOCATION');
    expect(t.arrivedAt).toBeUndefined();
    expect(t.waitingStartedAt).toBeUndefined();
    const claimedAt = t.arrivalClaim.claimedAt as number;

    const review = (await db.collection('tripArrivalReviews').doc(tripId).get()).data()!;
    expect(review.status).toBe('OPEN');
    expect(review.driverUid).toBe(driver);
    expect(review.passengerUid).toBe(passenger);

    const again = await arrive(tripId, driver, { reportUnverified: true });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.arrivalClaim.claimedAt).toBe(claimedAt);

    // Another passenger cannot confirm.
    await db.collection('users').doc(`${run}-intruder`).set({ role: 'PASSENGER', fullName: 'X', email: 'x@example.com' });
    const intruder = await request(app)
      .post(`/api/v1/trips/${tripId}/confirm-arrival`)
      .set('Authorization', `Bearer mock-token-${run}-intruder`)
      .send({});
    expect(intruder.status).toBe(403);

    const confirm = await request(app)
      .post(`/api/v1/trips/${tripId}/confirm-arrival`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({});
    expect(confirm.status).toBe(200);
    expect(confirm.body.status).toBe('ARRIVED');
    expect(confirm.body.arrivalState).toBe('PASSENGER_CONFIRMED');
    t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.status).toBe('ARRIVED');
    expect(t.waitingStartedAt).toBeGreaterThanOrEqual(claimedAt);
    expect(t.arrivedAt).toBe(t.waitingStartedAt);
    const waitingStartedAt = t.waitingStartedAt;

    // Replays do not restart the waiting clock.
    const confirmAgain = await request(app)
      .post(`/api/v1/trips/${tripId}/confirm-arrival`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({});
    expect(confirmAgain.status).toBe(200);
    expect(confirmAgain.body.replayed).toBe(true);
    const driverReplay = await arrive(tripId, driver);
    expect(driverReplay.status).toBe(200);
    expect(driverReplay.body.replayed).toBe(true);
    t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.waitingStartedAt).toBe(waitingStartedAt);
    expect((await db.collection('tripArrivalReviews').doc(tripId).get()).data()!.status).toBe(
      'RESOLVED_PASSENGER_CONFIRMED'
    );
  });

  test('passenger cannot confirm without a driver claim', async () => {
    if (!ready) return;
    const { tripId, passenger } = await acceptedTrip('noclaim');
    const res = await request(app)
      .post(`/api/v1/trips/${tripId}/confirm-arrival`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_ARRIVAL_CLAIM');
  });

  test('GPS verification after an unverified claim resolves the review', async () => {
    if (!ready) return;
    const { tripId, driver } = await acceptedTrip('later');
    expect((await arrive(tripId, driver, { reportUnverified: true })).status).toBe(200);
    expect((await ping(tripId, driver, -26.1077, 28.0568)).status).toBe(200);
    const res = await arrive(tripId, driver);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ARRIVED');
    expect(res.body.arrivalState).toBe('GPS_VERIFIED');
    const t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.arrivalVerification.method).toBe('GPS');
    expect(typeof t.waitingStartedAt).toBe('number');
    expect((await db.collection('tripArrivalReviews').doc(tripId).get()).data()!.status).toBe('RESOLVED_GPS_VERIFIED');
  });

  test('PIN start from an unverified claim records PIN_VERIFIED with zero waiting charges', async () => {
    if (!ready) return;
    const { tripId, driver, pin } = await acceptedTrip('pin');
    expect((await arrive(tripId, driver, { reportUnverified: true })).status).toBe(200);
    const res = await request(app)
      .post('/api/v1/trips/verify-pin')
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ tripId, pin });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('IN_PROGRESS');
    const t = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(t.arrivalState).toBe('PIN_VERIFIED');
    expect(t.waitingChargesCents ?? 0).toBe(0);
    expect((await db.collection('tripArrivalReviews').doc(tripId).get()).data()!.status).toBe('RESOLVED_PIN_VERIFIED');
  });

  test('authorized admin can list and resolve open arrival reviews with audit trail', async () => {
    if (!ready) return;
    const { tripId, driver, passenger } = await acceptedTrip('adminrev');
    expect((await arrive(tripId, driver, { reportUnverified: true })).status).toBe(200);

    const opsUid = `${run}-ops`;
    await db.collection('admin_users').doc(opsUid).set({
      uid: opsUid,
      role: 'OPERATIONS_ADMIN',
      isActive: true,
      status: 'ACTIVE',
    });

    // Passenger cannot read admin arrival reviews
    const denied = await request(app)
      .get('/api/v1/admin/arrival-reviews')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(denied.status).toBe(403);

    const listRes = await request(app)
      .get('/api/v1/admin/arrival-reviews?status=OPEN')
      .set('Authorization', `Bearer mock-token-${opsUid}`);
    expect(listRes.status).toBe(200);
    const hit = (listRes.body.reviews || []).find((r: any) => r.tripId === tripId);
    expect(hit).toBeTruthy();
    expect(hit.bookingReference).toMatch(/^EG-/);

    const resolveRes = await request(app)
      .post(`/api/v1/admin/arrival-reviews/${tripId}/resolve`)
      .set('Authorization', `Bearer mock-token-${opsUid}`)
      .send({ resolution: 'NO_FAULT', note: 'Verified GPS canyon near pickup.' });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.status).toBe('RESOLVED');
    expect((await db.collection('tripArrivalReviews').doc(tripId).get()).data()!.status).toBe('RESOLVED');
  });
});
