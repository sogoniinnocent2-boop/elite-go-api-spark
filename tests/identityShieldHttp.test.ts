/**
 * Identity Shield random selfie challenge (HTTP, emulator). Real routes and services.
 *
 * HONESTY NOTE (also in MISSION_STATUS_REPORT.md): there is NO biometric / liveness provider wired in this
 * environment. Without one, a submitted selfie can only ever become REVIEW_REQUIRED (human review) — never
 * VERIFIED automatically. These tests prove that, and prove the rules around it: expiry/blocking, replay
 * protection, path binding, cross-account isolation, escalation to an Admin, audited human decisions.
 * They do NOT prove face matching or liveness, and must not be read as proof of either.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';
// Make sure no pilot auto-pass or provider credential can make these results look better than they are.
delete process.env.IDENTITY_CHALLENGE_AUTO_PASS;
delete process.env.IDENTITY_LIVENESS_PROVIDER_KEY;
delete process.env.FACE_MATCH_PROVIDER_KEY;
delete process.env.LIVENESS_API_KEY;

import app from '../src/app';
import { db } from '../src/config/firebase';
import { loadIdentityChallengeEligibilityReason } from '../src/services/identityChallengeService';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('Identity Shield selfie challenge (HTTP, emulator)', () => {
  const run = `ish${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const supportUid = `${run}-support`;
  const paxUid = `${run}-pax`;
  let seq = 0;

  const base = '/api/v1/driver/identity-shield';
  const issue = (uid: string, trigger = 'RANDOM_ONLINE') =>
    request(app).post(`${base}/challenges/maybe-issue`).set(auth(uid)).send({ trigger });
  const submit = (uid: string, challengeId: string, body: Record<string, unknown>) =>
    request(app).post(`${base}/challenges/${challengeId}/submit`).set(auth(uid)).send(body);
  const status = (uid: string) => request(app).get(`${base}/status`).set(auth(uid));
  const adminDecide = (challengeId: string, body: Record<string, unknown>, as = adminUid) =>
    request(app).post(`/api/v1/admin/elite-shield/identity-challenges/${challengeId}/decide`).set(auth(as)).send(body);
  const shot = (uid: string, name: string) => `identity_shield/${uid}/${name}.jpg`;

  async function newDriver(extra: Record<string, unknown> = {}) {
    seq += 1;
    const uid = `${run}-d${seq}`;
    await db.collection('users').doc(uid).set({
      role: 'DRIVER',
      fullName: 'Shield Driver',
      email: `${uid}@example.com`,
      selfiePath: `driver_documents/${uid}/selfie.jpg`,
      isOnline: true,
      ...extra,
    });
    return uid;
  }

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(supportUid).set({ uid: supportUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
    await db.collection('users').doc(paxUid).set({ role: 'PASSENGER', fullName: 'Pax' });
  });

  describe('access and isolation', () => {
    it('is driver-only: anonymous 401, passenger 403', async () => {
      expect((await request(app).get(`${base}/status`)).status).toBe(401);
      expect((await status(paxUid)).status).toBe(403);
      expect((await issue(paxUid)).status).toBe(403);
    });

    it('another driver cannot submit to, or appeal, someone else\'s challenge, and sees only their own state', async () => {
      const owner = await newDriver();
      const other = await newDriver();
      const { challenge } = (await issue(owner)).body;
      const res = await submit(other, challenge.challengeId, { selfiePath: shot(other, 'a'), captureSource: 'CAMERA' });
      expect(res.status).toBe(403);
      expect((await status(other)).body.challenge).toBeNull();
      expect((await status(owner)).body.challenge.challengeId).toBe(challenge.challengeId);
    });
  });

  describe('generation, expiry and blocking', () => {
    it('issues one PENDING challenge due in ~15 min, forces the driver offline, and never duplicates', async () => {
      const uid = await newDriver();
      const a = await issue(uid);
      expect(a.status).toBe(200);
      expect(a.body.issued).toBe(true);
      expect(a.body.challenge.status).toBe('PENDING');
      const dueIn = a.body.challenge.dueAt - Date.now();
      expect(dueIn).toBeGreaterThan(13 * 60_000);
      expect(dueIn).toBeLessThanOrEqual(15 * 60_000 + 5_000);
      const user = (await db.collection('users').doc(uid).get()).data()!;
      expect(user.isOnline).toBe(false);
      expect(user.onlineBlockedReasons).toContain('IDENTITY_CHALLENGE_PENDING');

      const b = await issue(uid);
      expect(b.body.issued).toBe(false);
      expect(b.body.challenge.challengeId).toBe(a.body.challenge.challengeId);
      expect((await db.collection('identity_challenges').where('driverUid', '==', uid).get()).size).toBe(1);
    });

    it('an overdue challenge is reported as OVERDUE, still blocks new work, and never cancels a trip', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      await db.collection('identity_challenges').doc(challenge.challengeId).update({ dueAt: Date.now() - 60_000 });
      const res = await status(uid);
      expect(res.body.blockReason.code).toBe('IDENTITY_CHALLENGE_OVERDUE');
      expect(res.body.cancelActiveTrip).toBe(false);
      const reason = await loadIdentityChallengeEligibilityReason(uid);
      expect(reason?.code).toBe('IDENTITY_CHALLENGE_OVERDUE');
    });
  });

  describe('capture, matching and honest results', () => {
    it('a camera selfie without a biometric provider goes to human review, never to VERIFIED', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      const res = await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'one'), captureSource: 'CAMERA' });
      expect(res.status).toBe(200);
      expect(res.body.challenge.status).toBe('REVIEW_REQUIRED');
      expect(res.body.challenge.completedAt).toBeNull();
      expect(JSON.stringify(res.body.challenge.evidence)).toMatch(/human review|UNAVAILABLE/i);
      expect((await loadIdentityChallengeEligibilityReason(uid))?.code).toBe('IDENTITY_CHALLENGE_REVIEW_REQUIRED');
    });

    it('a gallery / file selfie is rejected as RETRY_REQUIRED and counts as a failure', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      const res = await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'g1'), captureSource: 'GALLERY' });
      expect(res.body.challenge.status).toBe('RETRY_REQUIRED');
      expect(res.body.challenge.failureCount).toBe(1);
      expect(res.body.challenge.evidence.rejectedReason).toBe('GALLERY_CAPTURE_REJECTED');
    });

    it('with no registration selfie on file the result is human review, not success', async () => {
      const uid = await newDriver({ selfiePath: '' });
      const { challenge } = (await issue(uid)).body;
      const res = await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'ns'), captureSource: 'CAMERA' });
      expect(res.body.challenge.status).toBe('REVIEW_REQUIRED');
    });

    it('requires a selfie path', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      expect((await submit(uid, challenge.challengeId, { captureSource: 'CAMERA' })).status).toBe(400);
    });
  });

  describe('path binding and replay protection', () => {
    it('refuses a selfie path outside the driver\'s own identity_shield folder (another person\'s photo)', async () => {
      const uid = await newDriver();
      const victim = await newDriver();
      const { challenge } = (await issue(uid)).body;
      for (const bad of [shot(victim, 'theirs'), `driver_documents/${victim}/selfie.jpg`, '../identity_shield/x.jpg', 'selfies/x.jpg']) {
        const res = await submit(uid, challenge.challengeId, { selfiePath: bad, captureSource: 'CAMERA' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('SELFIE_PATH_INVALID');
      }
      const row = (await db.collection('identity_challenges').doc(challenge.challengeId).get()).data()!;
      expect(row.status).toBe('PENDING');
    });

    it('refuses replaying the registration selfie as the "fresh" selfie', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      const res = await submit(uid, challenge.challengeId, {
        selfiePath: `driver_documents/${uid}/selfie.jpg`, captureSource: 'CAMERA',
      });
      expect(res.status).toBe(400);
    });

    it('refuses reusing a selfie that was already submitted for an earlier challenge', async () => {
      const uid = await newDriver();
      const first = (await issue(uid)).body.challenge;
      const used = shot(uid, 'same-photo');
      expect((await submit(uid, first.challengeId, { selfiePath: used, captureSource: 'CAMERA' })).status).toBe(200);
      expect((await adminDecide(first.challengeId, { decision: 'VERIFIED', reason: 'Matches registration' })).status).toBe(200);

      const second = (await issue(uid, 'DEVICE_CHANGE')).body.challenge;
      expect(second.challengeId).not.toBe(first.challengeId);
      const replay = await submit(uid, second.challengeId, { selfiePath: used, captureSource: 'CAMERA' });
      expect(replay.status).toBe(409);
      expect(replay.body.code).toBe('SELFIE_REPLAY');
    });

    it('a challenge that is already VERIFIED cannot be submitted again', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'v1'), captureSource: 'CAMERA' });
      await adminDecide(challenge.challengeId, { decision: 'VERIFIED', reason: 'Clear match' });
      const again = await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'v2'), captureSource: 'CAMERA' });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('NOT_OPEN');
    });
  });

  describe('failure, escalation and Admin review', () => {
    it('three rejected attempts escalate to a human reviewer instead of looping forever', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      let last: request.Response | null = null;
      for (let i = 0; i < 3; i += 1) {
        last = await submit(uid, challenge.challengeId, { selfiePath: shot(uid, `esc${i}`), captureSource: 'GALLERY' });
        expect(last.status).toBe(200);
      }
      expect(last!.body.challenge.status).toBe('REVIEW_REQUIRED');
      expect(last!.body.challenge.evidence.escalatedReason).toBe('REPEATED_FAILURES');
      expect(last!.body.challenge.failureCount).toBe(3);
    });

    it('an Admin-decided FAILED challenge keeps blocking go-online (a failed challenge never silently becomes success)', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'f1'), captureSource: 'CAMERA' });
      expect((await adminDecide(challenge.challengeId, { decision: 'FAILED', reason: 'Different person' })).status).toBe(200);
      const reason = await loadIdentityChallengeEligibilityReason(uid);
      expect(reason?.code).toBe('IDENTITY_CHALLENGE_FAILED');
      expect((await status(uid)).body.blockReason?.code).toBe('IDENTITY_CHALLENGE_FAILED');
    });

    it('only a newer VERIFIED challenge clears a FAILED one', async () => {
      const uid = await newDriver();
      const first = (await issue(uid)).body.challenge;
      await submit(uid, first.challengeId, { selfiePath: shot(uid, 'c1'), captureSource: 'CAMERA' });
      await adminDecide(first.challengeId, { decision: 'FAILED', reason: 'Different person' });
      const second = (await issue(uid, 'SUSPICIOUS_ACTIVITY')).body.challenge;
      expect(second.challengeId).not.toBe(first.challengeId);
      expect((await loadIdentityChallengeEligibilityReason(uid))?.code).toBe('IDENTITY_CHALLENGE_PENDING');
      await submit(uid, second.challengeId, { selfiePath: shot(uid, 'c2'), captureSource: 'CAMERA' });
      await adminDecide(second.challengeId, { decision: 'VERIFIED', reason: 'Clear match in good light' });
      expect(await loadIdentityChallengeEligibilityReason(uid)).toBeNull();
    });

    it('Admin decisions need an authorised role, a reason and a real submission; each is audited', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      const id = challenge.challengeId;
      expect((await adminDecide(id, { decision: 'VERIFIED', reason: 'ok ok ok' }, uid)).status).toBe(403);
      expect((await adminDecide(id, { decision: 'VERIFIED', reason: 'ok ok ok' }, supportUid)).status).toBe(403);
      expect((await adminDecide(id, { decision: 'MAYBE', reason: 'unsure here' })).status).toBe(400);

      // Nothing has been submitted yet: a human cannot mark an empty challenge VERIFIED.
      const empty = await adminDecide(id, { decision: 'VERIFIED', reason: 'Looks fine to me' });
      expect(empty.status).toBe(409);
      expect(empty.body.code).toBe('NO_SUBMISSION');

      await submit(uid, id, { selfiePath: shot(uid, 'adm'), captureSource: 'CAMERA' });
      expect((await adminDecide(id, { decision: 'VERIFIED', reason: 'no' })).status).toBe(400);
      const before = (await db.collection('admin_audit_logs').where('targetId', '==', id).get()).size;
      const ok = await adminDecide(id, { decision: 'VERIFIED', reason: 'Clear match with registration photo' });
      expect(ok.status).toBe(200);
      const row = (await db.collection('identity_challenges').doc(id).get()).data()!;
      expect(row).toMatchObject({ status: 'VERIFIED', reviewerUid: adminUid, reviewerDecision: 'VERIFIED' });
      expect(row.completedAt).toBeGreaterThan(0);
      expect((await db.collection('admin_audit_logs').where('targetId', '==', id).get()).size).toBeGreaterThan(before);
    });

    it('the Admin queue lists review-required challenges and is closed to non-shield roles', async () => {
      const uid = await newDriver();
      const { challenge } = (await issue(uid)).body;
      await submit(uid, challenge.challengeId, { selfiePath: shot(uid, 'q1'), captureSource: 'CAMERA' });
      const res = await request(app)
        .get('/api/v1/admin/elite-shield/identity-challenges?status=REVIEW_REQUIRED')
        .set(auth(adminUid));
      expect(res.status).toBe(200);
      const rows: any[] = Array.isArray(res.body) ? res.body : res.body.challenges || res.body.items || [];
      expect(rows.some((r) => r.challengeId === challenge.challengeId)).toBe(true);
      expect((await request(app).get('/api/v1/admin/elite-shield/identity-challenges').set(auth(supportUid))).status).toBe(403);
    });
  });

  describe('appeals', () => {
    it('need a real message; a driver cannot appeal another driver\'s challenge', async () => {
      const owner = await newDriver();
      const other = await newDriver();
      const { challenge } = (await issue(owner)).body;
      const short = await request(app).post(`${base}/challenges/${challenge.challengeId}/appeal`).set(auth(owner)).send({ message: 'short' });
      expect(short.status).toBe(400);
      const ok = await request(app).post(`${base}/challenges/${challenge.challengeId}/appeal`).set(auth(owner)).send({ message: 'The light was poor, please review again.' });
      expect(ok.status).toBe(201);
      const stolen = await request(app).post(`${base}/challenges/${challenge.challengeId}/appeal`).set(auth(other)).send({ message: 'Appealing a challenge that is not mine.' });
      expect(stolen.status).toBe(403);
    });
  });
});
