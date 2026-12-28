import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { sql } from '../src/db/postgres';
import { seedCompliantEliteDriver } from '../tests/fixtures/eliteDriver';
import { account, passenger } from './helpers';

const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const DEST = { address: 'Rosebank', latitude: -26.1467, longitude: 28.0436 };

function ok(res: request.Response, ...codes: number[]) {
  const allowed = codes.length ? codes : [200];
  if (!allowed.includes(res.status)) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 1500)}`);
  }
  return res.body;
}

async function driver(tag: string, overrides: Record<string, any> = {}) {
  const a = await account(tag);
  await seedCompliantEliteDriver(a.uid, { email: a.email, fullName: tag, status: 'ACTIVE', ...overrides });
  const now = Date.now();
  await db.collection('identity_challenges').doc(`ic-${a.uid}`).set({
    challengeId: `ic-${a.uid}`, driverUid: a.uid, status: 'VERIFIED', trigger: 'INTERVAL',
    createdAt: now, updatedAt: now, completedAt: now, dueAt: now + 600000,
  });
  return a;
}

async function online(d: { auth: Record<string, string> }) {
  return request(app)
    .post('/api/v1/driver/heartbeat')
    .set(d.auth)
    .send({ latitude: PICKUP.latitude + 0.002, longitude: PICKUP.longitude, isOnline: true, accuracyMeters: 8 });
}

async function book(p: { auth: Record<string, string> }, key: string) {
  const quote = ok(
    await request(app)
      .post('/api/v1/passenger/fare-quote')
      .set(p.auth)
      .send({ pickup: PICKUP, destination: DEST, distanceKm: 6, selectedCategory: 'standard' }),
    201
  );
  const fareQuoteId = quote.quoteId || quote.fareQuoteId || quote.id;
  const body = { pickupLocation: PICKUP, destination: DEST, fareQuoteId, rideCategory: 'standard', idempotencyKey: key, paymentMethod: 'CASH' };
  const trip = ok(await request(app).post('/api/v1/trips').set(p.auth).send(body), 201);
  return { tripId: (trip.tripId || trip.trip?.tripId || trip.id) as string, body, trip };
}

describe('PostgreSQL transport lifecycle', () => {
  it('runs a full passenger and driver trip', async () => {
    const p = await passenger('rider');
    const d = await driver('driverA');
    ok(await online(d));

    const nearby = ok(await request(app).get('/api/v1/passenger/nearby-drivers').query({ lat: PICKUP.latitude, lng: PICKUP.longitude }).set(p.auth));
    expect(JSON.stringify(nearby)).not.toContain(d.uid);

    const { tripId, body } = await book(p, 'idem-key-0001');
    expect(tripId).toBeTruthy();
    const replay = ok(await request(app).post('/api/v1/trips').set(p.auth).send(body), 200, 201);
    expect(replay.tripId || replay.trip?.tripId || replay.id).toBe(tripId);

    const offers = ok(await request(app).get('/api/v1/driver/offers').set(d.auth));
    if (!JSON.stringify(offers.offers).includes(tripId)) throw new Error(`no offer: ${JSON.stringify(offers).slice(0, 1500)}`);

    ok(await request(app).post(`/api/v1/trips/${tripId}/accept`).set(d.auth).send({}));
    const seen = ok(await request(app).get(`/api/v1/trips/${tripId}`).set(p.auth));
    expect(JSON.stringify(seen)).toContain('ACCEPTED');
    ok(await request(app).get(`/api/v1/passenger/trips/${tripId}/driver-card`).set(p.auth));

    ok(
      await request(app)
        .post(`/api/v1/trips/${tripId}/driver-location`)
        .set(d.auth)
        .send({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, accuracy: 5, clientTimestampMs: Date.now(), sequence: 1 })
    );
    ok(await request(app).post(`/api/v1/trips/${tripId}/arrive`).set(d.auth).send({}));

    const pinDoc = ok(await request(app).post('/api/v1/data/get').set(p.auth).send({ path: `trips/${tripId}/secure/pin` }));
    const pin = pinDoc.data?.pickupPin || pinDoc.doc?.data?.pickupPin;
    if (!pin) throw new Error(`no pin: ${JSON.stringify(pinDoc)}`);
    ok(await request(app).post('/api/v1/trips/verify-pin').set(d.auth).send({ tripId, pin }));
    expect((await db.collection('trips').doc(tripId).get()).data()?.status).toBe('IN_PROGRESS');

    ok(await request(app).post(`/api/v1/trips/${tripId}/complete`).set(d.auth).send({}));
    expect((await db.collection('trips').doc(tripId).get()).data()?.status).toBe('COMPLETED');
    ok(await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(d.auth).send({}));

    const history = ok(await request(app).get('/api/v1/passenger/trips').set(p.auth));
    expect(JSON.stringify(history)).toContain(tripId);
    const driverHistory = ok(
      await request(app)
        .post('/api/v1/data/query')
        .set(d.auth)
        .send({ collection: 'trips', where: [{ field: 'driverUid', op: '==', value: d.uid }], limit: 20 })
    );
    expect(JSON.stringify(driverHistory)).toContain(tripId);
    ok(await request(app).get('/api/v1/driver/earnings-dashboard').set(d.auth));

    const row = await sql('SELECT status FROM trips WHERE firestore_id = $1', [tripId]);
    expect(row.rows[0]?.status).toBe('COMPLETED');

    const stranger = await passenger('stranger');
    const denied = await request(app).get(`/api/v1/trips/${tripId}`).set(stranger.auth);
    expect([403, 404]).toContain(denied.status);

    ok(await request(app).post('/api/v1/driver/heartbeat').set(d.auth).send({ isOnline: false }));
  });

  it('allows only one driver to accept a booking', async () => {
    const p = await passenger('racer');
    const a = await driver('raceA');
    const b = await driver('raceB');
    ok(await online(a));
    ok(await online(b));
    const { tripId } = await book(p, 'idem-key-0002');
    const results = await Promise.all(
      [a, b].map((d) => request(app).post(`/api/v1/trips/${tripId}/accept`).set(d.auth).send({}))
    );
    const winners = results.filter((r) => r.status === 200);
    if (winners.length !== 1) throw new Error(results.map((r) => `${r.status} ${JSON.stringify(r.body)}`).join('\n'));
    const stored = (await db.collection('trips').doc(tripId).get()).data();
    expect([a.uid, b.uid]).toContain(stored?.driverUid);
    ok(await request(app).post(`/api/v1/trips/${tripId}/cancel`).set(p.auth).send({}));
    for (const d of [a, b]) ok(await request(app).post('/api/v1/driver/heartbeat').set(d.auth).send({ isOnline: false }));
  });

  it('blocks ineligible drivers from going online or accepting', async () => {
    const p = await passenger('safe');
    const d = await driver('expired', { licenceInfo: { expiryDate: '2020-01-01' } });
    const res = await online(d);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ONLINE_NOT_ELIGIBLE');
    const { tripId } = await book(p, 'idem-key-0003');
    const accept = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(d.auth).send({});
    expect(accept.status).toBeGreaterThanOrEqual(400);
    expect(accept.status).toBeLessThan(500);
    const backup = await request(app).post(`/api/v1/trips/${tripId}/backup`).set(d.auth).send({ backupDriverUid: 'someone-else' });
    expect(backup.status).toBe(403);
    ok(await request(app).post(`/api/v1/trips/${tripId}/cancel`).set(p.auth).send({}));
  });

  it('keeps projections consistent', async () => {
    const failures = await sql('SELECT * FROM projection_failures');
    expect(failures.rows).toEqual([]);
  });
});
