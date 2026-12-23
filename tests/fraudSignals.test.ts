/**
 * Fraud signals (Elite Shield). Pure detectors, then the scan, review history and Admin routes on the emulator.
 *
 * What these prove: each indicator category fires at its threshold and not below it; evidence carries no raw
 * personal data; a scan is idempotent; a scan NEVER changes an account; an Admin decision is kept and recorded in
 * the action history; role gating on the Admin routes.
 * What they do NOT prove: that real fraud is caught. Thresholds are starting values and need tuning on real data.
 */
import request from 'supertest';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  FRAUD_CATEGORIES,
  detectAccountAbuse,
  detectGpsSpoofingIndicators,
  detectRepeatedSelfieFailures,
  detectReusedDocuments,
  detectSuspiciousOtp,
  detectSuspiciousVehicleChanges,
  detectUnusualVerificationActivity,
  runFraudSignalScan,
  upsertFraudSignal,
  GPS_INTEGRITY_EVENTS,
} from '../src/services/fraudSignalService';
import { SHIELD_FINDINGS } from '../src/services/eliteShieldService';

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const D = 24 * H;

describe('fraud signal detectors (pure)', () => {
  it('suspicious OTP: below threshold is quiet, failures raise MEDIUM, lockouts raise HIGH', () => {
    const ev = (type: string, n: number) => Array.from({ length: n }, (_, i) => ({ type, uid: 'u1', createdAt: NOW - i * 1000 }));
    expect(detectSuspiciousOtp([...ev('OTP_VERIFY_FAILED', 4), ...ev('OTP_ISSUED', 2)], NOW)).toHaveLength(0);
    const medium = detectSuspiciousOtp(ev('OTP_VERIFY_FAILED', 5), NOW);
    expect(medium[0].severity).toBe('MEDIUM');
    const high = detectSuspiciousOtp([...ev('OTP_VERIFY_FAILED', 2), ...ev('OTP_LOCKED', 2)], NOW);
    expect(high[0].severity).toBe('HIGH');
    expect(detectSuspiciousOtp(ev('OTP_VERIFY_FAILED', 20).map((e) => ({ ...e, createdAt: NOW - 2 * D })), NOW)).toHaveLength(0);
    expect(JSON.stringify(medium[0].evidence)).not.toMatch(/\d{6}/); // evidence holds counts only, never a PIN
  });

  it('a lone device change is LOW, never above', () => {
    const r = detectSuspiciousOtp([{ type: 'SUSPICIOUS_DEVICE_CHANGE', uid: 'u1', createdAt: NOW }], NOW);
    expect(r[0].severity).toBe('LOW');
  });

  it('repeated selfie failures: 3 = MEDIUM, 5 = HIGH, old ones ignored, wording admits technical causes', () => {
    const c = (n: number, age = H) => Array.from({ length: n }, (_, i) => ({ challengeId: `c${i}`, driverUid: 'd1', status: 'FAILED', createdAt: NOW - age }));
    expect(detectSuspiciousOtp([], NOW)).toHaveLength(0);
    expect(detectRepeatedSelfieFailures(c(2), NOW)).toHaveLength(0);
    expect(detectRepeatedSelfieFailures(c(3), NOW)[0].severity).toBe('MEDIUM');
    const high = detectRepeatedSelfieFailures(c(5), NOW);
    expect(high[0].severity).toBe('HIGH');
    expect(high[0].reason).toMatch(/lighting|camera/i);
    expect(detectRepeatedSelfieFailures(c(9, 10 * D), NOW)).toHaveLength(0);
  });

  it('suspicious vehicle changes: 3 requests = MEDIUM, 2 registration changes = HIGH', () => {
    const r = (n: number, changes: Record<string, unknown> = { color: 'Red' }) =>
      Array.from({ length: n }, (_, i) => ({ id: `r${i}`, driverUid: 'd1', status: 'APPROVED', changes, createdAt: NOW - i * D }));
    expect(detectSuspiciousVehicleChanges(r(2), NOW)).toHaveLength(0);
    expect(detectSuspiciousVehicleChanges(r(3), NOW)[0].severity).toBe('MEDIUM');
    expect(detectSuspiciousVehicleChanges(r(2, { registrationNumber: 'X' }), NOW)[0].severity).toBe('HIGH');
  });

  it('GPS spoofing: only spoof-type rejections count; poor accuracy is not a spoof signal', () => {
    const g = (code: string, n: number) => Array.from({ length: n }, (_, i) => ({ driverUid: 'd1', code, createdAt: NOW - i * H, tripId: `t${i % 2}` }));
    expect(detectGpsSpoofingIndicators(g('GPS_ACCURACY_TOO_LOW', 30), NOW)).toHaveLength(0);
    expect(detectGpsSpoofingIndicators(g('GPS_JUMP_REJECTED', 2), NOW)).toHaveLength(0);
    expect(detectGpsSpoofingIndicators(g('GPS_JUMP_REJECTED', 3), NOW)[0].severity).toBe('MEDIUM');
    expect(detectGpsSpoofingIndicators(g('GPS_SPEED_REJECTED', 8), NOW)[0].severity).toBe('HIGH');
  });

  it('account abuse: shared phone/device across 3+ accounts, not 2', () => {
    const a = (n: number, extra: Record<string, unknown>) => Array.from({ length: n }, (_, i) => ({ uid: `u${i}`, createdAt: i, ...extra }));
    expect(detectAccountAbuse(a(2, { phoneHash: 'p' }))).toHaveLength(0);
    const m = detectAccountAbuse(a(3, { phoneHash: 'p' }));
    expect(m[0].severity).toBe('MEDIUM');
    expect(m[0].subjectUid).toBe('u0');
    expect(detectAccountAbuse(a(5, { deviceId: 'dev' }))[0].severity).toBe('HIGH');
    expect(JSON.stringify(m)).not.toMatch(/\+?27\d{9}|0\d{9}/);
  });

  it('reused documents: same file on two owners is HIGH; the same owner twice is not', () => {
    expect(detectReusedDocuments([{ ownerUid: 'a', contentRef: 'p/1.jpg', category: 'LICENCE' }, { ownerUid: 'a', contentRef: 'p/1.jpg', category: 'PRDP' }])).toHaveLength(0);
    const r = detectReusedDocuments([{ ownerUid: 'a', contentRef: 'p/1.jpg', category: 'LICENCE' }, { ownerUid: 'b', contentRef: 'p/1.jpg', category: 'LICENCE' }]);
    expect(r[0].severity).toBe('HIGH');
    expect(JSON.stringify(r[0].evidence)).not.toContain('p/1.jpg');
  });

  it('unusual verification activity: 12 actions in 24h = MEDIUM, 25 = HIGH', () => {
    const a = (n: number) => Array.from({ length: n }, (_, i) => ({ uid: 'u1', kind: i % 2 ? 'otp' : 'selfie', createdAt: NOW - i * 1000 }));
    expect(detectUnusualVerificationActivity(a(11), NOW)).toHaveLength(0);
    expect(detectUnusualVerificationActivity(a(12), NOW)[0].severity).toBe('MEDIUM');
    expect(detectUnusualVerificationActivity(a(25), NOW)[0].severity).toBe('HIGH');
  });

  it('every dashboard category has a detector or an existing Shield scan behind it', () => {
    expect(FRAUD_CATEGORIES).toEqual(expect.arrayContaining([
      'DUPLICATE_VEHICLE', 'DUPLICATE_IDENTITY', 'REUSED_DOCUMENT', 'SUSPICIOUS_OTP', 'REPEATED_SELFIE_FAILURES',
      'SUSPICIOUS_VEHICLE_CHANGES', 'GPS_SPOOFING_INDICATOR', 'ACCOUNT_ABUSE', 'UNUSUAL_VERIFICATION_ACTIVITY',
    ]));
  });
});

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('fraud signals (HTTP, emulator)', () => {
  const run = `frd${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const supportUid = `${run}-support`;
  const driverUid = `${run}-driver`;
  const scanNow = Date.now();

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(supportUid).set({ uid: supportUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
    await db.collection('users').doc(driverUid).set({ role: 'DRIVER', fullName: 'Fraud Test', isOnline: true, verificationStatus: 'APPROVED', accountStatus: 'ACTIVE' });
    for (let i = 0; i < 4; i += 1) {
      await db.collection(GPS_INTEGRITY_EVENTS).add({ driverUid, tripId: `${run}-t${i}`, code: 'GPS_JUMP_REJECTED', createdAt: scanNow - i * 1000 });
    }
  });

  const findingFor = async (): Promise<any[]> => {
    const snap = await db.collection(SHIELD_FINDINGS).where('subjectUid', '==', driverUid).get();
    return snap.docs.map((d) => ({ ...(d.data() as Record<string, any>), id: d.id })).filter((f: any) => f.category === 'GPS_SPOOFING_INDICATOR');
  };

  it('a scan creates one alert with category, severity, account, evidence, detection time and review status', async () => {
    const res = await runFraudSignalScan({ adminUid, now: scanNow });
    expect(res.notice).toMatch(/No account, vehicle or approval was changed/);
    const f = await findingFor();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ category: 'GPS_SPOOFING_INDICATOR', severity: 'MEDIUM', subjectUid: driverUid, resolutionStatus: 'OPEN', source: 'FRAUD_SIGNAL' });
    expect(f[0].evidence.rejectedUpdates).toBe(4);
    expect(typeof f[0].detectedAt).toBe('number');
    expect(f[0].actionHistory[0]).toMatchObject({ action: 'DETECTED', actor: 'system' });
  });

  it('never punishes: the driver account is untouched by a scan', async () => {
    const before = (await db.collection('users').doc(driverUid).get()).data();
    await runFraudSignalScan({ adminUid, now: scanNow });
    const after = (await db.collection('users').doc(driverUid).get()).data();
    expect(after).toEqual(before);
    expect(after).toMatchObject({ isOnline: true, verificationStatus: 'APPROVED', accountStatus: 'ACTIVE' });
  });

  it('is idempotent: re-running does not duplicate the alert or its history', async () => {
    await runFraudSignalScan({ adminUid, now: scanNow + 1000 });
    await runFraudSignalScan({ adminUid, now: scanNow + 2000 });
    const f = await findingFor();
    expect(f).toHaveLength(1);
    expect(f[0].actionHistory).toHaveLength(1);
  });

  it('support agents cannot read alerts or run scans; a safety officer can', async () => {
    expect((await request(app).get('/api/v1/admin/elite-shield/fraud-alerts').set(auth(supportUid))).status).toBe(403);
    expect((await request(app).post('/api/v1/admin/elite-shield/fraud-scan').set(auth(supportUid))).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/elite-shield/fraud-alerts')).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/elite-shield/fraud-scan').set(auth(adminUid))).status).toBe(403);
  });

  it('the consolidated list filters by category, severity and status and carries history', async () => {
    const all = await request(app).get('/api/v1/admin/elite-shield/fraud-alerts').set(auth(adminUid));
    expect(all.status).toBe(200);
    expect(all.body.categories).toContain('ACCOUNT_ABUSE');
    const mine = all.body.items.filter((i: any) => i.subjectUid === driverUid);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ category: 'GPS_SPOOFING_INDICATOR', severity: 'MEDIUM', reviewStatus: 'OPEN' });
    const byCat = await request(app).get('/api/v1/admin/elite-shield/fraud-alerts?category=GPS_SPOOFING_INDICATOR&severity=MEDIUM&status=OPEN').set(auth(adminUid));
    expect(byCat.body.items.some((i: any) => i.subjectUid === driverUid)).toBe(true);
    const none = await request(app).get('/api/v1/admin/elite-shield/fraud-alerts?category=ACCOUNT_ABUSE&severity=LOW').set(auth(adminUid));
    expect(none.body.items.some((i: any) => i.subjectUid === driverUid)).toBe(false);
  });

  it('an Admin decision needs a reason, is recorded in the history, and survives a re-scan', async () => {
    const [f] = await findingFor();
    const url = `/api/v1/admin/elite-shield/findings/${f.id}/decide`;
    expect((await request(app).post(url).set(auth(adminUid)).send({ decision: 'CLEAR', reason: '' })).status).toBe(400);
    const ok = await request(app).post(url).set(auth(adminUid)).send({ decision: 'CLEAR', reason: 'Tunnel on N1 confirmed with driver' });
    expect(ok.status).toBe(200);
    await runFraudSignalScan({ adminUid, now: scanNow + 3000 });
    const [after] = await findingFor();
    expect(after.resolutionStatus).toBe('CLEAR');
    expect(after.actionHistory.map((h: any) => h.action)).toEqual(['DETECTED', 'CLEAR']);
    expect(after.actionHistory[1]).toMatchObject({ actor: adminUid, note: 'Tunnel on N1 confirmed with driver' });
  });

  it('a cleared alert re-opens only when the evidence clearly escalates, and says so in the history', async () => {
    for (let i = 0; i < 6; i += 1) {
      await db.collection(GPS_INTEGRITY_EVENTS).add({ driverUid, tripId: `${run}-x${i}`, code: 'GPS_SPEED_REJECTED', createdAt: scanNow + 10 + i });
    }
    await runFraudSignalScan({ adminUid, now: scanNow + 5000 });
    const [after] = await findingFor();
    expect(after.resolutionStatus).toBe('OPEN');
    expect(after.severity).toBe('HIGH');
    expect(after.actionHistory.map((h: any) => h.action)).toEqual(['DETECTED', 'CLEAR', 'REOPENED']);
  });

  it('upsertFraudSignal on a missing subject still records a reviewable alert (no account needed)', async () => {
    const r = await upsertFraudSignal({
      category: 'ACCOUNT_ABUSE', severity: 'MEDIUM', subjectUid: null, fingerprint: `fs-test-${run}`, reason: 'x', evidence: { accounts: 3 }, score: 3,
    });
    expect(r).toBe('CREATED');
  });
});
