/**
 * Mission 8: the Admin Benefits Marketplace page edits and verifies providers with PATCH and lists all
 * providers (including unverified). Neither worked: PATCH did not exist and the Admin list returned only
 * verified+active rows (so a new listing could never be seen, let alone verified). Emulator only.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { listBenefits } from '../src/services/driverIntelligenceService';

jest.setTimeout(120_000);

describe('Admin benefit providers: list all, partial update, verify', () => {
  const run = `bp${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const support = `${run}-sup`;
  const nobody = `${run}-nobody`;
  const cleanup: FirebaseFirestore.DocumentReference[] = [];
  let providerId = '';

  const mkAdmin = (uid: string, role: string) =>
    db.collection('admin_users').doc(uid).set({ email: `${uid}@admin.test`, role, status: 'ACTIVE', isActive: true, permissions: [] });

  beforeAll(async () => {
    await Promise.all([mkAdmin(ops, 'OPERATIONS_ADMIN'), mkAdmin(support, 'SUPPORT_AGENT')]);
    cleanup.push(db.collection('admin_users').doc(ops), db.collection('admin_users').doc(support));
    const created = await request(app)
      .post('/api/v1/driver/admin/benefits/providers')
      .set(auth(ops))
      .send({ name: `Synthetic Tyre Shop ${run}`, category: 'VEHICLE', discountSummary: '10% off tyres', contactEmail: 'shop@example.test' });
    expect(created.status).toBe(201);
    providerId = created.body.providerId;
    cleanup.push(db.collection('driverBenefitsProviders').doc(providerId));
  });

  afterAll(async () => {
    const batch = db.batch();
    for (const r of cleanup) batch.delete(r);
    await batch.commit().catch(() => undefined);
  });

  it('is closed to anonymous callers, non-admins and roles outside the Admin expansion set', async () => {
    const url = `/api/v1/driver/admin/benefits/providers/${providerId}`;
    expect((await request(app).patch(url).send({ verified: true })).status).toBe(401);
    expect((await request(app).patch(url).set(auth(nobody)).send({ verified: true })).status).toBe(403);
    expect((await request(app).patch(url).set(auth(support)).send({ verified: true })).status).toBe(403);
    expect((await request(app).get('/api/v1/driver/admin/benefits/providers').set(auth(nobody))).status).toBe(403);
    const after = (await db.collection('driverBenefitsProviders').doc(providerId).get()).data()!;
    expect(after.verified).toBe(false);
  });

  it('an unverified listing is visible to Admin but never to drivers', async () => {
    const adminList = await request(app).get('/api/v1/driver/admin/benefits/providers').set(auth(ops));
    expect(adminList.status).toBe(200);
    expect(adminList.body.providers.some((p: any) => p.providerId === providerId)).toBe(true);
    const driverView = await listBenefits(true);
    expect(driverView.providers.some((p: any) => p.providerId === providerId)).toBe(false);
  });

  it('a partial PATCH changes only the supplied fields and verifying surfaces it to drivers', async () => {
    const res = await request(app)
      .patch(`/api/v1/driver/admin/benefits/providers/${providerId}`)
      .set(auth(ops))
      .send({ verified: true, isActive: true });
    expect(res.status).toBe(200);
    expect(res.body.verified).toBe(true);
    const stored = (await db.collection('driverBenefitsProviders').doc(providerId).get()).data()!;
    expect(stored.name).toBe(`Synthetic Tyre Shop ${run}`); // untouched, not blanked
    expect(stored.discountSummary).toBe('10% off tyres');
    expect(stored.contactEmail).toBe('shop@example.test');
    expect(stored.updatedByUid).toBe(ops);
    const driverView = await listBenefits(true);
    expect(driverView.providers.some((p: any) => p.providerId === providerId)).toBe(true);
  });

  it('can be switched off again and edited; unknown ids, empty patches and empty names are refused', async () => {
    const url = `/api/v1/driver/admin/benefits/providers/${providerId}`;
    const off = await request(app).patch(url).set(auth(ops)).send({ isActive: false, discountSummary: '15% off tyres' });
    expect(off.status).toBe(200);
    expect((await listBenefits(true)).providers.some((p: any) => p.providerId === providerId)).toBe(false);
    expect((await db.collection('driverBenefitsProviders').doc(providerId).get()).data()!.discountSummary).toBe('15% off tyres');

    expect((await request(app).patch(`/api/v1/driver/admin/benefits/providers/${run}-missing`).set(auth(ops)).send({ verified: true })).status).toBe(404);
    expect((await request(app).patch(url).set(auth(ops)).send({})).status).toBe(400);
    expect((await request(app).patch(url).set(auth(ops)).send({ name: '   ' })).status).toBe(400);
    expect((await request(app).patch(url).set(auth(ops)).send({ unknownField: 'x' })).status).toBe(400);
    expect((await db.collection('driverBenefitsProviders').doc(providerId).get()).data()!.name).toBe(`Synthetic Tyre Shop ${run}`);
  });

  it('every change is audited with the acting admin and no contact details', async () => {
    const snap = await db.collection('admin_audit_logs').where('providerId', '==', providerId).get();
    const patches = snap.docs.filter((d) => d.data().action === 'BENEFIT_PROVIDER_PATCH');
    expect(patches.length).toBe(2); // the verify and the switch-off/edit; refused calls are not audited as changes
    for (const d of patches) {
      expect(d.data().actorUid).toBe(ops);
      expect(JSON.stringify(d.data())).not.toContain('shop@example.test');
    }
    for (const d of snap.docs) cleanup.push(d.ref);
  });
});
