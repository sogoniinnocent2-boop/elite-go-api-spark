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
import { setRoadRouteProviderForTests } from '../src/services/pricing/pricingRuntime';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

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

  test('POST /api/v1/trips/:id/edit requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips/trip1/edit').send({
      pickupLocation: { address: 'A', latitude: -26.1, longitude: 28.0 }
    });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/trips/:id/edit/resolve requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips/trip1/edit/resolve').send({
      decision: 'APPROVE'
    });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/trips/:id/fare-proposal requires authentication', async () => {
    const res = await request(app).post('/api/v1/trips/trip1/fare-proposal').send({
      proposedFareZar: 80
    });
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
  const otherDriver = 'driver-stage3-other';

  // Trip edits are re-priced on a verified road route only; a short fixed route keeps these
  // policy tests on the no-increase path (increases are covered in stage3TripEditRepricing.test.ts).
  beforeAll(() =>
    setRoadRouteProviderForTests(async () => ({ verifiedRoadRoute: true, distanceMeters: 1000, durationSeconds: 120 }))
  );
  afterAll(() => setRoadRouteProviderForTests(null));

  beforeAll(async () => {
    await requireFirestoreEmulator('tripLifecycle.test.ts');
    // Cancel any leftover active trips for all test accounts from previous runs
    // so that createTripRequest does not reject with FAILED_PRECONDITION.
    for (const uid of [passenger, 'other-passenger']) {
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
    }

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
    await seedCompliantEliteDriver(otherDriver, {
      isOnline: true,
      fullName: 'Stage3 Other Driver',
      email: 'd2@example.com'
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
  });

  test('create → accept → arrive → bad pin → good pin → complete', async () => {
    const pickupLocation = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
    const destination = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };
    const fareQuoteId = await mintHttpFareQuote(app, passenger, pickupLocation, destination);
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation,
        destination,
        fareQuoteId,
        routeIsEstimated: false,
        idempotencyKey: `stage3-${Date.now()}`
      });

    expect([200, 201]).toContain(create.status);
    expect(create.body.tripId).toBeTruthy();
    expect(create.body.pickupPin).toMatch(/^\d{4}$/);
    const tripId = create.body.tripId;
    const pin = create.body.pickupPin;
    const bookedFare = (await db.collection('trips').doc(tripId).get()).data()?.fareEstimate;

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

    // Same driver retry is soft-idempotent (M8): returns current ACCEPTED state, not 400.
    const sameDriverRetry = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(sameDriverRetry.status).toBe(200);
    expect(sameDriverRetry.body.status).toBe('ACCEPTED');
    expect(sameDriverRetry.body.replayed === true || sameDriverRetry.body.note).toBeTruthy();

    // A different driver must still be rejected — ownership is not weakened.
    const race = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${otherDriver}`)
      .send({});
    expect([400, 403, 409]).toContain(race.status);

    // Arrival is GPS-verified server-side: publish a fresh, accurate fix at pickup first.
    const ping = await request(app)
      .post(`/api/v1/trips/${tripId}/driver-location`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ latitude: -26.1077, longitude: 28.0568, accuracy: 10, clientTimestampMs: Date.now() });
    expect(ping.status).toBe(200);

    const arrive = await request(app)
      .post(`/api/v1/trips/${tripId}/arrive`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(arrive.status).toBe(200);
    expect(arrive.body.status).toBe('ARRIVED');
    expect(arrive.body.arrivalState).toBe('GPS_VERIFIED');

    const badPin = await request(app)
      .post('/api/v1/trips/verify-pin')
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ tripId, pin: '0000' });
    expect(badPin.status).toBe(400);
    expect(badPin.body.error ?? badPin.body.message).toMatch(/4 attempt\(s\) left/);
    const afterBadPin = await db.collection('trips').doc(tripId).get();
    expect(afterBadPin.data()?.pinAttempts).toBe(1);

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
    expect(complete.body.finalFare).toBe(bookedFare);
    expect(complete.body.currency).toBe('ZAR');

    const tripSnap = await db.collection('trips').doc(tripId).get();
    expect(tripSnap.data()).not.toHaveProperty('pickupPinHash');
    expect(tripSnap.data()).not.toHaveProperty('pickupPin');
    expect(tripSnap.data()?.pinAttempts).toBe(0);
    expect(tripSnap.data()?.receipt?.finalFare).toBe(bookedFare);
  });

  test('idempotency key returns same trip for owner and isolates other passengers', async () => {
    const key = `idemp-owner-${Date.now()}`;
    const pickupLocation = { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 };
    const destination = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
    const payload = {
      pickupLocation,
      destination,
      fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
      routeIsEstimated: false,
      idempotencyKey: key
    };

    const first = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send(payload);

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
    const afterCancelPayload = {
      ...payload,
      fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
    };
    const afterCancel = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send(afterCancelPayload);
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
      .send({
        ...payload,
        fareQuoteId: await mintHttpFareQuote(app, 'other-passenger', pickupLocation, destination),
      });
    expect([200, 201]).toContain(other.status);
    expect(other.body.tripId).not.toBe(first.body.tripId);
    expect(other.body.tripId).not.toBe(afterCancel.body.tripId);

    // Cleanup active trips created by this case so later suites stay isolated.
    await db.collection('trips').doc(afterCancel.body.tripId).update({ status: 'CANCELLED' });
    await db.collection('trips').doc(other.body.tripId).update({ status: 'CANCELLED' });
  });

  test('trip edit enforces owner-only and applies immediately before assignment', async () => {
    const pickupLocation = { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 };
    const destination = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation,
        destination,
        fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
        routeIsEstimated: false,
        idempotencyKey: `edit-preassign-${Date.now()}`
      });
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId;

    await db.collection('users').doc('other-passenger').set({
      role: 'PASSENGER',
      fullName: 'Other Passenger'
    }, { merge: true });

    const unauthorized = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', 'Bearer mock-token-other-passenger')
      .send({
        pickupLocation: { address: 'Unauthorized Pickup', latitude: -26.14, longitude: 28.05 }
      });
    expect(unauthorized.status).toBe(403);

    const ownerEdit = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        destination: { address: 'Melrose Arch', latitude: -26.1339, longitude: 28.0686 },
        reason: 'Need a different drop-off'
      });
    expect(ownerEdit.status).toBe(200);
    expect(ownerEdit.body.editStatus).toBe('APPLIED');
    expect(ownerEdit.body.requiresDriverApproval).toBe(false);

    const tripSnap = await db.collection('trips').doc(tripId).get();
    const tripData = tripSnap.data() || {};
    expect(tripData.destination?.address).toBe('Melrose Arch');
    expect(tripData.pendingEdit || null).toBeNull();

    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  test('trip edit requires assigned driver approval for material changes and resolves idempotently', async () => {
    const pickupLocation = { address: 'Sandton', latitude: -26.1076, longitude: 28.0567 };
    const destination = { address: 'Fourways', latitude: -26.0178, longitude: 28.0058 };
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation,
        destination,
        fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
        routeIsEstimated: false,
        idempotencyKey: `edit-assigned-${Date.now()}`
      });
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId;

    const accept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(accept.status).toBe(200);

    const edit = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        destination: { address: 'Midrand', latitude: -25.9992, longitude: 28.1263 },
        passengerCount: 2,
        reason: 'Picking up one more rider'
      });
    expect(edit.status).toBe(200);
    expect(edit.body.editStatus).toBe('PENDING_DRIVER_APPROVAL');
    expect(edit.body.requiresDriverApproval).toBe(true);
    expect(edit.body.editId).toBeTruthy();

    const wrongDriverResolve = await request(app)
      .post(`/api/v1/trips/${tripId}/edit/resolve`)
      .set('Authorization', `Bearer mock-token-${otherDriver}`)
      .send({ decision: 'APPROVE' });
    expect(wrongDriverResolve.status).toBe(403);

    const resolveApprove = await request(app)
      .post(`/api/v1/trips/${tripId}/edit/resolve`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ decision: 'APPROVE', note: 'Safe to proceed' });
    expect(resolveApprove.status).toBe(200);
    expect(resolveApprove.body.editStatus).toBe('APPROVED');

    const resolveDuplicate = await request(app)
      .post(`/api/v1/trips/${tripId}/edit/resolve`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({ decision: 'REJECT', note: 'Too late' });
    expect(resolveDuplicate.status).toBe(200);
    expect(resolveDuplicate.body.alreadyResolved).toBe(true);
    expect(resolveDuplicate.body.editStatus).toBe('APPROVED');

    const tripSnap = await db.collection('trips').doc(tripId).get();
    const tripData = tripSnap.data() || {};
    expect(tripData.destination?.address).toBe('Midrand');
    expect(tripData.passengerCount).toBe(2);
    expect(tripData.pendingEdit?.status).toBe('APPROVED');

    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  test('trip edit blocks conflicting pending edits and disallowed accepted-stage fields', async () => {
    const pickupLocation = { address: 'Bryanston', latitude: -26.055, longitude: 28.028 };
    const destination = { address: 'Sandton', latitude: -26.1076, longitude: 28.0567 };
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation,
        destination,
        fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
        routeIsEstimated: false,
        idempotencyKey: `edit-conflict-${Date.now()}`
      });
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId;

    const accept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(accept.status).toBe(200);

    const blockedFieldEdit = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        scheduledFor: Date.now() + 2 * 60 * 60 * 1000,
        reason: 'Attempt to move scheduled time post-accept'
      });
    expect(blockedFieldEdit.status).toBe(400);

    const firstPending = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        destination: { address: 'Rosebank', latitude: -26.145, longitude: 28.042 },
        reason: 'Need new destination'
      });
    expect(firstPending.status).toBe(200);
    expect(firstPending.body.editStatus).toBe('PENDING_DRIVER_APPROVAL');

    const secondPending = await request(app)
      .post(`/api/v1/trips/${tripId}/edit`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        destination: { address: 'Midrand', latitude: -25.9992, longitude: 28.1263 },
        reason: 'Conflicting change while first still pending'
      });
    expect(secondPending.status).toBe(400);

    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });
});
