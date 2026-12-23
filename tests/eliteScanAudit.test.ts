/**
 * Elite Scan audit (HTTP, emulator). Real routes, real services, no mocks of the decision logic.
 *
 * What an Elite Scan IS in this codebase: a driver submits photos; an authorised Admin inspects and decides.
 * There is NO OCR engine anywhere in the stack (no ML Kit / Tesseract dependency or code), so OCR accuracy is
 * NOT tested here and must not be claimed. What IS enforced and tested:
 *  - only authorised Admins can decide, every decision needs a reason, approval needs scores over the thresholds,
 *  - a high score or any inspection result can never approve a vehicle the policy REJECTS,
 *  - an uncertain vehicle needs an explicit Admin attestation,
 *  - a driver cannot influence the verdict by writing vehicle facts into their own scan document,
 *  - every decision is audited and the driver is notified.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('Elite Scan audit (HTTP, emulator)', () => {
  const run = `esa${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const viewerUid = `${run}-viewer`;
  const pass = { exteriorScore: 80, interiorScore: 90 };
  let seq = 0;

  const decide = (scanId: string, body: Record<string, unknown>, as = adminUid) =>
    request(app).post(`/api/v1/admin/elite-scan/${scanId}/decide`).set(auth(as)).send(body);

  /** Seeds a driver (or taxi driver) with a profile vehicle, and one SUBMITTED scan owned by them. */
  async function seed(opts: {
    role?: string;
    vehicle: Record<string, unknown>;
    scan?: Record<string, unknown>;
    userExtra?: Record<string, unknown>;
  }) {
    seq += 1;
    const driverUid = `${run}-d${seq}`;
    const scanId = `${run}-s${seq}`;
    await db.collection('users').doc(driverUid).set({
      role: opts.role ?? 'DRIVER',
      fullName: 'Scan Driver',
      email: `${driverUid}@example.com`,
      vehicleInfo: { vehicleApprovalStatus: 'PENDING_REVIEW', eliteScanStatus: 'PENDING', ...opts.vehicle },
      ...(opts.userExtra ?? {}),
    });
    await db.collection('elite_scans').doc(scanId).set({
      scanId,
      driverUid,
      reviewStatus: 'AWAITING_MANUAL_REVIEW',
      photos: { front: 'x' },
      createdAt: new Date(),
      ...(opts.scan ?? {}),
    });
    return { driverUid, scanId };
  }
  const userVehicle = async (uid: string) => ((await db.collection('users').doc(uid).get()).data() || {}).vehicleInfo || {};
  const auditCount = async (scanId: string) =>
    (await db.collection('admin_audit_logs').where('targetId', '==', scanId).get()).size;

  const sevenSeater = { make: 'Acme', model: 'Unlisted Wagon', year: '2018', passengerCapacity: 7, registrationNumber: 'ES 01 GP' };

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(viewerUid).set({ uid: viewerUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
  });

  describe('who may decide and what a decision needs', () => {
    it('needs authentication and an authorised admin role', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      expect((await request(app).post(`/api/v1/admin/elite-scan/${scanId}/decide`).send({ decision: 'APPROVED' })).status).toBe(401);
      expect((await decide(scanId, { decision: 'APPROVED', reason: 'ok', ...pass }, driverUid)).status).toBe(403);
      expect((await decide(scanId, { decision: 'APPROVED', reason: 'ok', ...pass }, viewerUid)).status).toBe(403);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).toBe('PENDING_REVIEW');
    });

    it('refuses an unknown decision, a missing reason, missing scores and sub-threshold scores', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      expect((await decide(scanId, { decision: 'MAYBE', reason: 'x' })).status).toBe(400);
      expect((await decide(scanId, { decision: 'APPROVED', ...pass, reason: '   ' })).status).toBe(400);
      expect((await decide(scanId, { decision: 'APPROVED', reason: 'looks fine' })).status).toBe(400);
      const low = await decide(scanId, { decision: 'APPROVED', reason: 'looks fine', exteriorScore: 40, interiorScore: 90 });
      expect(low.status).toBe(400);
      expect(String(low.body.error)).toMatch(/threshold/i);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).toBe('PENDING_REVIEW');
    });

    it('404s for a scan that does not exist', async () => {
      expect((await decide(`${run}-nope`, { decision: 'REJECTED', reason: 'no such scan' })).status).toBe(404);
    });
  });

  describe('a score is never approval: the vehicle policy still applies', () => {
    it('Driver: a 2005 vehicle is refused even with perfect scores, and stays unapproved', async () => {
      const { scanId, driverUid } = await seed({ vehicle: { ...sevenSeater, year: '2005' } });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'perfect scan', exteriorScore: 100, interiorScore: 100 });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toMatch(/2006|minimum/i);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');
      expect((await db.collection('elite_scans').doc(scanId).get()).data()!.reviewStatus).toBe('AWAITING_MANUAL_REVIEW');
    });

    it('Driver: a Quantum / minibus is refused and an Admin attestation cannot override a REJECTED verdict', async () => {
      const { scanId, driverUid } = await seed({
        vehicle: { make: 'Toyota', model: 'Quantum', year: '2019', passengerCapacity: 9, registrationNumber: 'ES 02 GP' },
      });
      for (const extra of [{}, { confirmManualReview: true }]) {
        const res = await decide(scanId, { decision: 'APPROVED', reason: 'inspected and fine', ...pass, ...extra });
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toMatch(/minibus|not eligible/i);
      }
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');
    });

    it('Driver: an eligible 7-seater is approved, renewal date set, audited and the driver notified', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      const before = await auditCount(scanId);
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'Inspected, clean and roadworthy', ...pass });
      expect(res.status).toBe(200);
      const v = await userVehicle(driverUid);
      expect(v.vehicleApprovalStatus).toBe('APPROVED');
      expect(v.eliteScanStatus).toBe('APPROVED');
      expect(v.vehicleClass).toBe('SEVEN_SEATER');
      expect(v.eliteScanExpiresAt).toBeGreaterThan(Date.now() + 300 * 24 * 3600 * 1000);
      const scan = (await db.collection('elite_scans').doc(scanId).get()).data()!;
      expect(scan).toMatchObject({ reviewStatus: 'APPROVED', decidedBy: adminUid, vehicleMatrixChecked: true });
      expect(await auditCount(scanId)).toBeGreaterThan(before);
      const notes = await db.collection('user_notifications').doc(driverUid).collection('items').get();
      expect(notes.docs.some((d) => d.data().decision === 'APPROVED')).toBe(true);
    });

    it('Taxi: a small car is refused; a Quantum is accepted', async () => {
      const small = await seed({
        role: 'TAXI_DRIVER',
        vehicle: { make: 'Toyota', model: 'Corolla', year: '2020', passengerCapacity: 5, registrationNumber: 'ES 03 GP' },
      });
      const r1 = await decide(small.scanId, { decision: 'APPROVED', reason: 'scan fine', ...pass });
      expect(r1.status).toBe(400);
      expect(String(r1.body.error)).toMatch(/taxi/i);

      const quantum = await seed({
        role: 'TAXI_DRIVER',
        vehicle: { make: 'Toyota', model: 'Quantum', year: '2015', passengerCapacity: 9, registrationNumber: 'ES 04 GP' },
      });
      const r2 = await decide(quantum.scanId, { decision: 'APPROVED', reason: 'minibus inspected fine', ...pass });
      expect(r2.status).toBe(200);
      expect((await userVehicle(quantum.driverUid)).vehicleClass).toBe('MINIBUS');
    });

    it('Taxi: a 2009 minibus is below the 2010 floor and is refused', async () => {
      const { scanId } = await seed({
        role: 'TAXI_DRIVER',
        vehicle: { make: 'Toyota', model: 'Quantum', year: '2009', passengerCapacity: 9, registrationNumber: 'ES 05 GP' },
      });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'scan fine', ...pass });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toMatch(/2010|minimum/i);
    });
  });

  describe('uncertain vehicles need an explicit Admin attestation', () => {
    const uncertain = { make: 'Acme', model: 'Unlisted Wagon', year: '2018', registrationNumber: 'ES 06 GP' }; // no seat count

    it('refuses with 409 until the Admin confirms manual review, then records that it was confirmed', async () => {
      const { scanId, driverUid } = await seed({ vehicle: uncertain });
      const refused = await decide(scanId, { decision: 'APPROVED', reason: 'visually checked', ...pass });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('VEHICLE_MANUAL_REVIEW_REQUIRED');
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');

      // The seat count is still unknown after attestation: the Admin supplies it via the scan, never the driver.
      const ok = await decide(scanId, { decision: 'APPROVED', reason: 'visually checked', confirmManualReview: true, ...pass });
      expect(ok.status).toBe(200);
      const scan = (await db.collection('elite_scans').doc(scanId).get()).data()!;
      expect(scan.vehicleMatrixOutcome).toBe('MANUAL_REVIEW');
      expect(scan.vehicleMatrixManualReviewConfirmed).toBe(true);
      expect((scan.vehicleMatrixManualReviewReasons || []).length).toBeGreaterThan(0);
    });

    it('only a boolean true counts as the attestation (truthy strings do not)', async () => {
      const { scanId } = await seed({ vehicle: uncertain });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'visually checked', confirmManualReview: 'true', ...pass });
      expect(res.status).toBe(409);
    });
  });

  describe('a driver cannot steer the verdict through their own scan document', () => {
    it('ignores vehicle facts the driver wrote into the scan when they contradict the profile (Quantum disguised as a Corolla)', async () => {
      const { scanId, driverUid } = await seed({
        vehicle: { make: 'Toyota', model: 'Quantum', year: '2019', passengerCapacity: 9, registrationNumber: 'ES 07 GP' },
        scan: {
          // Everything below is client-controlled: Firestore rules only require scanId/driverUid/reviewStatus/photos.
          vehicleInfo: { make: 'Toyota', model: 'Corolla', year: '2020', passengerCapacity: 5 },
          seatCapacity: 5,
          vehicleClass: 'SMALL_CAR',
          vehicleYear: 2020,
        },
      });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'looked like a Corolla', ...pass });
      expect([400, 409]).toContain(res.status);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');
    });

    it('ignores a year the driver wrote into the scan when the profile year is below the floor', async () => {
      const { scanId, driverUid } = await seed({
        vehicle: { ...sevenSeater, year: '2005' },
        scan: { vehicleYear: 2021, vehicleInfo: { year: '2021' } },
      });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'new car apparently', ...pass });
      expect([400, 409]).toContain(res.status);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');
    });
  });

  describe('scan claims that contradict the profile are surfaced, and the profile decides', () => {
    it('approves on the profile facts and records the contradiction for the audit trail', async () => {
      const { scanId, driverUid } = await seed({
        vehicle: sevenSeater,
        scan: { seatCapacity: 5, vehicleYear: 2021 },
      });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'profile and inspection agree', ...pass });
      expect(res.status).toBe(200);
      const scan = (await db.collection('elite_scans').doc(scanId).get()).data()!;
      expect(scan.vehicleClass).toBe('SEVEN_SEATER'); // from the profile (7 seats), not the claimed 5
      const fields = (scan.vehicleScanConflicts || []).map((c: any) => c.field).sort();
      expect(fields).toEqual(['seats', 'year']);
      expect((await userVehicle(driverUid)).vehicleClass).toBe('SEVEN_SEATER');
    });

    it('lets the scan fill a fact the profile lacks (it is still only a claim for the Admin to confirm)', async () => {
      const { scanId } = await seed({
        vehicle: { make: 'Acme', model: 'Unlisted Wagon', year: '2018', registrationNumber: 'ES 08 GP' },
        scan: { seatCapacity: 7 },
      });
      const res = await decide(scanId, { decision: 'APPROVED', reason: 'seats counted by inspector', ...pass });
      expect(res.status).toBe(200);
      expect(((await db.collection('elite_scans').doc(scanId).get()).data()!).vehicleClass).toBe('SEVEN_SEATER');
    });
  });

  describe('rejection and corrections', () => {
    it('REJECTED marks the vehicle rejected, notifies the driver and is audited', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      const before = await auditCount(scanId);
      const res = await decide(scanId, { decision: 'REJECTED', reason: 'Windscreen cracked across the driver view' });
      expect(res.status).toBe(200);
      const v = await userVehicle(driverUid);
      expect(v.vehicleApprovalStatus).toBe('REJECTED');
      expect(v.eliteScanStatus).toBe('REJECTED');
      expect(await auditCount(scanId)).toBeGreaterThan(before);
    });

    it('CORRECTIONS_REQUESTED keeps the vehicle unapproved and carries the instructions to the driver', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      const res = await decide(scanId, {
        decision: 'CORRECTIONS_REQUESTED',
        reason: 'Photos unclear',
        correctionInstructions: 'Retake the rear photo with the number plate visible',
      });
      expect(res.status).toBe(200);
      const v = await userVehicle(driverUid);
      expect(v.vehicleApprovalStatus).not.toBe('APPROVED');
      expect(v.eliteScanStatus).toBe('CORRECTIONS_REQUESTED');
      const notes = await db.collection('user_notifications').doc(driverUid).collection('items').get();
      expect(notes.docs.some((d) => String(d.data().body).includes('number plate'))).toBe(true);
    });

    it('a critical safety failure blocks approval unless an approved reinspection is authorised', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      const res = await decide(scanId, {
        decision: 'APPROVED', reason: 'otherwise good', ...pass, criticalFailures: ['BRAKE_FAILURE'],
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).not.toBe('APPROVED');
    });
  });

  describe('changing the vehicle after approval', () => {
    it('re-deciding is allowed only through an audited decision that records the previous status', async () => {
      const { scanId, driverUid } = await seed({ vehicle: sevenSeater });
      expect((await decide(scanId, { decision: 'APPROVED', reason: 'first inspection ok', ...pass })).status).toBe(200);
      const res = await decide(scanId, { decision: 'REJECTED', reason: 'Fraud report: plate does not match the disc' });
      expect(res.status).toBe(200);
      const scan = (await db.collection('elite_scans').doc(scanId).get()).data()!;
      expect(scan.previousStatus).toBe('APPROVED');
      expect((await userVehicle(driverUid)).vehicleApprovalStatus).toBe('REJECTED');
    });
  });
});

import { mergeVehicleFactsProfileAuthoritative } from '../src/services/eliteScanService';

describe('mergeVehicleFactsProfileAuthoritative (pure)', () => {
  it('profile wins every fact group it holds, including aliased seat keys', () => {
    const { vehicleInfo, conflicts } = mergeVehicleFactsProfileAuthoritative(
      { make: 'Toyota', model: 'Quantum', year: '2019', passengerCapacity: 9 },
      { make: 'Toyota', model: 'Corolla', year: 2020, seatCapacity: 5, vehicleClass: 'SMALL_CAR' }
    );
    expect(vehicleInfo.model).toBe('Quantum');
    expect(vehicleInfo.year).toBe('2019');
    expect(vehicleInfo.passengerCapacity).toBe(9);
    expect(vehicleInfo.seatCapacity).toBeUndefined(); // scan alias must not win the evaluator's key precedence
    expect(vehicleInfo.vehicleClass).toBe('SMALL_CAR'); // profile has no class at all, so the claim fills the gap
    expect(conflicts.map((c) => c.field).sort()).toEqual(['model', 'seats', 'year']);
  });

  it('empty profile values do not mask a scan claim, and equal values are not conflicts', () => {
    const { vehicleInfo, conflicts } = mergeVehicleFactsProfileAuthoritative(
      { make: 'Toyota', year: '', model: 'Corolla' },
      { year: '2020', model: ' corolla ' }
    );
    expect(vehicleInfo.year).toBe('2020');
    expect(conflicts).toEqual([]);
  });
});
