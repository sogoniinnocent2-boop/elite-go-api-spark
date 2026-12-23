/**
 * Admin tools for reference codes: role gating, mandatory reasons, audit trail, completeness (>500 codes),
 * effect on public validation/claim, and a privacy-minimal export. HTTP-level against the emulators.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { getOrCreateGrowthReferralCode, referralCodeHash } from '../src/services/growth/growthProgramService';

jest.setTimeout(120_000);

describe('referral code admin tools', () => {
  const run = `ra${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const finance = `${run}-fin`;
  const support = `${run}-sup`;
  const owner = `${run}-owner`;
  let code = '';

  const mkAdmin = (uid: string, role: string) =>
    db.collection('admin_users').doc(uid).set({ email: `${uid}@admin.test`, role, status: 'ACTIVE', isActive: true, permissions: [] });
  const change = (uid: string, c: string, body: Record<string, unknown>) =>
    request(app).post(`/api/v1/growth/admin/referral-codes/${c}/change`).set(auth(uid)).send(body);
  const validate = (c: string) => request(app).post('/api/v1/growth/referrals/validate').send({ referralCode: c });

  beforeAll(async () => {
    await Promise.all([mkAdmin(ops, 'OPERATIONS_ADMIN'), mkAdmin(finance, 'FINANCE_ADMIN'), mkAdmin(support, 'SUPPORT_AGENT')]);
    await db.collection('users').doc(owner).set({ role: 'PASSENGER', fullName: 'Owner Person', phone: '+27820009999', email: 'owner@example.test' });
    code = (await getOrCreateGrowthReferralCode(owner, 'PASSENGER')).code;
  });

  it('is closed to non-admins and to roles without growth permissions', async () => {
    expect((await request(app).get('/api/v1/growth/admin/referral-codes')).status).toBe(401);
    expect((await request(app).get('/api/v1/growth/admin/referral-codes').set(auth(owner))).status).toBe(403);
    expect((await request(app).get('/api/v1/growth/admin/referral-codes').set(auth(support))).status).toBe(403);
    expect((await change(support, code, { action: 'DISABLE', reason: 'not allowed' })).status).toBe(403);
  });

  it('finds a code, shows no personal data, and only OPERATIONS may change it (finance may read)', async () => {
    const r = await request(app).get('/api/v1/growth/admin/referral-codes').query({ code: code.toLowerCase() }).set(auth(finance));
    expect(r.status).toBe(200);
    expect(r.body.rows).toHaveLength(1);
    expect(r.body.rows[0]).toMatchObject({ code, state: 'ACTIVE', role: 'PASSENGER', usageCount: 0 });
    expect((await change(finance, code, { action: 'DISABLE', reason: 'finance cannot' })).status).toBe(403);
  });

  it('requires a reason, rejects bad actions and dates', async () => {
    const noReason = await change(ops, code, { action: 'DISABLE' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('REASON_REQUIRED');
    expect((await change(ops, code, { action: 'DELETE', reason: 'try a bad action' })).body.code).toBe('BAD_ACTION');
    expect((await change(ops, code, { action: 'SET_EXPIRY', reason: 'past expiry', expiresAt: Date.now() - 1000 })).body.code).toBe('EXPIRY_IN_PAST');
    expect((await change(ops, code, { action: 'SET_EXPIRY', reason: 'garbage date', expiresAt: 'not-a-date' })).body.code).toBe('BAD_DATE');
    expect((await change(ops, 'ELITEPNOSUCH', { action: 'DISABLE', reason: 'unknown code here' })).status).toBe(404);
    expect((await change(ops, "x';--", { action: 'DISABLE', reason: 'bad format here' })).status).toBe(400);
  });

  it('disable → public validation refuses it, audit entry written; enable restores it', async () => {
    const off = await change(ops, code, { action: 'DISABLE', reason: 'Suspected abuse - review' });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ state: 'DISABLED', disabledReason: 'Suspected abuse - review' });
    expect((await validate(code)).body).toMatchObject({ valid: false, reason: 'DISABLED' });

    const audits = await db.collection('admin_audit_logs').where('code', '==', code).get();
    const disable = audits.docs.map((d) => d.data()).find((a) => a.action === 'REFERRAL_CODE_DISABLE');
    expect(disable).toMatchObject({ adminUid: ops, reason: 'Suspected abuse - review' });

    const on = await change(ops, code, { action: 'ENABLE', reason: 'Reviewed, owner is genuine' });
    expect(on.body.state).toBe('ACTIVE');
    expect((await validate(code)).body.valid).toBe(true);
  });

  it('start date in the future → NOT_STARTED (not valid yet); expiry later than start is enforced', async () => {
    const future = Date.now() + 7 * 86_400_000;
    const s = await change(ops, code, { action: 'SET_START', reason: 'Campaign launch', startsAt: future });
    expect(s.body.state).toBe('NOT_STARTED');
    expect((await validate(code)).body).toMatchObject({ valid: false, reason: 'NOT_STARTED' });
    const bad = await change(ops, code, { action: 'SET_EXPIRY', reason: 'before the start', expiresAt: future - 3_600_000 });
    expect(bad.body.code).toBe('DATE_ORDER');
    const ok = await change(ops, code, { action: 'SET_EXPIRY', reason: 'after the start', expiresAt: future + 86_400_000 });
    expect(ok.body.expiresAt).toBe(future + 86_400_000);
    // clear both
    await change(ops, code, { action: 'SET_START', reason: 'Remove start', startsAt: null });
    const cleared = await change(ops, code, { action: 'SET_EXPIRY', reason: 'Remove expiry', expiresAt: null });
    expect(cleared.body).toMatchObject({ state: 'ACTIVE', startsAt: null, expiresAt: null });
  });

  it('a disabled code blocks new attribution at claim time', async () => {
    const claimant = `${run}-claimant`;
    await db.collection('users').doc(claimant).set({ role: 'PASSENGER', createdAt: Date.now(), fullName: 'Claimant' });
    await change(ops, code, { action: 'DISABLE', reason: 'Block new sign-ups' });
    const r = await request(app).post('/api/v1/growth/referrals/claim').set(auth(claimant)).send({ referralCode: code, role: 'PASSENGER' });
    expect(r.status).not.toBe(200);
    expect((await db.collection('growthReferralAttributions').doc(claimant).get()).exists).toBe(false);
    await change(ops, code, { action: 'ENABLE', reason: 'Unblock for next tests' });
  });

  it('detail shows usage across pages, flags and burst/attempt signals; owner identity is not leaked', async () => {
    const t0 = Date.now();
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 7; i++) {
      writes.push(
        db.collection('growthReferrals').doc(`${run}-ref${i}`).set({
          referralId: `${run}-ref${i}`,
          referrerUid: owner,
          referredUid: `${run}-u${i}`,
          referredRole: 'PASSENGER',
          referralCode: code,
          status: 'REGISTERED',
          fraudFlagged: i < 2,
          fraudReason: i < 2 ? 'SHARED_PHONE' : null,
          rewardUnlocked: false,
          rewardPaid: false,
          createdAt: t0 - i * 60_000,
        })
      );
    }
    for (let i = 0; i < 21; i++) writes.push(db.collection('growthReferralAttempts').add({ uid: `${run}-a${i}`, codeHash: referralCodeHash(code), outcome: 'DISABLED', at: t0 }));
    await Promise.all(writes);

    const p1 = await request(app).get(`/api/v1/growth/admin/referral-codes/${code}`).query({ limit: 3 }).set(auth(finance));
    expect(p1.status).toBe(200);
    expect(p1.body.usage).toHaveLength(3);
    expect(p1.body.nextCursor).toBeTruthy();
    const seen = new Set<string>(p1.body.usage.map((u: any) => u.referralId));
    let cursor = p1.body.nextCursor;
    while (cursor) {
      const p = await request(app).get(`/api/v1/growth/admin/referral-codes/${code}`).query({ limit: 3, cursor }).set(auth(finance));
      p.body.usage.forEach((u: any) => seen.add(u.referralId));
      cursor = p.body.nextCursor;
    }
    expect(seen.size).toBe(7);
    expect(p1.body.code).toMatchObject({ usageCount: 7, flaggedCount: 2 });
    const kinds = p1.body.signals.map((s: any) => s.signal);
    expect(kinds).toEqual(expect.arrayContaining(['FRAUD_FLAGGED_ATTRIBUTIONS', 'ATTRIBUTION_BURST', 'MANY_FAILED_ATTEMPTS']));
    const text = JSON.stringify(p1.body.code);
    expect(text).not.toContain('Owner Person');
    expect(text).not.toContain('27820009999');
    expect(text).not.toContain('owner@example.test');
  });

  it('lists more than one page / more than 500 codes without skipping or repeating, and the state filter is exact', async () => {
    const ids: string[] = [];
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 560; i++) {
      const id = `ELITEP${run.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(-3)}${String(i).padStart(3, '0')}`;
      ids.push(id);
      writes.push(db.collection('growthReferralCodes').doc(id).set({ uid: `${run}-bulk${i}`, role: 'PASSENGER', createdAt: Date.now(), disabled: i % 10 === 0 }));
    }
    await Promise.all(writes);
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: request.Response = await request(app)
        .get('/api/v1/growth/admin/referral-codes')
        .query({ limit: 100, state: 'DISABLED', ...(cursor ? { cursor } : {}) })
        .set(auth(finance));
      expect(r.status).toBe(200);
      for (const row of r.body.rows) {
        expect(row.state).toBe('DISABLED');
        expect(seen.has(row.code)).toBe(false);
        seen.add(row.code);
      }
      cursor = r.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 50);
    const expectedBulk = ids.filter((_, i) => i % 10 === 0);
    for (const id of expectedBulk) expect(seen.has(id)).toBe(true);
  });

  it('export carries no uid/phone/e-mail, is role-limited and is audited', async () => {
    expect((await request(app).get('/api/v1/growth/admin/referral-codes/export.csv').set(auth(support))).status).toBe(403);
    expect((await request(app).get('/api/v1/growth/admin/referral-codes/export.csv').set(auth(ops))).status).toBe(403); // operations edits codes; reports are finance/founder
    const r = await request(app).get('/api/v1/growth/admin/referral-codes/export.csv').set(auth(finance));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.text.split('\n')[0]).toBe('code,role,state,createdAt,startsAt,expiresAt,usageCount,flaggedCount');
    expect(r.text).toContain(code);
    expect(r.text).not.toContain(owner);
    expect(r.text).not.toContain('27820009999');
    expect(r.text).not.toContain('@');
    const audits = await db.collection('admin_audit_logs').where('adminUid', '==', finance).get();
    expect(audits.docs.some((d) => d.data().action === 'REFERRAL_CODES_EXPORTED')).toBe(true);
  });

  it.each(['TAXI_DRIVER', 'FLEET_OWNER'])('%s registration records attribution only: no reward, no passenger discount, one attribution per account', async (role) => {
    const uid = `${run}-${role.toLowerCase()}`;
    await db.collection('users').doc(uid).set({ role, createdAt: Date.now(), fullName: 'Taxi Applicant' });
    const first = await request(app).post('/api/v1/growth/referrals/claim').set(auth(uid)).send({ referralCode: code, role });
    expect(first.status).toBe(201);
    expect(first.body.message).toMatch(/does not change your documents, fees or approval/);
    const ref = (await db.collection('growthReferrals').doc(first.body.referralId).get()).data()!;
    expect(ref).toMatchObject({ referredRole: role, rewardUnlocked: false, rewardPaid: false, referralCode: code });
    expect((await db.collection('growthPassengerProfiles').doc(uid).get()).exists).toBe(false);
    const again = await request(app).post('/api/v1/growth/referrals/claim').set(auth(uid)).send({ referralCode: code, role });
    expect(again.body.status).toBe('DUPLICATE');
    const bad = await request(app).post('/api/v1/growth/referrals/claim').set(auth(uid)).send({ referralCode: code, role: 'ADMIN' });
    expect(bad.status).toBe(400);
  });

  it('the stored account type wins over the role the client states (driver cannot claim as passenger and vice versa)', async () => {
    const drv = `${run}-drvmismatch`;
    await db.collection('users').doc(drv).set({ role: 'DRIVER', createdAt: Date.now(), fullName: 'Driver Applicant' });
    const asPassenger = await request(app).post('/api/v1/growth/referrals/claim').set(auth(drv)).send({ referralCode: code, role: 'PASSENGER' });
    expect(asPassenger.status).toBe(409);
    expect((await db.collection('growthReferralAttributions').doc(drv).get()).exists).toBe(false);
    const asDriver = await request(app).post('/api/v1/growth/referrals/claim').set(auth(drv)).send({ referralCode: code, role: 'DRIVER' });
    expect(asDriver.status).toBe(201);
  });
});