/**
 * HTTP-level proof that the QR routes are wired, authenticated and role-scoped, and that
 * PIN and QR are interchangeable through the same public API.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const run = `qrh${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const DEST = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };

let ready = false;

async function seed(tag: string) {
  const passenger = `${run}-p-${tag}`;
  const driver = `${run}-d-${tag}`;
  const tripId = `${run}-t-${tag}`;
  await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'H P', status: 'ACTIVE' });
  await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'H D' });
  const now = Date.now();
  await db.collection('trips').doc(tripId).set({
    tripId, passengerUid: passenger, driverUid: driver, assignmentStatus: 'LIVE', acceptedAt: now,
    status: 'ACCEPTED', bookingType: 'NOW', pickupLocation: PICKUP, destination: DEST,
    fareEstimate: 150, pinAttempts: 0, createdAt: now, updatedAt: now,
  });
  await db.collection('trips').doc(tripId).collection('secure').doc('pin').set({ pickupPin: '7351', createdAt: now });
  return { passenger, driver, tripId };
}

describe('pickup QR over HTTP', () => {
  beforeAll(async () => {
    try {
      await Promise.race([
        db.collection('_health').doc('pickupQrHttp').set({ at: Date.now() }, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
      ]);
      ready = true;
    } catch {
      console.warn('[pickupQrHttp.test] Firestore emulator unavailable; cases skipped.');
    }
  });

  test('both endpoints require authentication', async () => {
    const a = await request(app).post('/api/v1/trips/verify-qr').send({ tripId: 't', token: 'x'.repeat(43) });
    const b = await request(app).post('/api/v1/trips/t1/pickup-qr').send({});
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
  });

  test('verify-qr validates the body', async () => {
    if (!ready) return;
    const res = await request(app).post('/api/v1/trips/verify-qr').set(auth(`${run}-nobody`)).send({ tripId: 't' });
    expect(res.status).toBe(400);
  });

  test('passenger obtains QR, driver scans it, trip starts; replay is 409', async () => {
    if (!ready) return;
    const { passenger, driver, tripId } = await seed('flow');
    const issued = await request(app).post(`/api/v1/trips/${tripId}/pickup-qr`).set(auth(passenger)).send({});
    expect(issued.status).toBe(200);
    expect(issued.headers['cache-control']).toBe('no-store');
    expect(issued.body.payload).toMatch(/^EGPQ1\./);
    expect(issued.body.ttlMs).toBeGreaterThan(0);
    expect(JSON.stringify(issued.body)).not.toContain(passenger);

    const scan = await request(app).post('/api/v1/trips/verify-qr').set(auth(driver)).send({ tripId, token: issued.body.payload });
    expect(scan.status).toBe(200);
    expect(scan.body).toMatchObject({ success: true, status: 'IN_PROGRESS', verificationMethod: 'QR' });

    const replay = await request(app).post('/api/v1/trips/verify-qr').set(auth(driver)).send({ tripId, token: issued.body.payload });
    expect(replay.status).toBe(409);
    expect(replay.body.code).toBe('QR_ALREADY_USED');
  });

  test('a driver can still use the PIN when QR is unavailable', async () => {
    if (!ready) return;
    const { driver, tripId } = await seed('pin');
    const res = await request(app).post('/api/v1/trips/verify-pin').set(auth(driver)).send({ tripId, pin: '7351' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('IN_PROGRESS');
  });

  test('a passenger cannot scan, and a driver cannot issue a QR', async () => {
    if (!ready) return;
    const { passenger, driver, tripId } = await seed('roles');
    const driverIssue = await request(app).post(`/api/v1/trips/${tripId}/pickup-qr`).set(auth(driver)).send({});
    expect([401, 403]).toContain(driverIssue.status);
    const issued = await request(app).post(`/api/v1/trips/${tripId}/pickup-qr`).set(auth(passenger)).send({});
    const passengerScan = await request(app).post('/api/v1/trips/verify-qr').set(auth(passenger)).send({ tripId, token: issued.body.payload });
    expect(passengerScan.status).toBe(403);
    expect(passengerScan.body.code).toBe('QR_WRONG_DRIVER');
    expect((await db.collection('trips').doc(tripId).get()).data()?.status).toBe('ACCEPTED');
  });

  test('another passenger cannot obtain a QR for someone else\'s booking', async () => {
    if (!ready) return;
    const a = await seed('own-a');
    const b = await seed('own-b');
    const res = await request(app).post(`/api/v1/trips/${a.tripId}/pickup-qr`).set(auth(b.passenger)).send({});
    expect(res.status).toBe(403);
  });
});
