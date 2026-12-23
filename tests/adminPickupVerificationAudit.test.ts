/**
 * Admin pickup-verification audit desk (UPDATE 7 §6): real QR flow over HTTP, then the read-only Admin API.
 *  - role gate (passenger/driver/finance refused; operations/safety/support allowed);
 *  - rows come from real attempts (accepted + rejected), reasons are explained;
 *  - repeated suspicious scans flag the driver, without blocking anyone;
 *  - the QR token and its hash are never returned;
 *  - viewing is itself audited; the desk exposes no mutating route and never touches payments.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { resolveWindow, MAX_WINDOW_MS } from '../src/services/pickupVerificationAuditService';

jest.setTimeout(120_000);

const run = `pva${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const DEST = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };
const ADMIN = `${run}-ops`;
const SAFETY = `${run}-safety`;
const SUPPORT = `${run}-support`;
const FINANCE = `${run}-fin`;
const passenger = `${run}-p`;
const driver = `${run}-d`;
const intruder = `${run}-x`;
const tripId = `${run}-t`;
let issuedPayload = '';

beforeAll(async () => {
  for (const [uid, role] of [[ADMIN, 'OPERATIONS_ADMIN'], [SAFETY, 'SAFETY_OFFICER'], [SUPPORT, 'SUPPORT_AGENT'], [FINANCE, 'FINANCE_ADMIN']] as const) {
    await db.collection('admin_users').doc(uid).set({ role, isActive: true, status: 'ACTIVE', displayName: role });
  }
  await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Synthetic P', status: 'ACTIVE' });
  await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'Synthetic D' });
  await seedCompliantEliteDriver(intruder, { isOnline: true, fullName: 'Synthetic X' });
  const now = Date.now();
  await db.collection('trips').doc(tripId).set({
    tripId, passengerUid: passenger, driverUid: driver, assignmentStatus: 'LIVE', acceptedAt: now, status: 'ACCEPTED',
    bookingType: 'NOW', pickupLocation: PICKUP, destination: DEST, fareEstimate: 150, pinAttempts: 0, createdAt: now, updatedAt: now,
  });
  await db.collection('trips').doc(tripId).collection('secure').doc('pin').set({ pickupPin: '7351', createdAt: now });

  const issued = await request(app).post(`/api/v1/trips/${tripId}/pickup-qr`).set(auth(passenger)).send({});
  expect(issued.status).toBe(200);
  issuedPayload = issued.body.payload;
  // 3 scans by someone who is not the assigned driver (valid-shaped token) -> WRONG_DRIVER, suspicious
  for (let i = 0; i < 3; i++) {
    const r = await request(app).post('/api/v1/trips/verify-qr').set(auth(intruder)).send({ tripId, token: issuedPayload });
    expect(r.status).toBe(403);
  }
  // wrong token by the assigned driver -> TOKEN_MISMATCH, then the real scan succeeds
  const bad = await request(app).post('/api/v1/trips/verify-qr').set(auth(driver)).send({ tripId, token: 'EGPQ1.' + 'A'.repeat(43) });
  expect(bad.status).toBe(400);
  const ok = await request(app).post('/api/v1/trips/verify-qr').set(auth(driver)).send({ tripId, token: issuedPayload });
  expect(ok.status).toBe(200);
});

afterAll(async () => {
  const del = async (q: FirebaseFirestore.Query) => (await q.get()).docs.forEach((d) => void d.ref.delete());
  await del(db.collection('pickupVerificationAudit').where('tripId', '==', tripId));
  await del(db.collection('admin_audit_logs').where('adminUid', 'in', [ADMIN, SAFETY, SUPPORT]));
});

describe('role gate', () => {
  it('requires authentication', async () => {
    expect((await request(app).get('/api/v1/admin/pickup-verification')).status).toBe(401);
  });
  it('refuses a passenger, a driver and a finance admin', async () => {
    for (const uid of [passenger, driver, FINANCE]) {
      const res = await request(app).get('/api/v1/admin/pickup-verification').set(auth(uid));
      expect([401, 403]).toContain(res.status);
    }
  });
  it('allows operations, safety and support', async () => {
    for (const uid of [ADMIN, SAFETY, SUPPORT]) {
      const res = await request(app).get('/api/v1/admin/pickup-verification').set(auth(uid));
      expect(res.status).toBe(200);
    }
  });
});

describe('audit content', () => {
  it('lists accepted and rejected attempts for the trip with explained reasons', async () => {
    const res = await request(app).get('/api/v1/admin/pickup-verification').set(auth(ADMIN)).query({ tripId });
    expect(res.status).toBe(200);
    expect(res.body.summary.attempts).toBe(5);
    expect(res.body.summary.success).toBe(1);
    expect(res.body.summary.rejected).toBe(4);
    expect(res.body.summary.byReason.WRONG_DRIVER).toBe(3);
    expect(res.body.summary.byReason.TOKEN_MISMATCH).toBe(1);
    expect(res.body.rows).toHaveLength(5);
    expect(res.body.note).toMatch(/not a payment confirmation/i);
  });

  it('flags the intruder driver without blocking anyone', async () => {
    const res = await request(app).get('/api/v1/admin/pickup-verification').set(auth(SAFETY)).query({ driverUid: intruder });
    expect(res.status).toBe(200);
    expect(res.body.summary.flaggedDrivers.map((d: any) => d.driverUid)).toContain(intruder);
    const stillOnline = (await db.collection('users').doc(intruder).get()).data();
    expect(stillOnline?.isOnline).toBe(true);
  });

  it('filters by result and pages with an offset', async () => {
    const rejected = await request(app).get('/api/v1/admin/pickup-verification').set(auth(ADMIN)).query({ tripId, result: 'REJECTED', limit: 2 });
    expect(rejected.body.total).toBe(4);
    expect(rejected.body.rows).toHaveLength(2);
    expect(rejected.body.hasMore).toBe(true);
    const page2 = await request(app).get('/api/v1/admin/pickup-verification').set(auth(ADMIN)).query({ tripId, result: 'REJECTED', limit: 2, offset: 2 });
    expect(page2.body.rows).toHaveLength(2);
    const ids = new Set([...rejected.body.rows, ...page2.body.rows].map((r: any) => r.id));
    expect(ids.size).toBe(4);
  });

  it('shows how the booking was verified, per trip', async () => {
    const res = await request(app).get(`/api/v1/admin/pickup-verification/trip/${tripId}`).set(auth(SUPPORT));
    expect(res.status).toBe(200);
    expect(res.body.trip.pickupVerificationMethod).toBe('QR');
    expect(res.body.attempts).toHaveLength(5);
    expect(res.body.attempts[res.body.attempts.length - 1].result).toBe('SUCCESS');
  });

  it('never returns the QR token or its hash', async () => {
    const credential = (await db.collection('trips').doc(tripId).collection('secure').doc('pickupQr').get()).data() as any;
    expect(credential.tokenHash).toBeTruthy();
    const bodies = [
      (await request(app).get('/api/v1/admin/pickup-verification').set(auth(ADMIN)).query({ tripId })).text,
      (await request(app).get(`/api/v1/admin/pickup-verification/trip/${tripId}`).set(auth(ADMIN))).text,
    ].join('\n');
    expect(bodies).not.toContain(credential.tokenHash);
    expect(bodies).not.toContain(issuedPayload);
    expect(bodies).not.toContain(issuedPayload.replace('EGPQ1.', ''));
    expect(bodies).not.toMatch(/tokenHash/);
  });

  it('records that the audit was viewed', async () => {
    const logs = await db.collection('admin_audit_logs').where('adminUid', '==', ADMIN).get();
    expect(logs.docs.some((d) => d.data().action === 'PICKUP_AUDIT_VIEW')).toBe(true);
  });

  it('exposes no mutating route', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await (request(app) as any)[method]('/api/v1/admin/pickup-verification').set(auth(ADMIN)).send({});
      expect([404, 405]).toContain(res.status);
    }
  });

  it('does not touch payment state', async () => {
    const trip = (await db.collection('trips').doc(tripId).get()).data() as any;
    expect(trip.paymentStatus).toBeUndefined();
    expect(trip.paidAt).toBeUndefined();
  });
});

describe('input safety', () => {
  it('rejects a range longer than 31 days and an unknown result', async () => {
    expect(() => resolveWindow({ fromMs: 1, toMs: 1 + MAX_WINDOW_MS + 1 })).toThrow(/31 days/);
    const res = await request(app).get('/api/v1/admin/pickup-verification').set(auth(ADMIN)).query({ result: 'MAYBE' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_RESULT');
  });
  it('404s an unknown trip', async () => {
    const res = await request(app).get('/api/v1/admin/pickup-verification/trip/does-not-exist').set(auth(ADMIN));
    expect(res.status).toBe(404);
  });
});
