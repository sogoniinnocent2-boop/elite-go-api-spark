/**
 * Milestone 2 regression: GET /api/v1/trips/:tripId must return a sanitized trip
 * for the passenger / assigned driver (previously 404 — route missing).
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { hashPickupPin } from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

// Per-run ids: fixed ids keep active trips from earlier runs in the emulator and block new bookings.
const runId = Date.now();
const passenger = `get-trip-passenger-${runId}`;
const driver = `get-trip-driver-${runId}`;
const stranger = `get-trip-stranger-${runId}`;

describe('GET /api/v1/trips/:tripId', () => {
  beforeAll(async () => {
    await requireFirestoreEmulator('getTripById.test.ts');
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      fullName: 'GetTrip Passenger',
      email: 'get-trip-p@example.com',
    });
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      fullName: 'GetTrip Driver',
      email: 'get-trip-d@example.com',
    });
    await db.collection('users').doc(stranger).set({
      role: 'PASSENGER',
      fullName: 'GetTrip Stranger',
      email: 'get-trip-s@example.com',
    });
  });

  test('requires authentication', async () => {
    const res = await request(app).get('/api/v1/trips/any-trip');
    expect(res.status).toBe(401);
  });

  test('returns 404 for unknown trip', async () => {
    const res = await request(app)
      .get('/api/v1/trips/does-not-exist-m2')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(res.status).toBe(404);
  });

  test('passenger can read own trip; secrets stripped; stranger denied; driver after accept', async () => {
    const pickupLocation = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
    const destination = { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 };
    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation,
        destination,
        fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
        routeIsEstimated: false,
        idempotencyKey: `get-trip-${Date.now()}`,
      });

    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId as string;
    expect(tripId).toBeTruthy();
    expect(create.body.pickupPin).toMatch(/^\d{4}$/);

    // Ensure pin hash exists in Firestore (secret must never appear on GET).
    await db.collection('trips').doc(tripId).set(
      { pickupPinHash: hashPickupPin(create.body.pickupPin) },
      { merge: true }
    );

    const asPassenger = await request(app)
      .get(`/api/v1/trips/${tripId}`)
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(asPassenger.status).toBe(200);
    expect(asPassenger.body.tripId).toBe(tripId);
    expect(asPassenger.body.passengerUid).toBe(passenger);
    expect(asPassenger.body.status).toBeTruthy();
    expect(asPassenger.body.pickupPin).toBeUndefined();
    expect(asPassenger.body.pickupPinHash).toBeUndefined();
    expect(asPassenger.body.secure).toBeUndefined();

    const asStranger = await request(app)
      .get(`/api/v1/trips/${tripId}`)
      .set('Authorization', `Bearer mock-token-${stranger}`);
    expect(asStranger.status).toBe(403);

    const accept = await request(app)
      .post(`/api/v1/trips/${tripId}/accept`)
      .set('Authorization', `Bearer mock-token-${driver}`)
      .send({});
    expect(accept.status).toBe(200);

    const asDriver = await request(app)
      .get(`/api/v1/trips/${tripId}`)
      .set('Authorization', `Bearer mock-token-${driver}`);
    expect(asDriver.status).toBe(200);
    expect(asDriver.body.driverUid).toBe(driver);
    expect(asDriver.body.pickupPin).toBeUndefined();
    expect(asDriver.body.pickupPinHash).toBeUndefined();

    // Cancel so later suites are not blocked by an active trip.
    await request(app)
      .post(`/api/v1/trips/${tripId}/cancel`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ reasonCode: 'test-cleanup' });
  });
});
