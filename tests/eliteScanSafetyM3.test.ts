import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { decideEliteScan } from '../src/services/eliteScanService';
import {
  assertCanApproveWithCriticalFailures,
  resolveInspectionOutcome,
} from '../src/services/eliteScanSafety';
import {
  dailySafetyDeclarationEligibilityReason,
  submitDailySafetyDeclaration,
} from '../src/services/dailySafetyDeclarationService';
import { checkEliteDriverOnlineEligibility } from '../src/services/driverOnlineEligibility';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

describe('eliteScanSafety (pure)', () => {
  it('forces FAIL inspection outcome when critical failures are set', () => {
    expect(
      resolveInspectionOutcome({
        decision: 'CORRECTIONS_REQUESTED',
        criticalFailures: ['BRAKE_FAILURE'],
        approvedWithAuthorisedReinspection: false,
      })
    ).toBe('FAIL');
  });

  it('blocks APPROVED without reinspection audit when critical failures exist', () => {
    expect(() =>
      assertCanApproveWithCriticalFailures({
        decision: 'APPROVED',
        criticalFailures: ['UNSAFE_TYRES'],
        authorisedReinspectionId: null,
        reinspectionAuditReason: null,
      })
    ).toThrow(/authorisedReinspectionId/);
  });

  it('maps legacy decisions to PASS | CONDITIONAL | FAIL', () => {
    expect(
      resolveInspectionOutcome({
        decision: 'APPROVED',
        criticalFailures: [],
        approvedWithAuthorisedReinspection: false,
      })
    ).toBe('PASS');
    expect(
      resolveInspectionOutcome({
        decision: 'CORRECTIONS_REQUESTED',
        criticalFailures: [],
        approvedWithAuthorisedReinspection: false,
      })
    ).toBe('CONDITIONAL');
    expect(
      resolveInspectionOutcome({
        decision: 'REJECTED',
        criticalFailures: [],
        approvedWithAuthorisedReinspection: false,
      })
    ).toBe('FAIL');
  });
});

describe('daily safety declaration gate', () => {
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

  it('returns declaration status on online-eligibility and blocks without today attestation', async () => {
    const uid = `m3-decl-${Date.now().toString(36)}`;
    await seedCompliantEliteDriver(uid);
    await db
      .collection('users')
      .doc(uid)
      .collection('dailySafetyDeclarations')
      .listDocuments()
      .then((docs) => Promise.all(docs.map((d) => d.delete())));

    const check = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(check.status).toBe(200);
    expect(check.body.dailySafetyDeclaration).toMatchObject({ required: true, satisfied: false });
    expect(check.body.reasons.map((r: any) => r.code)).toContain('DAILY_SAFETY_DECLARATION_MISSING');

    await submitDailySafetyDeclaration(uid, {
      tyresSafe: true,
      brakesWorking: true,
      lightsWorking: true,
      seatbeltsWorking: true,
      noDangerousDamage: true,
      noMechanicalWarning: true,
    });

    const after = await checkEliteDriverOnlineEligibility(uid);
    expect(after.dailySafetyDeclaration?.satisfied).toBe(true);
    expect(after.reasons.map((r) => r.code)).not.toContain('DAILY_SAFETY_DECLARATION_MISSING');
  });

  it('accepts POST /driver/daily-safety-declaration when all checks are true', async () => {
    const uid = `m3-post-${Date.now().toString(36)}`;
    await seedCompliantEliteDriver(uid);
    await db
      .collection('users')
      .doc(uid)
      .collection('dailySafetyDeclarations')
      .listDocuments()
      .then((docs) => Promise.all(docs.map((d) => d.delete())));

    const res = await request(app)
      .post('/api/v1/driver/daily-safety-declaration')
      .set(auth(uid))
      .send({
        tyresSafe: true,
        brakesWorking: true,
        lightsWorking: true,
        seatbeltsWorking: true,
        noDangerousDamage: true,
        noMechanicalWarning: true,
      });
    expect(res.status).toBe(200);
    expect(res.body.satisfied).toBe(true);
    expect(dailySafetyDeclarationEligibilityReason(false, res.body.date)?.code).toBe(
      'DAILY_SAFETY_DECLARATION_MISSING'
    );
  });
});

describe('decideEliteScan critical failure block (emulator)', () => {
  const adminUid = `m3-admin-${Date.now().toString(36)}`;
  const driverUid = `m3-driver-${Date.now().toString(36)}`;
  const scanId = `m3-scan-${Date.now().toString(36)}`;

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({
      uid: adminUid,
      role: 'SAFETY_OFFICER',
      isActive: true,
      status: 'ACTIVE',
    });
    await db.collection('users').doc(driverUid).set({ role: 'DRIVER', verificationStatus: 'APPROVED' });
    await db.collection('elite_scans').doc(scanId).set({
      driverUid,
      reviewStatus: 'AWAITING_MANUAL_REVIEW',
      vehicleInfo: { registrationNumber: 'M3 TEST', make: 'Toyota', model: 'Corolla', year: '2019', passengerCapacity: 5 },
    });
  });

  it('rejects APPROVED when critical failures lack reinspection audit', async () => {
    await expect(
      decideEliteScan({
        adminUid,
        scanId,
        decision: 'APPROVED',
        exteriorScore: 80,
        interiorScore: 80,
        reason: 'Attempt approve with critical failure',
        criticalFailures: ['STRUCTURAL_DAMAGE'],
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('allows APPROVED with authorised reinspection audit entry', async () => {
    const reinspectionId = `${scanId}-re`;
    await db.collection('elite_scans').doc(reinspectionId).set({
      driverUid,
      reviewStatus: 'APPROVED',
    });
    const result = await decideEliteScan({
      adminUid,
      scanId,
      decision: 'APPROVED',
      exteriorScore: 82,
      interiorScore: 84,
      reason: 'Follow-up reinspection documented',
      criticalFailures: ['STRUCTURAL_DAMAGE'],
      authorisedReinspectionId: reinspectionId,
      reinspectionAuditReason: 'Structural repair verified on follow-up scan.',
    });
    expect(result.decision).toBe('APPROVED');
    const saved = (await db.collection('elite_scans').doc(scanId).get()).data()!;
    expect(saved.inspectionOutcome).toBe('PASS');
    expect(saved.authorisedReinspectionId).toBe(reinspectionId);
    expect(saved.criticalFailures).toEqual(['STRUCTURAL_DAMAGE']);
  });
});
