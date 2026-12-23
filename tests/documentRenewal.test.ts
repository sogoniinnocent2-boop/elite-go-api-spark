/**
 * Document renewal (HTTP + service, emulator): submission, Admin review, approval, rejection and the eligibility
 * effect, with requirements that follow the driver's service. A submission never extends a verified date by itself.
 */
import request from 'supertest';
import { FieldValue } from 'firebase-admin/firestore';

process.env.ELITE_ENV = process.env.ELITE_ENV || 'EMULATOR_PILOT';

import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { checkEliteDriverOnlineEligibility } from '../src/services/driverOnlineEligibility';
import { enforceDocumentRestriction } from '../src/services/documentExpiryService';
import { validateRenewalDocumentPath, validateRenewalExpiry } from '../src/services/documentRenewalService';

describe('renewal validation (pure)', () => {
  const today = '2026-12-10';
  it('accepts a later future date', () => {
    expect(validateRenewalExpiry('2031-06-30', '2026-01-01', today)).toBe('2031-06-30');
  });
  it.each([
    ['not a date', 'nope', 400, 'INVALID_EXPIRY'],
    ['impossible date', '2031-02-31', 400, 'INVALID_EXPIRY'],
    ['today', '2026-12-10', 400, 'EXPIRY_NOT_IN_FUTURE'],
    ['past', '2025-01-01', 400, 'EXPIRY_NOT_IN_FUTURE'],
    ['absurdly far', '2099-01-01', 400, 'EXPIRY_TOO_FAR'],
  ])('rejects %s', (_n, value, status, code) => {
    expect(() => validateRenewalExpiry(value, null, today)).toThrow(expect.objectContaining({ status, code }));
  });
  it('rejects a date that does not move the expiry forward', () => {
    expect(() => validateRenewalExpiry('2030-01-01', '2030-01-01', today)).toThrow(expect.objectContaining({ code: 'NOT_A_RENEWAL' }));
    expect(() => validateRenewalExpiry('2029-01-01', '2030-01-01', today)).toThrow(expect.objectContaining({ code: 'NOT_A_RENEWAL' }));
  });
  it('binds the document path to the submitting driver', () => {
    expect(validateRenewalDocumentPath('driver_documents/u1/new.jpg', 'u1')).toBe('driver_documents/u1/new.jpg');
    for (const bad of ['driver_documents/u2/new.jpg', 'driver_documents/u1/../u2/x.jpg', '', 'driver_documents/u1/']) {
      expect(() => validateRenewalDocumentPath(bad, 'u1')).toThrow(expect.objectContaining({ code: 'INVALID_DOCUMENT_PATH' }));
    }
  });
});

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

maybe('document renewal flow (HTTP, emulator)', () => {
  const run = `ren${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const supportUid = `${run}-support`;
  let seq = 0;
  const FUTURE = '2031-06-30';

  const submit = (uid: string, kind: string, body: Record<string, unknown>) =>
    request(app).post(`/api/v1/driver/document-expiry/${kind}/renewal`).set(auth(uid)).send(body);
  const decide = (id: string, body: Record<string, unknown>, as = adminUid) =>
    request(app).post(`/api/v1/admin/document-renewals/${id}/decide`).set(auth(as)).send(body);
  const user = async (uid: string) => (await db.collection('users').doc(uid).get()).data() as Record<string, any>;

  async function expiredLicenceDriver(overrides: Record<string, any> = {}) {
    seq += 1;
    const uid = `${run}-d${seq}`;
    await seedCompliantEliteDriver(uid, {
      isOnline: false,
      ...overrides,
      licenceInfo: { expiryDate: '2025-01-01', prdpRequired: false, ...(overrides.licenceInfo || {}) },
    });
    await db.collection('operatingDiscs').add({ driverUid: uid, status: 'ACTIVE', expiresAt: Date.now() + 200 * 86_400_000 });
    const u = await user(uid);
    await enforceDocumentRestriction({ uid, user: u, kind: 'DRIVING_LICENCE', expiryDate: '2025-01-01' });
    return uid;
  }
  const expiredReasons = async (uid: string) =>
    (await checkEliteDriverOnlineEligibility(uid)).reasons.filter((r: any) => String(r.code).startsWith('DRIVING_LICENCE_')).map((r: any) => r.code);

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(supportUid).set({ uid: supportUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
  });

  it('submission records the new date and file but does NOT extend the verified expiry or lift the restriction', async () => {
    const uid = await expiredLicenceDriver();
    expect((await expiredReasons(uid)).length).toBeGreaterThan(0);
    const res = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/licence-renewed.jpg` });
    expect(res.status).toBe(202);
    const after = await user(uid);
    expect(after.licenceInfo.expiryDate).toBe('2025-01-01');
    expect(after.documentReview.licence.renewalStatus).toBe('SUBMITTED');
    expect(after.documentReview.licence.renewalPending).toEqual({ expiryDate: FUTURE, documentPath: `driver_documents/${uid}/licence-renewed.jpg` });
    expect(after.assignmentBlocked).toBe(true);
    expect((await expiredReasons(uid)).length).toBeGreaterThan(0);
    const queue = await db.collection('document_renewals').doc(res.body.submissionId).get();
    expect(queue.data()).toMatchObject({ driverUid: uid, kind: 'DRIVING_LICENCE', status: 'PENDING', wasExpired: true });
  });

  it('refuses bad submissions with a reason code', async () => {
    const uid = await expiredLicenceDriver();
    const path = `driver_documents/${uid}/new.jpg`;
    const cases: Array<[string, Record<string, unknown>, number, string]> = [
      ['DRIVING_LICENCE', { expiryDate: '2020-01-01', documentPath: path }, 400, 'EXPIRY_NOT_IN_FUTURE'],
      ['DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: 'driver_documents/someone-else/x.jpg' }, 400, 'INVALID_DOCUMENT_PATH'],
      ['DRIVING_LICENCE', { expiryDate: FUTURE }, 400, 'INVALID_DOCUMENT_PATH'],
      ['DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/licence.jpg` }, 409, 'SAME_DOCUMENT'],
      ['OPERATING_DISC', { expiryDate: FUTURE, documentPath: path }, 400, 'USE_DISC_SERVICE'],
      ['PASSPORT', { expiryDate: FUTURE, documentPath: path }, 400, 'UNKNOWN_KIND'],
    ];
    for (const [kind, body, status, code] of cases) {
      const r = await submit(uid, kind, body);
      expect([kind, r.status, r.body.code]).toEqual([kind, status, code]);
    }
    expect((await user(uid)).documentReview.licence.renewalStatus).toBeUndefined();
  });

  it('requirements follow the service: PrDP cannot be renewed where it is not required, can where it is', async () => {
    const elite = await expiredLicenceDriver({ licenceInfo: { prdpRequired: false } });
    await db.collection('users').doc(elite).update({ 'licenceInfo.prdpExpiryDate': FieldValue.delete() });
    const no = await submit(elite, 'PRDP', { expiryDate: FUTURE, documentPath: `driver_documents/${elite}/prdp.jpg` });
    expect([no.status, no.body.code]).toEqual([409, 'NOT_REQUIRED_FOR_SERVICE']);

    const taxi = await expiredLicenceDriver({ licenceInfo: { prdpRequired: true, prdpExpiryDate: '2025-02-01' } });
    const yes = await submit(taxi, 'PRDP', { expiryDate: FUTURE, documentPath: `driver_documents/${taxi}/prdp-new.jpg` });
    expect(yes.status).toBe(202);
    expect((await user(taxi)).documentReview.prdp.renewalStatus).toBe('SUBMITTED');
  });

  it('only a driver can submit, and only one renewal per document can wait at a time', async () => {
    const paxUid = `${run}-pax`;
    await db.collection('users').doc(paxUid).set({ role: 'PASSENGER' });
    const forbidden = await submit(paxUid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${paxUid}/x.jpg` });
    expect(forbidden.status).toBe(403);
    const uid = await expiredLicenceDriver();
    expect((await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/a.jpg` })).status).toBe(202);
    const dup = await submit(uid, 'DRIVING_LICENCE', { expiryDate: '2032-01-01', documentPath: `driver_documents/${uid}/b.jpg` });
    expect([dup.status, dup.body.code]).toEqual([409, 'ALREADY_PENDING']);
  });

  it('approval writes the new date, clears the restriction and restores eligibility; the driver is not forced online', async () => {
    const uid = await expiredLicenceDriver();
    const sub = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/licence-renewed.jpg` });
    const list = await request(app).get('/api/v1/admin/document-renewals').set(auth(adminUid));
    expect(list.status).toBe(200);
    expect(list.body.items.some((i: any) => i.submissionId === sub.body.submissionId)).toBe(true);

    const ok = await decide(sub.body.submissionId, { decision: 'APPROVED' });
    expect(ok.status).toBe(200);
    expect(ok.body.restrictionCleared).toBe(true);
    const after = await user(uid);
    expect(after.licenceInfo).toMatchObject({ expiryDate: FUTURE, licenceReviewStatus: 'APPROVED', licenceDocumentPath: `driver_documents/${uid}/licence-renewed.jpg` });
    expect(after.documentReview.licence).toMatchObject({ status: 'APPROVED', renewalStatus: 'APPROVED' });
    expect(after.documentReview.licence.renewalPending).toBeUndefined();
    expect(after.documentRestriction).toBeUndefined();
    expect(after.assignmentBlocked).toBe(false);
    expect(after.isOnline).toBe(false);
    expect(await expiredReasons(uid)).toEqual([]);
    const history = after.documentReview.licence.renewalHistory.map((h: any) => h.status);
    expect(history).toEqual(['SUBMITTED', 'APPROVED']);
  });

  it('approval keeps the restriction while another mandatory document is still expired', async () => {
    const uid = await expiredLicenceDriver({ vehicleInfo: { licenceDiscExpiryDate: '2025-03-01', licenceDiscReviewStatus: 'APPROVED', licenceDiscRequired: true } });
    const sub = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/l.jpg` });
    const ok = await decide(sub.body.submissionId, { decision: 'APPROVED' });
    expect(ok.body.restrictionCleared).toBe(false);
    const after = await user(uid);
    expect(after.licenceInfo.expiryDate).toBe(FUTURE);
    expect(after.documentRestriction).toBeTruthy();
    expect(after.assignmentBlocked).toBe(true);
  });

  it('rejection needs a reason, keeps the old (expired) date and restriction, and the driver may resubmit', async () => {
    const uid = await expiredLicenceDriver();
    const sub = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/blurry.jpg` });
    expect((await decide(sub.body.submissionId, { decision: 'REJECTED', reason: 'no' })).status).toBe(400);
    expect((await decide(sub.body.submissionId, { decision: 'REJECTED', reason: 'Photo is blurry, retake it' })).status).toBe(200);
    const after = await user(uid);
    expect(after.licenceInfo.expiryDate).toBe('2025-01-01');
    expect(after.documentRestriction).toBeTruthy();
    expect(after.documentReview.licence.renewalStatus).toBe('REJECTED');
    expect(after.documentReview.licence.renewalPending).toBeUndefined();
    expect((await expiredReasons(uid)).length).toBeGreaterThan(0);
    const again = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/sharp.jpg` });
    expect(again.status).toBe(202);
  });

  it('a decision can only be made once; support agents cannot review; decisions are audited', async () => {
    const uid = await expiredLicenceDriver();
    const sub = await submit(uid, 'DRIVING_LICENCE', { expiryDate: FUTURE, documentPath: `driver_documents/${uid}/z.jpg` });
    const id = sub.body.submissionId;
    expect((await decide(id, { decision: 'APPROVED' }, supportUid)).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/document-renewals').set(auth(supportUid))).status).toBe(403);
    expect((await decide(id, { decision: 'MAYBE' })).status).toBe(400);
    expect((await decide(id, { decision: 'APPROVED' })).status).toBe(200);
    const second = await decide(id, { decision: 'REJECTED', reason: 'changed my mind' });
    expect([second.status, second.body.code]).toEqual([409, 'ALREADY_DECIDED']);
    expect((await decide('does-not-exist', { decision: 'APPROVED' })).status).toBe(404);
    const audit = await db.collection('admin_audit_logs').where('targetId', '==', id).get();
    expect(audit.docs.map((d) => d.data().action)).toContain('DOCUMENT_RENEWAL_APPROVED');
  });

  it('approval is re-validated: a date that has been overtaken by a newer record is refused', async () => {
    const uid = await expiredLicenceDriver();
    const sub = await submit(uid, 'DRIVING_LICENCE', { expiryDate: '2028-01-01', documentPath: `driver_documents/${uid}/m.jpg` });
    await db.collection('users').doc(uid).update({ 'licenceInfo.expiryDate': '2030-01-01' });
    const r = await decide(sub.body.submissionId, { decision: 'APPROVED' });
    expect([r.status, r.body.code]).toEqual([409, 'NOT_A_RENEWAL']);
    expect((await user(uid)).licenceInfo.expiryDate).toBe('2030-01-01');
  });
});
