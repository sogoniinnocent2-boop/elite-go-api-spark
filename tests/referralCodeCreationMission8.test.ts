/**
 * Mission 8: Admin reference-code CREATION. Codes are attribution only: no owner, no reward, no discount.
 * HTTP-level for the Admin surface; service-level for the claim and the reward processors. Emulator only.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  claimGrowthReferralCode,
  getOrCreateGrowthReferralCode,
  processPassengerReferralMilestone,
  validateReferralCodeForSignup,
} from '../src/services/growth/growthProgramService';

jest.setTimeout(120_000);

describe('Admin reference-code creation (attribution only)', () => {
  const run = `rc${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const finance = `${run}-fin`;
  const support = `${run}-sup`;
  const marketing = `${run}-mkt`;
  const owner = `${run}-owner`;
  const created: string[] = [];
  const cleanup: FirebaseFirestore.DocumentReference[] = [];

  const mkAdmin = (uid: string, role: string) =>
    db.collection('admin_users').doc(uid).set({ email: `${uid}@admin.test`, role, status: 'ACTIVE', isActive: true, permissions: [] });
  const create = (uid: string, body: Record<string, unknown>) =>
    request(app).post('/api/v1/growth/admin/referral-codes').set(auth(uid)).send(body);
  const good = { label: 'Soweto taxi rank launch', allowedTypes: ['TAXI_DRIVER', 'PASSENGER'], reason: 'Rank launch attribution' };
  const mkUser = async (uid: string, role: string) => {
    const ref = db.collection('users').doc(uid);
    await ref.set({ role, fullName: 'Synthetic Person', createdAt: Date.now(), phoneE164: `+2782${Math.floor(1000000 + Math.random() * 8999999)}` });
    cleanup.push(ref);
  };

  beforeAll(async () => {
    await Promise.all([mkAdmin(ops, 'OPERATIONS_ADMIN'), mkAdmin(finance, 'FINANCE_ADMIN'), mkAdmin(support, 'SUPPORT_AGENT'), mkAdmin(marketing, 'MARKETING_ADMIN')]);
    cleanup.push(
      ...[ops, finance, support, marketing].map((u) => db.collection('admin_users').doc(u))
    );
    await mkUser(owner, 'PASSENGER');
  });

  afterAll(async () => {
    const batch = db.batch();
    for (const c of created) batch.delete(db.collection('growthReferralCodes').doc(c));
    for (const r of cleanup) batch.delete(r);
    await batch.commit().catch(() => undefined);
  });

  it('is closed to anonymous, non-admin and read-only roles', async () => {
    expect((await request(app).post('/api/v1/growth/admin/referral-codes').send(good)).status).toBe(401);
    expect((await create(owner, good)).status).toBe(403);
    expect((await create(support, good)).status).toBe(403);
    expect((await create(finance, good)).status).toBe(403);
    expect((await create(marketing, good)).status).toBe(403);
  });

  it('validates reason, label, account types, code format, reserved prefixes and dates', async () => {
    expect((await create(ops, { ...good, reason: 'no' })).body.code).toBe('REASON_REQUIRED');
    expect((await create(ops, { ...good, label: 'x' })).body.code).toBe('LABEL_REQUIRED');
    expect((await create(ops, { ...good, allowedTypes: [] })).body.code).toBe('BAD_TYPES');
    expect((await create(ops, { ...good, allowedTypes: ['ADMIN'] })).body.code).toBe('BAD_TYPES');
    expect((await create(ops, { ...good, code: "x';--" })).body.code).toBe('BAD_CODE');
    expect((await create(ops, { ...good, code: 'ELITEP-ABC123' })).body.code).toBe('RESERVED_PREFIX');
    expect((await create(ops, { ...good, code: 'ELITED-ABC123' })).body.code).toBe('RESERVED_PREFIX');
    expect((await create(ops, { ...good, expiresAt: Date.now() - 1000 })).body.code).toBe('EXPIRY_IN_PAST');
    expect((await create(ops, { ...good, expiresAt: 'garbage' })).body.code).toBe('BAD_DATE');
    const t = Date.now() + 86_400_000;
    expect((await create(ops, { ...good, startsAt: t + 1000, expiresAt: t })).body.code).toBe('DATE_ORDER');
  });

  let code = '';
  it('generates a code, stores it as attribution only with no owner and no reward, and audits it', async () => {
    const r = await create(ops, good);
    expect(r.status).toBe(201);
    code = r.body.code;
    created.push(code);
    expect(code).toMatch(/^EG-[A-HJ-NP-Z2-9]{8}$/);
    expect(r.body).toMatchObject({ role: 'ADMIN_ISSUED', attributionOnly: true, state: 'ACTIVE', ownerUid: '', label: good.label, usageCount: 0 });
    const doc = (await db.collection('growthReferralCodes').doc(code).get()).data()!;
    expect(doc).toMatchObject({ attributionOnly: true, uid: null, rewardEnabled: false, createdBy: ops });
    const audit = (await db.collection('admin_audit_logs').where('code', '==', code).get()).docs.map((d) => d.data());
    expect(audit.find((a) => a.action === 'REFERRAL_CODE_CREATED')).toMatchObject({ adminUid: ops, attributionOnly: true });
  });

  it('refuses a duplicate code (including a differently-cased copy) and shows in the admin list filter', async () => {
    const dup = await create(ops, { ...good, code: code.toLowerCase() });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('CODE_EXISTS');
    const list = await request(app).get('/api/v1/growth/admin/referral-codes').query({ role: 'ADMIN_ISSUED' }).set(auth(ops));
    expect(list.status).toBe(200);
    expect(list.body.rows.some((x: any) => x.code === code)).toBe(true);
    expect(list.body.rows.every((x: any) => x.attributionOnly === true)).toBe(true);
  });

  it('two simultaneous creations of the same code produce exactly one winner', async () => {
    const same = `EGRACE-${run.slice(-6).toUpperCase()}`;
    created.push(same);
    const results = await Promise.all([1, 2, 3, 4].map(() => create(ops, { ...good, code: same })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it('public validation accepts it but never advertises a reward', async () => {
    const v = await validateReferralCodeForSignup(code);
    expect(v).toMatchObject({ valid: true, rewardSummary: null, message: 'Code accepted.' });
  });

  it('claim: allowed type is attributed once, with no discount, no wallet and no reward row', async () => {
    const pax = `${run}-pax`;
    await mkUser(pax, 'PASSENGER');
    const res = await claimGrowthReferralCode({ newUserUid: pax, newUserRole: 'PASSENGER', referralCode: code });
    expect(res.status).toBe('REGISTERED');
    expect(res.message).toMatch(/does not change your documents, fees or approval/);
    const ref = (await db.collection('growthReferrals').where('referredUid', '==', pax).get()).docs;
    expect(ref).toHaveLength(1);
    cleanup.push(ref[0].ref, db.collection('growthReferralAttributions').doc(pax));
    expect(ref[0].data()).toMatchObject({
      attributionOnly: true, referrerUid: null, referrerRole: 'ADMIN_ISSUED', rewardUnlocked: false, rewardPaid: false, status: 'ATTRIBUTION_ONLY',
    });
    // No passenger welcome discount was set up.
    const profile = await db.collection('growthPassengerProfiles').doc(pax).get();
    expect(profile.exists ? profile.data()!.referralTripsLimit ?? 0 : 0).toBe(0);
    expect(profile.exists ? profile.data()!.referredByUid ?? null : null).toBeNull();
    // A second claim, by the same account, is a duplicate.
    expect((await claimGrowthReferralCode({ newUserUid: pax, newUserRole: 'PASSENGER', referralCode: code })).status).toBe('DUPLICATE');
    // A completed first ride never credits anything.
    const m = await processPassengerReferralMilestone({ tripId: `${run}-trip`, passengerUid: pax, finalFareCents: 15000, paymentMethod: 'ELECTRONIC', paymentProvider: 'CARD' });
    expect(m).toEqual({ credited: false, reason: 'attribution_only' });
    const tx = await db.collection('growthTransactions').where('referredUid', '==', pax).get();
    expect(tx.empty).toBe(true);
  });

  it('claim: a type that was not allowed is refused and not attributed', async () => {
    const drv = `${run}-drv`;
    await mkUser(drv, 'DRIVER');
    const res = await claimGrowthReferralCode({ newUserUid: drv, newUserRole: 'DRIVER', referralCode: code });
    expect(res.status).toBe('INELIGIBLE');
    expect((await db.collection('growthReferrals').where('referredUid', '==', drv).get()).empty).toBe(true);
  });

  it('claim: taxi operators may use it and the usage count rises', async () => {
    const taxi = `${run}-taxi`;
    await mkUser(taxi, 'PASSENGER');
    const res = await claimGrowthReferralCode({ newUserUid: taxi, newUserRole: 'TAXI_DRIVER', referralCode: code });
    expect(res.status).toBe('REGISTERED');
    const refs = (await db.collection('growthReferrals').where('referredUid', '==', taxi).get()).docs;
    cleanup.push(...refs.map((d) => d.ref), db.collection('growthReferralAttributions').doc(taxi));
    const d = await request(app).get('/api/v1/growth/admin/referral-codes').query({ code }).set(auth(ops));
    expect(d.body.rows[0].usageCount).toBeGreaterThanOrEqual(2);
  });

  it('a disabled or expired Admin code stops being accepted; personal codes are unchanged', async () => {
    const off = await request(app).post(`/api/v1/growth/admin/referral-codes/${code}/change`).set(auth(ops)).send({ action: 'DISABLE', reason: 'Campaign ended' });
    expect(off.body.state).toBe('DISABLED');
    expect((await validateReferralCodeForSignup(code)).reason).toBe('DISABLED');
    const late = `${run}-late`;
    await mkUser(late, 'PASSENGER');
    expect((await claimGrowthReferralCode({ newUserUid: late, newUserRole: 'PASSENGER', referralCode: code })).status).toBe('DISABLED');
    // A personal code still validates and still advertises the configured reward (or none, if the programme is off).
    const personal = (await getOrCreateGrowthReferralCode(owner, 'PASSENGER')).code;
    created.push(personal);
    expect((await validateReferralCodeForSignup(personal)).valid).toBe(true);
  });

  it('a future-dated code is not valid until it starts', async () => {
    const r = await create(ops, { ...good, startsAt: Date.now() + 5 * 86_400_000 });
    expect(r.status).toBe(201);
    created.push(r.body.code);
    expect(r.body.state).toBe('NOT_STARTED');
    expect((await validateReferralCodeForSignup(r.body.code)).reason).toBe('NOT_STARTED');
  });
});
