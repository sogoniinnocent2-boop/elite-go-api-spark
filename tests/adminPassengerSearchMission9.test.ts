/**
 * Mission 9: Admin passenger search must find beyond the bounded sample (same class of bug as D-17 drivers).
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

jest.setTimeout(180_000);

describe('Admin passenger directory search beyond bounded sample', () => {
  const run = `aps${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const targetUid = `${run}-target`;
  const targetName = `Unique Findable Passenger ${run}`;
  const filler: string[] = [];
  const FILLER_COUNT = 220;

  beforeAll(async () => {
    await requireFirestoreEmulator('adminPassengerSearch');
    await db.collection('admin_users').doc(ops).set({
      email: `${ops}@admin.test`, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, permissions: [],
    });
    for (let i = 0; i < FILLER_COUNT; i += 40) {
      const batch = db.batch();
      const end = Math.min(i + 40, FILLER_COUNT);
      for (let j = i; j < end; j += 1) {
        const uid = `${run}-f${j}`;
        filler.push(uid);
        batch.set(db.collection('users').doc(uid), {
          uid, role: 'PASSENGER', fullName: `Filler Passenger ${run} ${j}`,
          email: `${uid}@elitego.test`, phone: '0700000000', status: 'ACTIVE', createdAt: Date.now() - j,
        });
      }
      await batch.commit();
    }
    await db.collection('users').doc(targetUid).set({
      uid: targetUid, role: 'PASSENGER', fullName: targetName,
      email: `${targetUid}@elitego.test`, phone: '0712222222', status: 'ACTIVE', createdAt: Date.now(),
    });
  });

  afterAll(async () => {
    const all = [targetUid, ...filler];
    for (let i = 0; i < all.length; i += 40) {
      const batch = db.batch();
      for (const id of all.slice(i, i + 40)) batch.delete(db.collection('users').doc(id));
      await batch.commit().catch(() => undefined);
    }
    await db.collection('admin_users').doc(ops).delete().catch(() => undefined);
  });

  it('finds the target by name with q when the default page is truncated', async () => {
    const page = await request(app).get('/api/v1/admin/passengers?limit=200').set(auth(ops));
    expect(page.status).toBe(200);
    expect(page.body.page?.truncated).toBe(true);

    const byName = await request(app)
      .get(`/api/v1/admin/passengers?q=${encodeURIComponent(targetName)}`)
      .set(auth(ops));
    expect(byName.status).toBe(200);
    expect((byName.body.passengers || []).map((p: { fullName?: string }) => p.fullName)).toContain(targetName);

    const byUid = await request(app).get(`/api/v1/admin/passengers?q=${targetUid}`).set(auth(ops));
    expect(byUid.status).toBe(200);
    expect(byUid.body.passengers?.[0]?.uid).toBe(targetUid);
  });
});
