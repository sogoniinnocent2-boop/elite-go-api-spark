// Mission 8 section 4.4 - simultaneous requests, executed against the Firestore emulator.
// Each test uses its own synthetic accounts (unique run prefix) and removes what it creates.
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { setRoadRouteProviderForTests } from '../src/services/pricing/pricingRuntime';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

const RUN = `m8cc${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const createdTrips: string[] = [];
const createdUsers: string[] = [];

const pickupLocation = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const destination = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };

async function body(passengerUid: string, extra: Record<string, unknown> = {}) {
  return {
    pickupLocation,
    destination,
    fareQuoteId: await mintHttpFareQuote(app, passengerUid, pickupLocation, destination),
    routeIsEstimated: false,
    ...extra,
  };
}

async function cancelActive(passengerUid: string) {
  const snap = await db.collection('trips').where('passengerUid', '==', passengerUid).get();
  for (const d of snap.docs) createdTrips.push(d.id);
}

describe('Mission 8 concurrency: Standard ride', () => {
  beforeAll(() =>
    setRoadRouteProviderForTests(async () => ({ verifiedRoadRoute: true, distanceMeters: 1000, durationSeconds: 120 }))
  );
  afterAll(() => setRoadRouteProviderForTests(null));

  afterAll(async () => {
    for (const id of new Set(createdTrips)) {
      try {
        const secure = await db.collection('trips').doc(id).collection('secure').get();
        await Promise.all(secure.docs.map((s) => s.ref.delete()));
        await db.collection('trips').doc(id).delete();
      } catch { /* best effort */ }
    }
    for (const uid of createdUsers) {
      await db.collection('users').doc(uid).delete().catch(() => {});
    }
  });

  test('two drivers accept the same request at the same moment: exactly one wins', async () => {
    const pax = `${RUN}-pax1`;
    const d1 = `${RUN}-drvA`;
    const d2 = `${RUN}-drvB`;
    createdUsers.push(pax, d1, d2);
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', fullName: 'M8 Pax', email: 'm8pax1@example.test' });
    await seedCompliantEliteDriver(d1, { isOnline: true, fullName: 'M8 Driver A', email: 'm8a@example.test' });
    await seedCompliantEliteDriver(d2, { isOnline: true, fullName: 'M8 Driver B', email: 'm8b@example.test' });

    const create = await request(app).post('/api/v1/trips').set(auth(pax)).send(await body(pax, { idempotencyKey: `${RUN}-k1` }));
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId as string;
    createdTrips.push(tripId);

    const [a, b] = await Promise.all([
      request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(d1)).send({}),
      request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(d2)).send({}),
    ]);
    const ok = [a, b].filter((r) => r.status === 200);
    const refused = [a, b].filter((r) => r.status !== 200);
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect([400, 403, 409]).toContain(refused[0].status);

    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(trip.status).toBe('ACCEPTED');
    expect([d1, d2]).toContain(trip.driverUid);
    // the response given to the winner names the winner
    const winnerUid = a.status === 200 ? d1 : d2;
    expect(trip.driverUid).toBe(winnerUid);
  });

  test('the same driver accepting twice at once is one assignment, both calls succeed', async () => {
    const pax = `${RUN}-pax2`;
    const d1 = `${RUN}-drvC`;
    createdUsers.push(pax, d1);
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', fullName: 'M8 Pax2', email: 'm8pax2@example.test' });
    await seedCompliantEliteDriver(d1, { isOnline: true, fullName: 'M8 Driver C', email: 'm8c@example.test' });
    const create = await request(app).post('/api/v1/trips').set(auth(pax)).send(await body(pax, { idempotencyKey: `${RUN}-k2` }));
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId as string;
    createdTrips.push(tripId);

    const [a, b] = await Promise.all([
      request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(d1)).send({}),
      request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(d1)).send({}),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(trip.driverUid).toBe(d1);
    expect(trip.status).toBe('ACCEPTED');
  });

  test('a double tap (same idempotency key, sent together) creates one trip', async () => {
    const pax = `${RUN}-pax3`;
    createdUsers.push(pax);
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', fullName: 'M8 Pax3', email: 'm8pax3@example.test' });
    const key = `${RUN}-k3`;
    const shared = await body(pax, { idempotencyKey: key });
    const [a, b, c] = await Promise.all([
      request(app).post('/api/v1/trips').set(auth(pax)).send(shared),
      request(app).post('/api/v1/trips').set(auth(pax)).send(shared),
      request(app).post('/api/v1/trips').set(auth(pax)).send(shared),
    ]);
    await cancelActive(pax);
    const trips = await db.collection('trips').where('passengerUid', '==', pax).get();
    // exactly one stored trip, and every successful response points at it
    expect(trips.size).toBe(1);
    const only = trips.docs[0].id;
    for (const r of [a, b, c]) {
      if ([200, 201].includes(r.status)) expect(r.body.tripId).toBe(only);
      else expect([409, 400]).toContain(r.status);
    }
  });

  test('two different keys sent together still give a passenger only one live trip', async () => {
    const pax = `${RUN}-pax4`;
    createdUsers.push(pax);
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', fullName: 'M8 Pax4', email: 'm8pax4@example.test' });
    const [a, b] = await Promise.all([
      request(app).post('/api/v1/trips').set(auth(pax)).send(await body(pax, { idempotencyKey: `${RUN}-k4a` })),
      request(app).post('/api/v1/trips').set(auth(pax)).send(await body(pax, { idempotencyKey: `${RUN}-k4b` })),
    ]);
    await cancelActive(pax);
    const live = (await db.collection('trips').where('passengerUid', '==', pax).get()).docs.filter((d) =>
      ['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(d.data().status))
    );
    expect(live.length).toBe(1);
    expect([a.status, b.status].filter((s) => s === 200 || s === 201)).toHaveLength(1);
  });
});
