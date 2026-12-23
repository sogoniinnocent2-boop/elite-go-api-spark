/**
 * Vehicle eligibility for Web/Android registration + the Admin review queue (HTTP, emulator).
 *
 * Proves, against the REAL routes/services:
 *  - the evaluate endpoint applies the Driver/Taxi matrix and returns user-presentable reasons,
 *  - a client cannot choose its own verdict (sync re-evaluates what is stored; smuggled flags are ignored),
 *  - uncertain vehicles open an Admin review entry, REJECTED vehicles can never be approved,
 *  - every Admin decision needs a reason and is written to an append-only history + audit log,
 *  - an Admin confirmation is void as soon as the vehicle changes,
 *  - a confirmation lets Elite Scan approve, but Elite Scan still refuses an unreviewed uncertain vehicle.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';
import { decideEliteScan } from '../src/services/eliteScanService';
import { adminConfirmedCurrentVehicle } from '../src/services/vehicleEligibilityReviewService';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('vehicle eligibility: registration evaluation, server sync, admin review (HTTP, emulator)', () => {
  const run = `vel${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const driverUid = `${run}-driver`;
  const passengerUid = `${run}-pax`;

  const evalVehicle = (uid: string, body: Record<string, unknown>) =>
    request(app).post('/api/v1/vehicle-eligibility/evaluate').set(auth(uid)).send(body);

  const base = { make: 'Toyota', model: 'Corolla', year: '2020', passengerCapacity: 5, bodyType: 'SEDAN' };

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
    await db.collection('users').doc(driverUid).set({ role: 'DRIVER', fullName: 'Vel Driver', email: `${driverUid}@example.com` });
    await db.collection('users').doc(passengerUid).set({ role: 'PASSENGER', fullName: 'Vel Pax' });
  });

  describe('policy + evaluate endpoint', () => {
    it('requires authentication', async () => {
      expect((await request(app).get('/api/v1/vehicle-eligibility/policy')).status).toBe(401);
      expect((await request(app).post('/api/v1/vehicle-eligibility/evaluate').send({ audience: 'DRIVER', ...base })).status).toBe(401);
    });

    it('publishes the Driver 2006 / Taxi 2010 floors and the category matrix', async () => {
      const res = await request(app).get('/api/v1/vehicle-eligibility/policy').set(auth(driverUid));
      expect(res.status).toBe(200);
      expect(res.body.minYear).toEqual({ DRIVER: 2006, TAXI: 2010 });
      expect(res.body.categories.MINIBUS).toMatchObject({ DRIVER: false, TAXI: true });
      expect(res.body.categories.SEVEN_SEATER).toMatchObject({ DRIVER: true, TAXI: true });
      expect(res.body.categories.SMALL_CAR).toMatchObject({ DRIVER: true, TAXI: false });
    });

    it('DRIVER: accepts the 2006 floor, small cars, 6- and 7-seaters', async () => {
      for (const [seats, cls] of [[5, 'SMALL_CAR'], [6, 'SIX_SEATER'], [7, 'SEVEN_SEATER']] as const) {
        const model = seats === 5 ? 'Corolla' : 'Unlisted Wagon';
        const res = await evalVehicle(driverUid, { audience: 'DRIVER', ...base, make: seats === 5 ? 'Toyota' : 'Acme', model, passengerCapacity: seats });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: cls });
      }
      const floor = await evalVehicle(driverUid, { audience: 'DRIVER', ...base, year: '2006' });
      expect(floor.body.outcome).toBe('ELIGIBLE');
    });

    it('DRIVER: rejects model year 2005 with the exact floor in the explanation', async () => {
      const res = await evalVehicle(driverUid, { audience: 'DRIVER', ...base, year: '2005' });
      expect(res.body.outcome).toBe('REJECTED');
      expect(res.body.code).toBe('VEHICLE_YEAR_BELOW_DRIVER_MIN');
      expect(res.body.message).toMatch(/2005/);
      expect(res.body.message).toMatch(/2006/);
    });

    it('DRIVER: rejects a Quantum / minibus, whether by model or by 15 seats', async () => {
      const q = await evalVehicle(driverUid, { audience: 'DRIVER', make: 'Toyota', model: 'Quantum', year: '2018', passengerCapacity: 15 });
      expect(q.body.outcome).toBe('REJECTED');
      expect(q.body.code).toBe('VEHICLE_MINIBUS_NOT_DRIVER');
      expect(q.body.message).toMatch(/Taxi/);
      const big = await evalVehicle(driverUid, { audience: 'DRIVER', make: 'Acme', model: 'Coach', year: '2018', passengerCapacity: 14 });
      expect(big.body.outcome).toBe('REJECTED');
      const declared = await evalVehicle(driverUid, { audience: 'DRIVER', make: 'Acme', model: 'Coach', year: '2018', passengerCapacity: 15, bodyType: 'MINIBUS' });
      expect(declared.body.outcome).toBe('REJECTED');
    });

    it('DRIVER: a minibus body type with only 5 seats is never auto-approved (manual review)', async () => {
      const res = await evalVehicle(driverUid, { audience: 'DRIVER', make: 'Acme', model: 'Hauler', year: '2018', passengerCapacity: 7, bodyType: 'MINIBUS' });
      expect(res.body.outcome).not.toBe('ELIGIBLE');
    });

    it('TAXI: accepts 6/7-seaters and Quantum minibus at the 2010 floor; rejects small cars and pre-2010', async () => {
      const six = await evalVehicle(driverUid, { audience: 'TAXI', make: 'Acme', model: 'Sixer', year: '2010', passengerCapacity: 6 });
      expect(six.body).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: 'SIX_SEATER' });
      const seven = await evalVehicle(driverUid, { audience: 'TAXI', make: 'Acme', model: 'Seven', year: '2015', passengerCapacity: 7 });
      expect(seven.body).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: 'SEVEN_SEATER' });
      const quantum = await evalVehicle(driverUid, { audience: 'TAXI', make: 'Toyota', model: 'Quantum', year: '2016', passengerCapacity: 15 });
      expect(quantum.body).toMatchObject({ outcome: 'ELIGIBLE', vehicleClass: 'MINIBUS' });
      const small = await evalVehicle(driverUid, { audience: 'TAXI', ...base });
      expect(small.body.outcome).toBe('REJECTED');
      expect(small.body.code).toBe('VEHICLE_SMALL_CAR_NOT_TAXI');
      const old = await evalVehicle(driverUid, { audience: 'TAXI', make: 'Toyota', model: 'Quantum', year: '2009', passengerCapacity: 15 });
      expect(old.body.outcome).toBe('REJECTED');
      expect(old.body.code).toBe('VEHICLE_YEAR_BELOW_TAXI_MIN');
      expect(old.body.minYear).toBe(2010);
    });

    it('validates shape: year, capacity, make/model, body type, audience', async () => {
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [{ audience: 'DRIVER', ...base, year: '20x6' }, /four-digit/],
        [{ audience: 'DRIVER', ...base, year: '' }, /four-digit/],
        [{ audience: 'DRIVER', ...base, passengerCapacity: 'five' }, /whole number/],
        [{ audience: 'DRIVER', ...base, passengerCapacity: 4.5 }, /whole number/],
        [{ audience: 'DRIVER', ...base, make: '' }, /make is required/],
        [{ audience: 'DRIVER', ...base, model: '   ' }, /model is required/],
        [{ audience: 'DRIVER', ...base, bodyType: 'SPACESHIP' }, /Body type must be one of/],
      ];
      for (const [body, re] of cases) {
        const res = await evalVehicle(driverUid, body);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VEHICLE_INPUT_INVALID');
        expect(res.body.error).toMatch(re);
      }
      const noCap = await evalVehicle(driverUid, { audience: 'DRIVER', make: 'Toyota', model: 'Corolla', year: '2020' });
      expect(noCap.status).toBe(400);
      const bad = await evalVehicle(driverUid, { audience: 'ADMIN', ...base });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('AUDIENCE_INVALID');
    });

    it('rejects impossible seat counts and ignores any client-supplied verdict / Admin-approval flag', async () => {
      const one = await evalVehicle(driverUid, { audience: 'DRIVER', ...base, passengerCapacity: 1 });
      expect(one.body.outcome).toBe('REJECTED');
      expect(one.body.code).toBe('VEHICLE_SEATS_INVALID');
      const smuggle = await evalVehicle(driverUid, {
        audience: 'TAXI', ...base, outcome: 'ELIGIBLE', adminApprovedTaxiCategory: true, taxiCategoryApproved: true, vehicleClass: 'MINIBUS',
      });
      expect(smuggle.body.outcome).not.toBe('ELIGIBLE');
    });

    it('is stateless: evaluating persists nothing', async () => {
      const uid = `${run}-stateless`;
      await db.collection('users').doc(uid).set({ role: 'DRIVER' });
      await evalVehicle(uid, { audience: 'DRIVER', ...base, year: '1999' });
      const after = (await db.collection('users').doc(uid).get()).data()!;
      expect(after.vehicleEligibility).toBeUndefined();
      expect((await db.collection('vehicle_eligibility_reviews').doc(uid).get()).exists).toBe(false);
    });
  });

  describe('server-side sync (the client cannot pick its own verdict)', () => {
    it('only a Driver with a stored vehicle can sync', async () => {
      expect((await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(passengerUid)).send({})).status).toBe(403);
      const none = await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(driverUid)).send({});
      expect(none.status).toBe(409);
      expect(none.body.code).toBe('NO_VEHICLE');
    });

    it('re-evaluates the STORED vehicle and ignores a body that claims eligibility', async () => {
      const uid = `${run}-old`;
      await db.collection('users').doc(uid).set({
        role: 'DRIVER',
        vehicleInfo: { make: 'Toyota', model: 'Corolla', year: '2003', color: 'Blue', registrationNumber: 'OLD 1 GP', passengerCapacity: 5 },
      });
      const res = await request(app)
        .post('/api/v1/vehicle-eligibility/sync')
        .set(auth(uid))
        .send({ outcome: 'ELIGIBLE', eligibility: { outcome: 'ELIGIBLE' }, adminConfirmed: true });
      expect(res.status).toBe(200);
      expect(res.body.eligibility.outcome).toBe('REJECTED');
      expect(res.body.eligibility.code).toBe('VEHICLE_YEAR_BELOW_DRIVER_MIN');
      expect(res.body.eligibility.adminConfirmed).toBe(false);
      const stored = (await db.collection('users').doc(uid).get()).data()!;
      expect(stored.vehicleEligibility.outcome).toBe('REJECTED');
    });

    it('opens exactly one review entry for an uncertain vehicle, idempotently', async () => {
      const uid = `${run}-uncertain`;
      await db.collection('users').doc(uid).set({
        role: 'DRIVER',
        vehicleInfo: { make: 'Toyota', model: 'Corolla', year: '2020', color: 'Blue', registrationNumber: 'UNC 1 GP', passengerCapacity: 7 },
      });
      const a = await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(uid)).send({});
      const b = await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(uid)).send({});
      expect(a.body.eligibility.outcome).toBe('MANUAL_REVIEW');
      expect(b.body.eligibility.outcome).toBe('MANUAL_REVIEW');
      const review = (await db.collection('vehicle_eligibility_reviews').doc(uid).get()).data()!;
      expect(review.status).toBe('PENDING');
      expect(review.reasonCodes).toContain('VEHICLE_SEATS_MISMATCH');
      const opened = (await db.collection('vehicle_eligibility_events').where('driverUid', '==', uid).get()).docs
        .map((d) => d.data()).filter((e) => e.type === 'REVIEW_OPENED');
      expect(opened).toHaveLength(1);
    });
  });

  describe('admin review queue, decisions, history and Elite Scan interaction', () => {
    const uncertainDriver = `${run}-adm1`;
    const rejectedDriver = `${run}-adm2`;
    const lyingDriver = `${run}-adm3`;
    const vehicle = (extra: Record<string, unknown> = {}) => ({
      make: 'Toyota', model: 'Corolla', year: '2020', color: 'White', registrationNumber: 'ADM 1 GP',
      passengerCapacity: 7, vehicleApprovalStatus: 'PENDING_REVIEW', eliteScanStatus: 'PENDING', ...extra,
    });

    beforeAll(async () => {
      for (const uid of [uncertainDriver, rejectedDriver, lyingDriver]) {
        await db.collection('users').doc(uid).set({ role: 'DRIVER', fullName: `Driver ${uid}`, vehicleInfo: vehicle({ registrationNumber: uid }) });
        await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(uid)).send({});
      }
      await db.collection('elite_scans').doc(`${uncertainDriver}-scan`).set({
        driverUid: uncertainDriver, reviewStatus: 'AWAITING_MANUAL_REVIEW', vehicleInfo: vehicle({ registrationNumber: uncertainDriver }),
        exteriorScore: 80, interiorScore: 82, detectedIssues: ['rear bumper scuff'], createdAt: Date.now(),
      });
    });

    it('queue is reviewers-only', async () => {
      expect((await request(app).get('/api/v1/admin/vehicle-eligibility/queue')).status).toBe(401);
      expect((await request(app).get('/api/v1/admin/vehicle-eligibility/queue').set(auth(driverUid))).status).toBe(403);
      expect((await request(app).post(`/api/v1/admin/vehicle-eligibility/driver/${uncertainDriver}/decide`).set(auth(passengerUid)).send({ decision: 'APPROVE', reason: 'trying to self-approve' })).status).toBe(403);
    });

    it('queue shows make/model/year/seats, the failure reasons and Elite Scan results', async () => {
      const res = await request(app).get('/api/v1/admin/vehicle-eligibility/queue?status=PENDING').set(auth(adminUid));
      expect(res.status).toBe(200);
      const item = res.body.items.find((i: any) => i.driverUid === uncertainDriver);
      expect(item).toBeTruthy();
      expect(item.vehicle).toMatchObject({ make: 'Toyota', model: 'Corolla', year: '2020', passengerCapacity: 7 });
      expect(item.evaluation.outcome).toBe('MANUAL_REVIEW');
      expect(item.evaluation.reasons.map((r: any) => r.code)).toContain('VEHICLE_SEATS_MISMATCH');
      expect(item.evaluation.vehicleClass).toBe('SEVEN_SEATER');
      expect(item.eliteScans[0]).toMatchObject({ reviewStatus: 'AWAITING_MANUAL_REVIEW', exteriorScore: 80, interiorScore: 82 });
      expect(item.eliteScans[0].detectedIssues).toContain('rear bumper scuff');
    });

    it('an uncertain vehicle cannot be approved by Elite Scan without Admin confirmation', async () => {
      await expect(
        decideEliteScan({ adminUid, scanId: `${uncertainDriver}-scan`, decision: 'APPROVED', exteriorScore: 80, interiorScore: 82, reason: 'looks fine to me' })
      ).rejects.toMatchObject({ status: 409, code: 'VEHICLE_MANUAL_REVIEW_REQUIRED' });
    });

    it('a decision needs a valid verb and a reason of at least 10 characters', async () => {
      const path = `/api/v1/admin/vehicle-eligibility/driver/${uncertainDriver}/decide`;
      const noReason = await request(app).post(path).set(auth(adminUid)).send({ decision: 'APPROVE', reason: 'ok' });
      expect(noReason.status).toBe(400);
      expect(noReason.body.code).toBe('REASON_REQUIRED');
      const badVerb = await request(app).post(path).set(auth(adminUid)).send({ decision: 'MAYBE', reason: 'a long enough reason' });
      expect(badVerb.status).toBe(400);
      expect(badVerb.body.code).toBe('BAD_DECISION');
    });

    it('a REJECTED outcome can never be approved, even when the Admin tries a correction that makes it worse', async () => {
      const path = `/api/v1/admin/vehicle-eligibility/driver/${uncertainDriver}/decide`;
      const res = await request(app).post(path).set(auth(adminUid)).send({
        decision: 'APPROVE', reason: 'Corrected on inspection to a 2003 car', corrections: { year: '2003', capacity: 5 },
      });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VEHICLE_YEAR_BELOW_DRIVER_MIN');
      const stored = (await db.collection('users').doc(uncertainDriver).get()).data()!;
      expect(stored.vehicleInfo.year).toBe('2020'); // nothing applied
      expect(stored.vehicleEligibility.adminConfirmed).toBe(false);
      const quantum = await request(app).post(path).set(auth(adminUid)).send({
        decision: 'APPROVE', reason: 'It is actually a 15 seater minibus', corrections: { capacity: 15 },
      });
      expect(quantum.status).toBe(422);
      expect(quantum.body.code).toBe('VEHICLE_MINIBUS_NOT_DRIVER');
    });

    it('approval with a documented correction clears the review, records history, audits, notifies — and still needs Elite Scan', async () => {
      const path = `/api/v1/admin/vehicle-eligibility/driver/${uncertainDriver}/decide`;
      const res = await request(app).post(path).set(auth(adminUid)).send({
        decision: 'APPROVE', reason: 'Checked the licence disc: 5-seat Corolla, declared 7 in error', corrections: { capacity: 5 },
      });
      expect(res.status).toBe(200);
      const user = (await db.collection('users').doc(uncertainDriver).get()).data()!;
      expect(user.vehicleInfo.passengerCapacity).toBe(5);
      expect(user.vehicleEligibility).toMatchObject({ adminConfirmed: true, code: 'ADMIN_APPROVED', outcome: 'ELIGIBLE' });
      // Eligibility is NOT vehicle approval.
      expect(user.vehicleInfo.vehicleApprovalStatus).toBe('PENDING_REVIEW');
      expect(user.vehicleInfo.eliteScanStatus).toBe('PENDING');
      expect((await db.collection('vehicle_eligibility_reviews').doc(uncertainDriver).get()).data()!.status).toBe('APPROVED');

      const history = await request(app).get(`/api/v1/admin/vehicle-eligibility/driver/${uncertainDriver}/history`).set(auth(adminUid));
      expect(history.status).toBe(200);
      const types = history.body.events.map((e: any) => e.type);
      expect(types).toEqual(expect.arrayContaining(['REVIEW_OPENED', 'APPROVAL_BLOCKED', 'ADMIN_APPROVED']));
      const approved = history.body.events.find((e: any) => e.type === 'ADMIN_APPROVED');
      expect(approved).toMatchObject({ actor: adminUid, corrections: { passengerCapacity: 5 } });
      expect(approved.before.passengerCapacity).toBe(7);
      expect(approved.reason).toMatch(/licence disc/);

      const audit = await db.collection('admin_audit_logs').where('targetId', '==', uncertainDriver).get();
      const audited = audit.docs.map((d) => JSON.stringify(d.data())).join('\n');
      expect(audited).toMatch(/VEHICLE_ELIGIBILITY_APPROVED/);
      const notes = await db.collection('user_notifications').doc(uncertainDriver).collection('items').get();
      expect(notes.docs.some((d) => d.data().type === 'VEHICLE_ELIGIBILITY_DECISION')).toBe(true);

      // A second decision on the same entry is refused.
      const again = await request(app).post(path).set(auth(adminUid)).send({ decision: 'REJECT', reason: 'changing my mind later' });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('NOT_AWAITING_REVIEW');
    });

    it('the confirmation lets Elite Scan proceed, and is void the moment the vehicle changes', async () => {
      const user = (await db.collection('users').doc(uncertainDriver).get()).data()!;
      expect(adminConfirmedCurrentVehicle(user)).toBe(true);
      expect(adminConfirmedCurrentVehicle({ ...user, vehicleInfo: { ...user.vehicleInfo, year: '2019' } })).toBe(false);
      expect(adminConfirmedCurrentVehicle({ ...user, vehicleInfo: { ...user.vehicleInfo, passengerCapacity: 7 } })).toBe(false);
      expect(adminConfirmedCurrentVehicle({ ...user, vehicleInfo: { ...user.vehicleInfo, model: 'Quantum' } })).toBe(false);
      // Re-sync after a vehicle change must NOT carry the old confirmation over.
      await db.collection('users').doc(uncertainDriver).update({ 'vehicleInfo.passengerCapacity': 7 });
      const resync = await request(app).post('/api/v1/vehicle-eligibility/sync').set(auth(uncertainDriver)).send({});
      expect(resync.body.eligibility.adminConfirmed).toBe(false);
      expect(resync.body.eligibility.outcome).toBe('MANUAL_REVIEW');
      expect((await db.collection('vehicle_eligibility_reviews').doc(uncertainDriver).get()).data()!.status).toBe('PENDING');
    });

    it('Admin rejection marks the vehicle REJECTED with the reason and blocks it from the queue', async () => {
      const path = `/api/v1/admin/vehicle-eligibility/driver/${rejectedDriver}/decide`;
      const res = await request(app).post(path).set(auth(adminUid)).send({
        decision: 'REJECT', reason: 'Vehicle is a converted panel van, not a passenger car',
      });
      expect(res.status).toBe(200);
      const user = (await db.collection('users').doc(rejectedDriver).get()).data()!;
      expect(user.vehicleInfo.vehicleApprovalStatus).toBe('REJECTED');
      expect(user.vehicleEligibility).toMatchObject({ outcome: 'REJECTED', code: 'ADMIN_REJECTED', adminConfirmed: false });
      expect(user.vehicleEligibility.message).toMatch(/panel van/);
      const pending = await request(app).get('/api/v1/admin/vehicle-eligibility/queue?status=PENDING').set(auth(adminUid));
      expect(pending.body.items.some((i: any) => i.driverUid === rejectedDriver)).toBe(false);
      const decided = await request(app).get('/api/v1/admin/vehicle-eligibility/queue?status=REJECTED').set(auth(adminUid));
      const row = decided.body.items.find((i: any) => i.driverUid === rejectedDriver);
      expect(row.decision).toMatchObject({ decision: 'REJECT', decidedBy: adminUid });
    });

    it('a driver cannot decide their own review or write the Admin-owned fields via the API', async () => {
      const self = await request(app)
        .post(`/api/v1/admin/vehicle-eligibility/driver/${lyingDriver}/decide`)
        .set(auth(lyingDriver))
        .send({ decision: 'APPROVE', reason: 'I approve my own vehicle' });
      expect(self.status).toBe(403);
      const stored = (await db.collection('users').doc(lyingDriver).get()).data()!;
      expect(stored.vehicleEligibility.adminConfirmed).toBe(false);
    });
  });
});
