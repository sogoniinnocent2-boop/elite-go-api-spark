/**
 * Mission 8 D-17: Admin Drivers search must find a driver outside the bounded sample.
 * Client-side filtering of the first page is not enough when the directory is truncated.
 * Emulator only; synthetic data cleaned up after.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';

jest.setTimeout(180_000);

describe('Admin driver directory search beyond bounded sample', () => {
  const run = `ads${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const targetUid = `${run}-target`;
  const targetName = `Unique Findable Driver ${run}`;
  const filler: string[] = [];
  const FILLER_COUNT = 220;

  beforeAll(async () => {
    await db.collection('admin_users').doc(ops).set({
      email: `${ops}@admin.test`,
      role: 'OPERATIONS_ADMIN',
      status: 'ACTIVE',
      isActive: true,
      permissions: [],
    });
    const batchSize = 40;
    for (let i = 0; i < FILLER_COUNT; i += batchSize) {
      const batch = db.batch();
      const end = Math.min(i + batchSize, FILLER_COUNT);
      for (let j = i; j < end; j += 1) {
        const uid = `${run}-f${j}`;
        filler.push(uid);
        batch.set(db.collection('users').doc(uid), {
          uid,
          role: 'DRIVER',
          fullName: `Filler Driver ${run} ${j}`,
          email: `${uid}@elitego.test`,
          phone: '0700000000',
          verificationStatus: 'APPROVED',
          status: 'ACTIVE',
          createdAt: Date.now() - j,
        });
      }
      await batch.commit();
    }
    await db.collection('users').doc(targetUid).set({
      uid: targetUid,
      role: 'DRIVER',
      fullName: targetName,
      email: `${targetUid}@elitego.test`,
      phone: '0711111111',
      verificationStatus: 'PENDING',
      status: 'PENDING_REVIEW',
      createdAt: Date.now(),
      vehicleInfo: { registrationNumber: `ZZ${run.slice(-4).toUpperCase()}GP` },
    });
  });

  afterAll(async () => {
    const all = [ops, targetUid, ...filler];
    for (let i = 0; i < all.length; i += 40) {
      const batch = db.batch();
      for (const id of all.slice(i, i + 40)) {
        batch.delete(db.collection(id === ops ? 'admin_users' : 'users').doc(id));
      }
      await batch.commit().catch(() => undefined);
    }
  });

  it('returns the target by name with q even when the default page is a bounded sample', async () => {
    const page = await request(app).get('/api/v1/admin/drivers?limit=200').set(auth(ops));
    expect(page.status).toBe(200);
    expect(page.body.page?.truncated).toBe(true);

    const byName = await request(app)
      .get(`/api/v1/admin/drivers?q=${encodeURIComponent(targetName)}`)
      .set(auth(ops));
    expect(byName.status).toBe(200);
    const names = (byName.body.drivers || []).map((d: { fullName?: string }) => d.fullName);
    expect(names).toContain(targetName);

    const byUid = await request(app).get(`/api/v1/admin/drivers?q=${targetUid}`).set(auth(ops));
    expect(byUid.status).toBe(200);
    expect(byUid.body.drivers?.[0]?.uid).toBe(targetUid);
  });
});
