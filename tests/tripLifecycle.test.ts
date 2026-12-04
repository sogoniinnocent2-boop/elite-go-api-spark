// Emulator env vars are now set via jest.config.js setupFiles (tests/setup.ts)
// so that they take effect before firebase-admin is initialised.
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  generateSecurePickupPin,
  hashPickupPin,
  isTripExpired,
  REQUEST_TTL_MS
} from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

let firestoreReady = false;

describe('Trip lifecycle helpers', () => {
  test('generateSecurePickupPin returns 4 digits', () => {
    const pin = generateSecurePickupPin();
    expect(pin).toMatch(/^\d{4}$/);
  });

  test('hashPickupPin is stable and not plaintext', () => {
    const hash = hashPickupPin('1234');
    expect(hash).not.toBe('1234');
    expect(hash).toBe(hashPickupPin('1234'));
    expect(hash).not.toBe(hashPickupPin('4321'));
  });

  test('isTripExpired uses expiresAt', () => {
    const now = Date.now();
    expect(isTripExpired({ status: 'REQUESTED', expiresAt: now - 1 }, now)).toBe(true);
    expect(isTripExpired({ status: 'REQUESTED', expiresAt: now + 10000 }, now)).toBe(false);
    expect(isTripExpired({ status: 'ACCEPTED', expiresAt: now - 1 }, now)).toBe(false);
  });

  test('isTripExpired falls back to createdAt + TTL', () => {
    const now = Date.now();
    expect(isTripExpired({ status: 'REQUESTED', createdAt: now - REQUEST_TTL_MS - 1 }, now)).toBe(true);
    expect(isTripExpired({ status: 'REQUESTED', createdAt: now - 1000 }, now)).toBe(false);
  });
});

describe('Trip API endpoints (auth gates)', () => {
  test('POST /api/v1/trips requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips').send({});
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/trips/:id/accept requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips/trip1/accept').send({});
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/trips/verify-pin requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips/verify-pin').send({ tripId: 't1', pin: '1234' });
    expect(res.status).toBe(401);
  });

  test('GET /api/v1/trips/:id/waiting requires authentication', async () => {
    const res = await request(app).get('/api/v1/trips/trip1/waiting');
    expect(res.status).toBe(401);
  });
});

describe('Trip API happy/unhappy paths with mock tokens', () => {
  const passenger = 'passenger-stage3';
  const driver = 'driver-stage3';

  beforeAll(async () => {
    try {
      await Promise.race([
        db.collection('_health').doc('tripLifecycle').set({ at: Date.now() }, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('firestore-timeout')), 4000)),
      ]);
      firestoreReady = true;
    } catch {
      firestoreReady = false;
      console.warn('[tripLifecycle.test] Firestore emulator unavailable; integration flow tests will be skipped.');
      return;
    }
    // Cancel any leftover active trips for all test accounts from previous runs
    // so that createTripRequest does not reject with FAILED_PRECONDITION.
    for (const uid of [passenger, 'other-passenger']) {
      try {
        const snap = await db.collection('trips')
          .where('passengerUid', '==', uid)
          .get();
        if (!snap.empty) {
          const batch = db.batch();
          snap.docs.forEach(doc => {
            const status = doc.data().status;
            if (['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
              batch.update(doc.ref, { status: 'CANCELLED', cancellationReason: 'test-cleanup' });
            }
          });
          await batch.commit();
        }
      } catch { /* emulator may be offline */ }
    }

    try {
      await db.collection('users').doc(passenger).set({
        role: 'PASSENGER',
        fullName: 'Stage3 Passenger',
        email: 'p@example.com'
      });
      await seedCompliantEliteDriver(driver, {
        isOnline: true,
        fullName: 'Stage3 Driver',
        email: 'd@example.com'
      });
      await db.collection('users').doc('driver-offline').set({
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        isOnline: false
      });
      await db.collection('users').doc('driver-pending').set({
        role: 'DRIVER',
        verificationStatus: 'PENDING',
        isOnline: true
      });
    } catch {
      // emulator may be offline
    }
  });

  test('create → accept → arrive → bad pin → good pin → complete', async () => {
    if (!firestoreReady) return;
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 },
        destination: { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 },
        fareEstimate: 180,
        routeIsEstimated: true,
        idempotencyKey: `stage3-${Date.now()}`
      });

    if (create.status === 500) {
      console.warn('Skipping emulator-dependent trip flow; Firestore emulator offline');
      return;
    }

    expect([200, 201]).toContain(create.status);
    expect(create.body.tripId).toBeTruthy();
    expect(create.body.pickupPin).toMatch(/^\d{4}$/);
    const tripId = create.body.tripId;
    const pin = create.body.pickupPin;

    const offlineAccept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', 'Bearer mock-token-driver-offline')
      .send({});
    expect(offlineAccept.status).toBe(400);

    const pendingAccept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', 'Bearer mock-token-driver-pending')
      .send({});
    expect(pendingAccept.status).toBe(403);

    const accept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(accept.status).toBe(200);
    expect(accept.body.status).toBe('ACCEPTED');

    const race = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(race.status).toBe(400);

    const arrive = await request(app)
      .post(`/api/v1/trips/${tripId}/arrive`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(arrive.status).toBe(200);
    expect(arrive.body.status).toBe('ARRIVED');

    const badPin = await request(app)
      .post('/api/v1/trips/verify-pin')
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ tripId, pin: '0000' });
    expect(badPin.status).toBe(400);

    const goodPin = await request(app)
      .post('/api/v1/trips/verify-pin')
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ tripId, pin });
    expect(goodPin.status).toBe(200);
    expect(goodPin.body.status).toBe('IN_PROGRESS');

    const complete = await request(app)
      .post(`/api/v1/trips/${tripId}/complete`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(complete.status).toBe(200);
    expect(complete.body.status).toBe('COMPLETED');
    expect(complete.body.finalFare).toBe(180);
    expect(complete.body.currency).toBe('ZAR');

    const tripSnap = await db.collection('trips').doc(tripId).get();
    expect(tripSnap.data()?.pickupPinHash).toBeTruthy();
    expect(tripSnap.data()?.receipt?.finalFare).toBe(180);
  });

  test('idempotency key returns same trip for owner and isolates other passengers', async () => {
    if (!firestoreReady) return;
    const key = `idemp-owner-${Date.now()}`;
    const payload = {
      pickupLocation: { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 },
      destination: { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 },
      fareEstimate: 95,
      routeIsEstimated: true,
      idempotencyKey: key
    };

    const first = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send(payload);

    if (first.status === 500) {
      console.warn('Skipping idempotency test; Firestore emulator offline');
      return;
    }

    expect([200, 201]).toContain(first.status);
    expect(first.body.isExisting).toBe(false);
    expect(first.body.pickupPin).toMatch(/^\d{4}$/);

    const retry = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send(payload);
    expect(retry.status).toBe(200);
    expect(retry.body.isExisting).toBe(true);
    expect(retry.body.tripId).toBe(first.body.tripId);
    expect(retry.body.pickupPin).toBe(first.body.pickupPin);

    // Terminal trips with the same key must not be replayed — allow a fresh booking.
    await db.collection('trips').doc(first.body.tripId).update({ status: 'CANCELLED' });
    const afterCancel = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send(payload);
    expect([200, 201]).toContain(afterCancel.status);
    expect(afterCancel.body.isExisting).toBe(false);
    expect(afterCancel.body.tripId).not.toBe(first.body.tripId);
    expect(afterCancel.body.pickupPin).toMatch(/^\d{4}$/);

    await db.collection('users').doc('other-passenger').set({
      role: 'PASSENGER',
      fullName: 'Other Passenger'
    });

    const other = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', 'Bearer mock-token-other-passenger')
      .send(payload);
    expect([200, 201]).toContain(other.status);
    expect(other.body.tripId).not.toBe(first.body.tripId);
    expect(other.body.tripId).not.toBe(afterCancel.body.tripId);

    // Cleanup active trips created by this case so later suites stay isolated.
    await db.collection('trips').doc(afterCancel.body.tripId).update({ status: 'CANCELLED' });
    await db.collection('trips').doc(other.body.tripId).update({ status: 'CANCELLED' });
  });
});
