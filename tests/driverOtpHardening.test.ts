/**
 * Driver OTP hardening (HTTP, emulator). Real routes and services; the OTP "devCode" is returned only because
 * ELITE_ENV=EMULATOR_PILOT + OTP_DEV_EXPOSE=1 (never in staging/production). Nothing here sends a real SMS/email:
 * delivery stays approval-gated and is NOT proven by these tests.
 *
 * Covers: rate limiting, resend cooldown, expiry, replay, attempt lockout, concurrency (single use, capped attempts),
 * cross-account isolation, logout / admin-revoke session invalidation.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';
process.env.OTP_DEV_EXPOSE = '1';

import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('driver OTP hardening (HTTP, emulator)', () => {
  const run = `otph${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const base = '/api/v1/auth/otp';
  let seq = 0;

  async function newDriver() {
    seq += 1;
    const uid = `${run}-d${seq}`;
    await seedCompliantEliteDriver(uid, { isOnline: false, email: `${uid}@example.com` });
    await seedActiveDisc(uid);
    await db.collection('auth_otp_sessions').doc(uid).delete();
    return uid;
  }
  const start = (uid: string, body: Record<string, unknown> = {}) =>
    request(app).post(`${base}/start`).set(auth(uid)).send({ channel: 'EMAIL', deviceId: 'dev-1', ...body });
  const verify = (uid: string, challengeId: string, code: string) =>
    request(app).post(`${base}/verify`).set(auth(uid)).send({ challengeId, code, deviceId: 'dev-1' });
  const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');
  const session = async (uid: string) => (await db.collection('auth_otp_sessions').doc(uid).get()).data();

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
  });

  it('only drivers are subject to OTP; unauthenticated callers are refused', async () => {
    expect((await request(app).post(`${base}/start`).send({})).status).toBe(401);
    const pax = `${run}-pax`;
    await db.collection('users').doc(pax).set({ role: 'PASSENGER', email: `${pax}@example.com` });
    const res = await start(pax);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OTP_NOT_APPLICABLE');
  });

  it('enforces the resend cooldown and supersedes the earlier code (an old code can no longer verify)', async () => {
    const uid = await newDriver();
    const first = await start(uid);
    expect(first.status).toBe(201);
    const again = await start(uid);
    expect(again.status).toBe(429);
    expect(again.body.code).toBe('OTP_RESEND_COOLDOWN');

    // Cooldown elapsed: back-date the pending challenge, request a new code, the first must be dead.
    await db.collection('auth_otp_challenges').doc(first.body.challengeId).update({ lastSentAt: Date.now() - 120_000, createdAt: Date.now() - 120_000 });
    const second = await start(uid);
    expect(second.status).toBe(201);
    expect(second.body.challengeId).not.toBe(first.body.challengeId);
    const old = await verify(uid, first.body.challengeId, first.body.devCode);
    expect(old.status).toBeGreaterThanOrEqual(400);
    expect(old.body.code).toBe('OTP_CHALLENGE_INACTIVE');
    expect(await session(uid)).toBeUndefined();
  });

  it('caps code requests per hour per account', async () => {
    const uid = await newDriver();
    let limited: request.Response | null = null;
    for (let i = 0; i < 12 && !limited; i += 1) {
      const res = await start(uid);
      if (res.status === 429 && res.body.code === 'OTP_RATE_LIMITED') limited = res;
      else if (res.status === 201) {
        // Skip the 45s cooldown the way a patient attacker would, so the HOURLY cap is what we hit.
        await db.collection('auth_otp_challenges').doc(res.body.challengeId).update({ lastSentAt: 0, createdAt: 0 });
      }
    }
    expect(limited).not.toBeNull();
  }, 60000);

  it('an expired code is refused, marked EXPIRED, and creates no session', async () => {
    const uid = await newDriver();
    const s = await start(uid);
    await db.collection('auth_otp_challenges').doc(s.body.challengeId).update({ expiresAt: Date.now() - 1000 });
    const res = await verify(uid, s.body.challengeId, s.body.devCode);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OTP_EXPIRED');
    expect((await db.collection('auth_otp_challenges').doc(s.body.challengeId).get()).data()!.status).toBe('EXPIRED');
    expect(await session(uid)).toBeUndefined();
  });

  it('locks the challenge after 5 wrong codes, and then even the CORRECT code is refused', async () => {
    const uid = await newDriver();
    const s = await start(uid);
    for (let i = 0; i < 5; i += 1) {
      const r = await verify(uid, s.body.challengeId, wrongCode(s.body.devCode));
      expect(r.body.code).toBe('OTP_INVALID');
    }
    const sixth = await verify(uid, s.body.challengeId, wrongCode(s.body.devCode));
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('OTP_LOCKED');
    const right = await verify(uid, s.body.challengeId, s.body.devCode);
    expect(right.status).toBeGreaterThanOrEqual(400);
    expect(await session(uid)).toBeUndefined();
  });

  it('the correct code works exactly once even when submitted twice at the same instant', async () => {
    const uid = await newDriver();
    const s = await start(uid);
    const [a, b] = await Promise.all([verify(uid, s.body.challengeId, s.body.devCode), verify(uid, s.body.challengeId, s.body.devCode)]);
    const ok = [a, b].filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    const events = await db.collection('auth_otp_events').where('challengeId', '==', s.body.challengeId).where('type', '==', 'OTP_VERIFIED').get();
    expect(events.size).toBe(1);
  });

  it('parallel wrong guesses cannot exceed the attempt cap (no brute force by burst)', async () => {
    const uid = await newDriver();
    const s = await start(uid);
    const bad = wrongCode(s.body.devCode);
    await Promise.all(Array.from({ length: 12 }, () => verify(uid, s.body.challengeId, bad)));
    const row = (await db.collection('auth_otp_challenges').doc(s.body.challengeId).get()).data()!;
    expect(row.status).toBe('LOCKED');
    expect(Number(row.attempts)).toBeLessThanOrEqual(6); // 5 allowed + the one that trips the lock
  });

  it('is isolated per account: driver B cannot use or disturb driver A\'s challenge or session', async () => {
    const a = await newDriver();
    const b = await newDriver();
    const sa = await start(a);
    const steal = await verify(b, sa.body.challengeId, sa.body.devCode);
    expect(steal.status).toBe(403);
    expect(steal.body.code).toBe('OTP_CHALLENGE_MISMATCH');
    expect(await session(b)).toBeUndefined();
    // A's challenge is untouched by B's attempt and still verifies for A.
    expect((await verify(a, sa.body.challengeId, sa.body.devCode)).status).toBe(200);
    expect((await session(b))).toBeUndefined();
    expect((await request(app).get(`${base}/status`).set(auth(b))).body.verified).toBe(false);
    expect((await request(app).get(`${base}/status`).set(auth(a))).body.verified).toBe(true);
  });

  it('never returns or stores the code, and a plain (non-pilot) response has no devCode', async () => {
    const uid = await newDriver();
    const s = await start(uid);
    const ch = (await db.collection('auth_otp_challenges').doc(s.body.challengeId).get()).data()!;
    expect(JSON.stringify(ch)).not.toContain(s.body.devCode);
    const prev = process.env.OTP_DEV_EXPOSE;
    process.env.OTP_DEV_EXPOSE = '0';
    try {
      await db.collection('auth_otp_challenges').doc(s.body.challengeId).update({ lastSentAt: 0, createdAt: 0 });
      const plain = await start(uid);
      expect(plain.status).toBe(201);
      expect(plain.body.devCode).toBeUndefined();
    } finally {
      process.env.OTP_DEV_EXPOSE = prev;
    }
  });

  describe('session invalidation', () => {
    async function verifiedDriver() {
      const uid = await newDriver();
      const s = await start(uid);
      expect((await verify(uid, s.body.challengeId, s.body.devCode)).status).toBe(200);
      expect((await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true })).status).toBe(200);
      return uid;
    }

    it('logout ends the OTP session at once: status unverified and going online is refused again', async () => {
      const uid = await verifiedDriver();
      const out = await request(app).post(`${base}/logout`).set(auth(uid)).send({});
      expect(out.status).toBe(200);
      expect(out.body.ended).toBe(true);
      expect((await request(app).get(`${base}/status`).set(auth(uid))).body.verified).toBe(false);
      const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
      expect(hb.status).toBe(403);
      expect(hb.body.code).toBe('OTP_REQUIRED');
    });

    it('logout only ends the caller\'s own session', async () => {
      const a = await verifiedDriver();
      const b = await verifiedDriver();
      await request(app).post(`${base}/logout`).set(auth(a)).send({});
      expect((await request(app).get(`${base}/status`).set(auth(b))).body.verified).toBe(true);
    });

    it('logout needs authentication', async () => {
      expect((await request(app).post(`${base}/logout`).send({})).status).toBe(401);
    });

    it('an Admin revoke needs a reason and a safety role, ends the session, and is audited', async () => {
      const uid = await verifiedDriver();
      const url = `${base}/admin/sessions/${uid}/revoke`;
      expect((await request(app).post(url).set(auth(uid)).send({ reason: 'trying to revoke myself' })).status).toBe(403);
      expect((await request(app).post(url).set(auth(adminUid)).send({ reason: 'x' })).status).toBe(400);
      const ok = await request(app).post(url).set(auth(adminUid)).send({ reason: 'Device reported stolen' });
      expect(ok.status).toBe(200);
      expect((await request(app).get(`${base}/status`).set(auth(uid))).body.verified).toBe(false);
      const audit = await db.collection('admin_audit_logs').where('targetId', '==', uid).get();
      expect(audit.docs.some((d) => d.data().action === 'OTP_SESSION_REVOKED')).toBe(true);
    });

    it('a new login after logout needs a brand-new code (the old challenge cannot be reused)', async () => {
      const uid = await newDriver();
      const s = await start(uid);
      await verify(uid, s.body.challengeId, s.body.devCode);
      await request(app).post(`${base}/logout`).set(auth(uid)).send({});
      const replay = await verify(uid, s.body.challengeId, s.body.devCode);
      expect(replay.body.code).toBe('OTP_REPLAY');
      expect((await request(app).get(`${base}/status`).set(auth(uid))).body.verified).toBe(false);
    });
  });
});
