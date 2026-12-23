/**
 * Mission 9: Admin driver approve/reject uses compare-and-set so two Admins cannot
 * silently overwrite each other. Emulator only.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

jest.setTimeout(120_000);

describe('Admin driver approve/reject compare-and-set', () => {
  const run = `cas${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const opsA = `${run}-opsA`;
  const opsB = `${run}-opsB`;
  const driverUid = `${run}-drv`;
  const cleanup: string[] = [];

  beforeAll(async () => {
    await requireFirestoreEmulator('adminDriverApproveCas');
    await db.collection('admin_users').doc(opsA).set({
      email: `${opsA}@admin.test`, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, permissions: [],
    });
    await db.collection('admin_users').doc(opsB).set({
      email: `${opsB}@admin.test`, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, permissions: [],
    });
    cleanup.push(opsA, opsB);
    await db.collection('users').doc(driverUid).set({
      uid: driverUid,
      role: 'DRIVER',
      fullName: `CAS Driver ${run}`,
      email: `${driverUid}@elitego.test`,
      verificationStatus: 'PENDING',
      status: 'PENDING_REVIEW',
      complianceLegacyStatus: 'LEGACY_REVIEW_REQUIRED',
      createdAt: Date.now(),
    });
  });

  afterAll(async () => {
    await db.collection('users').doc(driverUid).delete().catch(() => undefined);
    for (const uid of cleanup) await db.collection('admin_users').doc(uid).delete().catch(() => undefined);
  });

  it('first approve wins; second concurrent/stale approve returns 409 with current status', async () => {
    const a = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/approve`)
      .set(auth(opsA))
      .send({ forceLegacyApproval: true, expectedVerificationStatus: 'PENDING' });
    expect(a.status).toBe(200);
    expect(a.body.verificationStatus).toBe('APPROVED');

    const b = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/approve`)
      .set(auth(opsB))
      .send({ forceLegacyApproval: true, expectedVerificationStatus: 'PENDING' });
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('STALE_VERIFICATION_STATUS');
    expect(b.body.currentVerificationStatus).toBe('APPROVED');

    const snap = await db.collection('users').doc(driverUid).get();
    expect(snap.get('verificationStatus')).toBe('APPROVED');
    expect(snap.get('verificationDecidedByUid')).toBe(opsA);
  });

  it('reject after approve is allowed; rejecting again is ALREADY_DECIDED; stale expected conflicts', async () => {
    const flip = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/reject`)
      .set(auth(opsB))
      .send({
        rejectionReason: 'Policy violations: overturn approval',
        expectedVerificationStatus: 'APPROVED',
      });
    expect(flip.status).toBe(200);
    expect(flip.body.verificationStatus).toBe('REJECTED');

    const again = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/reject`)
      .set(auth(opsA))
      .send({ rejectionReason: 'Policy violations: duplicate reject' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_DECIDED');

    const stale = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/approve`)
      .set(auth(opsA))
      .send({ forceLegacyApproval: true, expectedVerificationStatus: 'PENDING' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERIFICATION_STATUS');
  });

  it('unauthorised caller is refused', async () => {
    const r = await request(app)
      .post(`/api/v1/admin/drivers/${driverUid}/approve`)
      .set(auth(`${run}-nobody`))
      .send({ forceLegacyApproval: true });
    expect(r.status).toBe(403);
  });
});
