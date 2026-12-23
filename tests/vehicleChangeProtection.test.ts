/**
 * Vehicle-change protection (HTTP, emulator). A driver may not swap an approved vehicle for an ineligible or
 * unreviewed one: changes are requests, evaluated against the same policy, applied only by an Admin, and any change
 * that alters the vehicle's identity or capacity drops it back to "pending review" and forces the driver offline.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('vehicle change protection (HTTP, emulator)', () => {
  const run = `vcp${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const safetyUid = `${run}-safety`;
  let seq = 0;

  const ask = (uid: string, body: Record<string, unknown>) =>
    request(app).post('/api/v1/driver/vehicle-change-requests').set(auth(uid)).send(body);
  const decide = (id: string, body: Record<string, unknown>, as = adminUid) =>
    request(app).post(`/api/v1/driver/admin/vehicle-change-requests/${id}/decide`).set(auth(as)).send(body);
  const vehicle = async (uid: string) => ((await db.collection('users').doc(uid).get()).data() || {}).vehicleInfo || {};

  async function newDriver(vehicleOverrides: Record<string, unknown> = {}) {
    seq += 1;
    const uid = `${run}-d${seq}`;
    await seedCompliantEliteDriver(uid, {
      isOnline: true,
      vehicleInfo: {
        make: 'Toyota', model: 'Corolla', year: '2020', color: 'White', registrationNumber: `VCP ${seq} GP`,
        passengerCapacity: 5, vehicleClass: 'SMALL_CAR',
        vehicleApprovalStatus: 'APPROVED', eliteScanStatus: 'APPROVED',
        licenceDiscExpiryDate: '2035-01-01', licenceDiscReviewStatus: 'APPROVED', licenceDiscRequired: true,
        ...vehicleOverrides,
      },
    });
    return uid;
  }

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(safetyUid).set({ uid: safetyUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
  });

  it('a request does not touch the approved vehicle, and a second pending request is refused', async () => {
    const uid = await newDriver();
    const res = await ask(uid, { make: 'Toyota', model: 'Avanza', year: '2018', passengerCapacity: 7 });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PENDING');
    expect(res.body.requiresRecertification).toBe(true);
    const v = await vehicle(uid);
    expect(v).toMatchObject({ model: 'Corolla', vehicleApprovalStatus: 'APPROVED' });
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(true);
    const dup = await ask(uid, { color: 'Black' });
    expect(dup.status).toBe(409);
  });

  it('refuses a change into an ineligible vehicle at request time, with the reason', async () => {
    const uid = await newDriver();
    const quantum = await ask(uid, { make: 'Toyota', model: 'Quantum', year: '2019', passengerCapacity: 15 });
    expect(quantum.status).toBe(400);
    expect(String(quantum.body.error)).toMatch(/minibus|not eligible/i);
    const old = await ask(uid, { year: '2005' });
    expect(old.status).toBe(400);
    expect(String(old.body.error)).toMatch(/2006|minimum/i);
    expect((await vehicle(uid)).year).toBe('2020');
  });

  it('only a Driver can ask; only OPERATIONS/SUPER admins can decide', async () => {
    const uid = await newDriver();
    const pax = `${run}-pax`;
    await db.collection('users').doc(pax).set({ role: 'PASSENGER' });
    expect((await ask(pax, { color: 'Red' })).status).toBe(403);
    const r = (await ask(uid, { color: 'Red' })).body;
    expect((await decide(r.id, { decision: 'APPROVED' }, uid)).status).toBe(403);
    expect((await decide(r.id, { decision: 'APPROVED' }, safetyUid)).status).toBe(403);
  });

  it('a colour-only change keeps the vehicle approved and the driver online', async () => {
    const uid = await newDriver();
    const r = (await ask(uid, { color: 'Black' })).body;
    expect(r.requiresRecertification).toBe(false);
    expect((await decide(r.id, { decision: 'APPROVED' })).status).toBe(200);
    expect(await vehicle(uid)).toMatchObject({ color: 'Black', vehicleApprovalStatus: 'APPROVED', eliteScanStatus: 'APPROVED' });
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(true);
  });

  it('an identity/capacity change, once approved, drops to pending review, forces offline and clears stale class data', async () => {
    const uid = await newDriver();
    const r = (await ask(uid, { make: 'Toyota', model: 'Avanza', year: '2018', passengerCapacity: 7 })).body;
    const res = await decide(r.id, { decision: 'APPROVED', reason: 'Documents match' });
    expect(res.status).toBe(200);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.vehicleInfo).toMatchObject({
      model: 'Avanza', year: '2018', passengerCapacity: 7,
      vehicleApprovalStatus: 'PENDING_REVIEW', eliteScanStatus: 'INCOMPLETE_UPLOAD',
    });
    expect(user.isOnline).toBe(false);
    expect(user.onlineBlockedReasons).toEqual(expect.arrayContaining(['VEHICLE_PENDING', 'ELITE_SCAN_MISSING']));
    // The old "SMALL_CAR" class must not survive: it would contradict the new 7 seats.
    expect(user.vehicleInfo.vehicleClass).toBeUndefined();
    // The server re-evaluates the new vehicle immediately.
    expect(user.vehicleEligibility).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: 'SEVEN_SEATER' });
    const audit = await db.collection('admin_audit_logs').where('requestId', '==', r.id).get();
    expect(audit.docs.some((d) => d.data().action === 'VEHICLE_CHANGE_DECIDED' && d.data().requiresRecertification === true)).toBe(true);
  });

  it('re-checks the policy at approval time: a tampered / stale request into a minibus can never be applied', async () => {
    const uid = await newDriver();
    const r = (await ask(uid, { color: 'Green' })).body;
    // e.g. a request stored before the policy tightened, or edited directly in the database.
    await db.collection('vehicle_change_requests').doc(r.id).update({
      changes: { make: 'Toyota', model: 'Quantum', passengerCapacity: 15 }, requiresRecertification: true,
    });
    const res = await decide(r.id, { decision: 'APPROVED' });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/minibus|not eligible/i);
    expect(await vehicle(uid)).toMatchObject({ model: 'Corolla', vehicleApprovalStatus: 'APPROVED' });
    expect((await db.collection('vehicle_change_requests').doc(r.id).get()).data()!.status).toBe('PENDING');
  });

  it('rejection needs a reason, leaves the vehicle untouched, and a decided request cannot be decided again', async () => {
    const uid = await newDriver();
    const r = (await ask(uid, { model: 'Polo', year: '2019' })).body;
    expect((await decide(r.id, { decision: 'REJECTED' })).status).toBe(400);
    expect((await decide(r.id, { decision: 'REJECTED', reason: 'Documents do not match the vehicle' })).status).toBe(200);
    expect(await vehicle(uid)).toMatchObject({ model: 'Corolla', vehicleApprovalStatus: 'APPROVED' });
    const again = await decide(r.id, { decision: 'APPROVED' });
    expect(again.status).toBe(409);
  });

  it('a driver cannot write the approved vehicle directly: the change must go through the request', async () => {
    // Enforced by firestore.rules (vehicleInfo updates are API-only) and covered by the rules test suite;
    // here we prove the API gives a driver no other write path to those fields.
    const uid = await newDriver();
    for (const path of ['/api/v1/users/me', '/api/v1/driver/profile']) {
      const res = await request(app).patch(path).set(auth(uid)).send({ vehicleInfo: { model: 'Quantum', passengerCapacity: 15 } });
      expect([400, 403, 404, 405]).toContain(res.status);
    }
    expect((await vehicle(uid)).model).toBe('Corolla');
  });
});
