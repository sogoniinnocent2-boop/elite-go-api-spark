/**
 * Root-cause regression for acceptance failure "driver heartbeat 403 OTP_REQUIRED".
 *
 * The 403 is correct step-up enforcement: a driver with no verified OTP session may not go online.
 * This test drives the REAL HTTP endpoints and services against the local emulators:
 *   heartbeat (no session) -> 403 OTP_REQUIRED
 *   /auth/otp/start         -> challenge issued (dev code only because ELITE_ENV=EMULATOR_PILOT + OTP_DEV_EXPOSE=1)
 *   /auth/otp/verify wrong  -> rejected, no session created
 *   /auth/otp/verify right  -> session written by the service (never seeded here)
 *   heartbeat               -> 200 and the driver is actually online
 *   replay / revoke         -> replay rejected, revoked session blocks going online again
 * No OTP bypass, no token minting; a verified session is never seeded here (only an expiry timestamp is\n * back-dated in the expiry test).
 * Scope: local emulator proof of OUR logic. It is NOT proof of SMS/email delivery by a live provider.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';
process.env.OTP_DEV_EXPOSE = '1';

import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('driver OTP step-up gates heartbeat go-online (HTTP, emulator)', () => {
  const run = `otphb${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const heartbeat = (uid: string) =>
    request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });

  async function newDriver(suffix: string) {
    const uid = `${run}-${suffix}`;
    await seedCompliantEliteDriver(uid, { isOnline: false, email: `${uid}@example.com` });
    await seedActiveDisc(uid);
    // The shared fixture pre-seeds a verified session for convenience; this suite must start with NONE.
    await db.collection('auth_otp_sessions').doc(uid).delete();
    return uid;
  }

  it('full lifecycle: 403 OTP_REQUIRED -> start -> wrong code -> verify -> 200 online -> replay rejected', async () => {
    const uid = await newDriver('life');
    const logs: string[] = [];
    const capture = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    const spies = (['log', 'info', 'warn', 'error'] as const).map((k) =>
      jest.spyOn(console, k).mockImplementation(capture as any)
    );

    try {
      // 1. No verified session -> genuine, specific refusal; driver NOT put online.
      const blocked = await heartbeat(uid);
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe('OTP_REQUIRED');
      expect((await db.collection('users').doc(uid).get()).data()?.isOnline).not.toBe(true);

      const st0 = await request(app).get('/api/v1/auth/otp/status').set(auth(uid));
      expect(st0.status).toBe(200);
      expect(st0.body).toMatchObject({ required: true, verified: false });

      // 2. Start a challenge through the API.
      const start = await request(app).post('/api/v1/auth/otp/start').set(auth(uid)).send({ channel: 'EMAIL', deviceId: 'dev-1' });
      expect(start.status).toBe(201);
      expect(start.body.challengeId).toBeTruthy();
      expect(start.body.maskedDestination).toMatch(/\*\*\*/);
      const code: string = start.body.devCode;
      expect(code).toMatch(/^\d{6}$/);

      // 3. Wrong code is refused and does not create a session.
      const wrong = await request(app)
        .post('/api/v1/auth/otp/verify')
        .set(auth(uid))
        .send({ challengeId: start.body.challengeId, code: code === '000000' ? '111111' : '000000', deviceId: 'dev-1' });
      expect(wrong.status).toBeGreaterThanOrEqual(400);
      expect(wrong.body.code).toBe('OTP_INVALID');
      expect((await db.collection('auth_otp_sessions').doc(uid).get()).exists).toBe(false);
      expect((await heartbeat(uid)).status).toBe(403);

      // 4. Right code verifies; the SERVICE writes the session.
      const ok = await request(app)
        .post('/api/v1/auth/otp/verify')
        .set(auth(uid))
        .send({ challengeId: start.body.challengeId, code, deviceId: 'dev-1' });
      expect(ok.status).toBe(200);
      expect(ok.body.verified).toBe(true);
      const session = (await db.collection('auth_otp_sessions').doc(uid).get()).data()!;
      expect(session.verified).toBe(true);
      expect(session.expiresAt).toBeGreaterThan(Date.now());
      // Only a hash is stored for challenges — the plaintext code must not be persisted.
      const ch = (await db.collection('auth_otp_challenges').doc(start.body.challengeId).get()).data()!;
      expect(JSON.stringify(ch)).not.toContain(code);

      // 5. The same heartbeat that was refused now genuinely succeeds and the driver is online.
      const online = await heartbeat(uid);
      expect(online.status).toBe(200);
      expect((await db.collection('users').doc(uid).get()).data()?.isOnline).toBe(true);

      // 6. Replay of a consumed code is rejected.
      const replay = await request(app)
        .post('/api/v1/auth/otp/verify')
        .set(auth(uid))
        .send({ challengeId: start.body.challengeId, code, deviceId: 'dev-1' });
      expect(replay.status).toBeGreaterThanOrEqual(400);
      expect(replay.body.code).toBe('OTP_REPLAY');

      const st1 = await request(app).get('/api/v1/auth/otp/status').set(auth(uid));
      expect(st1.body).toMatchObject({ required: true, verified: true });
    } finally {
      spies.forEach((s) => s.mockRestore());
    }

    // OTP must never appear in application logs.
    expect(logs.join('\n')).not.toMatch(/\b\d{6}\b.*(otp|code)|(otp|code).*\b\d{6}\b/i);
  }, 60000);

  it('wrong-code attempts are capped (brute force protection)', async () => {
    const uid = await newDriver('brute');
    const start = await request(app).post('/api/v1/auth/otp/start').set(auth(uid)).send({ channel: 'EMAIL' });
    expect(start.status).toBe(201);
    const real: string = start.body.devCode;
    const bad = real === '123456' ? '654321' : '123456';
    const codes: Array<string | undefined> = [];
    for (let i = 0; i < 7; i++) {
      const r = await request(app)
        .post('/api/v1/auth/otp/verify')
        .set(auth(uid))
        .send({ challengeId: start.body.challengeId, code: bad });
      codes.push(r.body.code);
    }
    expect(codes[0]).toBe('OTP_INVALID');
    // After the attempt budget is spent even the correct code must no longer work.
    const late = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set(auth(uid))
      .send({ challengeId: start.body.challengeId, code: real });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect((await db.collection('auth_otp_sessions').doc(uid).get()).exists).toBe(false);
    expect((await heartbeat(uid)).status).toBe(403);
  }, 60000);

  it('a passenger can never use another driver\'s OTP challenge', async () => {
    const owner = await newDriver('own');
    const thief = await newDriver('thief');
    const start = await request(app).post('/api/v1/auth/otp/start').set(auth(owner)).send({ channel: 'EMAIL' });
    const steal = await request(app)
      .post('/api/v1/auth/otp/verify')
      .set(auth(thief))
      .send({ challengeId: start.body.challengeId, code: start.body.devCode });
    expect(steal.status).toBeGreaterThanOrEqual(400);
    expect((await db.collection('auth_otp_sessions').doc(thief).get()).exists).toBe(false);
    expect((await heartbeat(thief)).status).toBe(403);
  }, 60000);

  it('an expired session blocks going online again', async () => {
    const uid = await newDriver('exp');
    const start = await request(app).post('/api/v1/auth/otp/start').set(auth(uid)).send({ channel: 'EMAIL' });
    await request(app)
      .post('/api/v1/auth/otp/verify')
      .set(auth(uid))
      .send({ challengeId: start.body.challengeId, code: start.body.devCode });
    expect((await heartbeat(uid)).status).toBe(200);
    // Expire the session and take the driver offline; the 12h window has elapsed.
    await db.collection('auth_otp_sessions').doc(uid).set({ expiresAt: Date.now() - 1000 }, { merge: true });
    await db.collection('users').doc(uid).set({ isOnline: false }, { merge: true });
    const again = await heartbeat(uid);
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('OTP_REQUIRED');
  }, 60000);
});
