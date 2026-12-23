/**
 * Mission 9: vault document approve/reject is transactional compare-and-set.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

jest.setTimeout(120_000);

describe('Admin vault slot review compare-and-set', () => {
  const run = `vcas${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const opsA = `${run}-opsA`;
  const opsB = `${run}-opsB`;
  const driverUid = `${run}-drv`;

  beforeAll(async () => {
    await requireFirestoreEmulator('adminVaultReviewCas');
    await db.collection('admin_users').doc(opsA).set({
      email: `${opsA}@admin.test`, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, permissions: [],
    });
    await db.collection('admin_users').doc(opsB).set({
      email: `${opsB}@admin.test`, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, permissions: [],
    });
    await db.collection('users').doc(driverUid).set({
      uid: driverUid, role: 'DRIVER', fullName: 'Vault CAS', status: 'ACTIVE', verificationStatus: 'PENDING',
    });
    await db.collection('users').doc(driverUid).collection('verificationStudio').doc('LICENCE').set({
      slot: 'LICENCE',
      status: 'UPLOADED',
      storagePath: `verification_studio/${driverUid}/licence.png`,
      reviewStatus: 'PENDING_REVIEW',
      uploadedAt: Date.now(),
    });
    await db.collection('vaultReviewIndex').doc(`${driverUid}_LICENCE`).set({
      driverUid, slot: 'LICENCE', reviewStatus: 'PENDING_REVIEW', uploadedAt: Date.now(),
    });
  });

  afterAll(async () => {
    await db.collection('users').doc(driverUid).collection('verificationStudio').doc('LICENCE').delete().catch(() => undefined);
    await db.collection('vaultReviewIndex').doc(`${driverUid}_LICENCE`).delete().catch(() => undefined);
    await db.collection('users').doc(driverUid).delete().catch(() => undefined);
    await db.collection('admin_users').doc(opsA).delete().catch(() => undefined);
    await db.collection('admin_users').doc(opsB).delete().catch(() => undefined);
  });

  it('first approve wins; stale second approve returns 409', async () => {
    const a = await request(app)
      .post(`/api/v1/driver/admin/vault/${driverUid}/LICENCE/review`)
      .set(auth(opsA))
      .send({ decision: 'APPROVED', notes: 'clear licence photo', expiryAt: Date.now() + 365 * 86400000, expectedReviewStatus: 'PENDING_REVIEW' });
    expect(a.status).toBe(200);
    expect(a.body.slot?.reviewStatus).toBe('APPROVED');

    const b = await request(app)
      .post(`/api/v1/driver/admin/vault/${driverUid}/LICENCE/review`)
      .set(auth(opsB))
      .send({ decision: 'APPROVED', notes: 'second admin', expiryAt: Date.now() + 365 * 86400000, expectedReviewStatus: 'PENDING_REVIEW' });
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('STALE_REVIEW_STATUS');
    expect(b.body.currentReviewStatus).toBe('APPROVED');
  });

  it('reject after approve is allowed; rejecting again is ALREADY_DECIDED', async () => {
    const flip = await request(app)
      .post(`/api/v1/driver/admin/vault/${driverUid}/LICENCE/review`)
      .set(auth(opsB))
      .send({
        decision: 'REJECTED',
        notes: 'Ops overturn: photo unreadable',
        expectedReviewStatus: 'APPROVED',
      });
    expect(flip.status).toBe(200);
    expect(flip.body.slot?.reviewStatus).toBe('REJECTED');

    const again = await request(app)
      .post(`/api/v1/driver/admin/vault/${driverUid}/LICENCE/review`)
      .set(auth(opsA))
      .send({ decision: 'REJECTED', notes: 'duplicate reject attempt' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_DECIDED');
  });
});

