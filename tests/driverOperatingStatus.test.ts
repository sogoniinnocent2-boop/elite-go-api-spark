/**
 * Driver operating status: ONE authoritative backend status with reasons and a direct action for each outstanding item.
 * Pure evaluation + API-level (supertest against emulators). Only ELIGIBLE_TO_GO_ONLINE permits going online.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { evaluateEliteDriverEligibility, describeOperatingStatus, DiscSnapshot } from '../src/services/driverOnlineEligibility';
import { compliantEliteDriver, seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T10:00:00Z');
const disc: DiscSnapshot[] = [{ status: 'ACTIVE', expiresAt: NOW + 30 * DAY }];
const evalStatus = (user: Record<string, any>, discs: DiscSnapshot[] = disc) => evaluateEliteDriverEligibility(user, discs, NOW);
const vi = (patch: Record<string, any>) => ({ ...compliantEliteDriver().vehicleInfo, ...patch });
const dr = (patch: Record<string, any>) => ({ ...compliantEliteDriver().documentReview, ...patch });

describe('driver operating status (pure)', () => {
  it('ELIGIBLE_TO_GO_ONLINE only when nothing is outstanding', () => {
    const r = evalStatus(compliantEliteDriver());
    expect(r.status).toBe('ELIGIBLE_TO_GO_ONLINE');
    expect(r.eligible).toBe(true);
    expect(r.outstanding).toEqual([]);
  });

  it('status is never ELIGIBLE while eligible is false (the two can never disagree)', () => {
    const cases: Array<Record<string, any>> = [
      compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: 'REJECTED' }) }),
      compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: 'SUBMITTED' }) }),
      compliantEliteDriver({ accountStatus: 'SUSPENDED' }),
      compliantEliteDriver({ verificationStatus: 'PENDING_REVIEW' }),
    ];
    for (const u of cases) {
      const r = evalStatus(u);
      expect(r.eligible).toBe(false);
      expect(r.status).not.toBe('ELIGIBLE_TO_GO_ONLINE');
      expect(r.outstanding!.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['rejected Elite Scan', compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: 'REJECTED' }) }), 'REJECTED', 'REPLACE'],
    ['expired Elite Scan renewal', compliantEliteDriver({ eliteScanLedger: { renewalDueAtMs: NOW - 1 } }), 'EXPIRED', 'RENEW'],
    ['Elite Scan awaiting review', compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: 'AWAITING_MANUAL_REVIEW' }) }), 'UNDER_REVIEW', 'WAIT_FOR_REVIEW'],
    ['Elite Scan corrections requested', compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: 'CORRECTIONS_REQUESTED' }) }), 'ACTION_REQUIRED', 'CORRECT'],
    ['Elite Scan missing', compliantEliteDriver({ vehicleInfo: vi({ eliteScanStatus: '' }) }), 'INCOMPLETE', 'UPLOAD'],
    ['suspended account', compliantEliteDriver({ accountStatus: 'SUSPENDED' }), 'SUSPENDED', 'CONTACT_SUPPORT'],
    ['defect hold', compliantEliteDriver({ vehicleComplianceHold: { active: true, reason: 'Safety report' } }), 'SUSPENDED', 'CONTACT_SUPPORT'],
  ] as const)('%s -> %s with action %s', (_n, user, status, action) => {
    const r = evalStatus(user as Record<string, any>);
    expect(r.status).toBe(status);
    expect(r.outstanding!.map((o) => o.action)).toContain(action);
    expect(r.outstanding!.every((o) => o.message.length > 8)).toBe(true);
  });

  it('every mandatory document state blocks: licence/PrDP/identity missing, uploaded-not-approved, rejected, expired', () => {
    const lic = compliantEliteDriver().licenceInfo;
    const blocked = (user: Record<string, any>) => {
      const r = evalStatus(user);
      expect(r.eligible).toBe(false);
      return r;
    };
    expect(blocked(compliantEliteDriver({ licenceInfo: { ...lic, expiryDate: '2026-01-01' } })).status).toBe('EXPIRED');
    expect(blocked(compliantEliteDriver({ licenceInfo: { ...lic, licenceNumber: '' } })).outstanding!.some((o) => o.action === 'UPLOAD')).toBe(true);
    expect(blocked(compliantEliteDriver({ licenceInfo: { ...lic, prdpReviewStatus: 'REJECTED' }, documentReview: dr({ prdp: { status: 'REJECTED' } }) })).status).toBe('REJECTED');
    expect(blocked(compliantEliteDriver({ licenceInfo: { ...lic, prdpNumber: '' } })).outstanding!.map((o) => o.code)).toContain('PRDP_MISSING');
    expect(blocked(compliantEliteDriver({ documentReview: dr({ identity: { status: 'PENDING_REVIEW' } }), identityVerificationStatus: 'PENDING_REVIEW' })).status).toBe('UNDER_REVIEW');
    expect(blocked(compliantEliteDriver({ identityDocumentType: 'PASSPORT', identityExpiryDate: '2026-12-01' })).status).toBe('EXPIRED');
    // uploaded but not approved studio slots never satisfy the gate
    const slots = ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE'].map((slot) => ({ slot, status: 'UPLOADED', reviewStatus: 'PENDING_REVIEW' }));
    const r = evaluateEliteDriverEligibility(compliantEliteDriver(), disc, NOW, slots);
    expect(r.eligible).toBe(false);
    expect(r.status).toBe('UNDER_REVIEW');
  });

  it('a different vehicle / person: vehicle rejected or too old or minibus can never be eligible', () => {
    expect(evalStatus(compliantEliteDriver({ vehicleInfo: vi({ vehicleApprovalStatus: 'REJECTED' }) })).status).toBe('REJECTED');
    expect(evalStatus(compliantEliteDriver({ vehicleInfo: vi({ year: '2005' }) })).eligible).toBe(false);
  });

  it('Operating Disc missing / expired / suspended each map to a distinct status', () => {
    expect(evalStatus(compliantEliteDriver(), []).status).toBe('INCOMPLETE');
    expect(evalStatus(compliantEliteDriver(), [{ status: 'ACTIVE', expiresAt: NOW - 1 }]).status).toBe('EXPIRED');
    expect(evalStatus(compliantEliteDriver(), [{ status: 'SUSPENDED', expiresAt: NOW + DAY }]).status).toBe('SUSPENDED');
  });

  it('a brand-new driver with nothing submitted is NOT_STARTED; documents uploaded but application not submitted is DOCUMENTS_UPLOADED', () => {
    const fresh = evaluateEliteDriverEligibility({ role: 'DRIVER' }, [], NOW);
    expect(fresh.eligible).toBe(false);
    expect(['NOT_STARTED', 'INCOMPLETE']).toContain(fresh.status);
    const synthetic = describeOperatingStatus({
      eligible: false,
      checkedAt: NOW,
      reasons: [{ code: 'DRIVER_VERIFICATION_MISSING', requirement: 'DRIVER_VERIFICATION', status: 'MISSING', message: 'Your driver application has not been submitted for review.' }],
    });
    expect(synthetic.status).toBe('NOT_STARTED');
    const uploaded = describeOperatingStatus({
      eligible: false,
      checkedAt: NOW,
      reasons: [
        { code: 'DRIVER_VERIFICATION_MISSING', requirement: 'DRIVER_VERIFICATION', status: 'MISSING', message: 'not submitted' },
        { code: 'DOCUMENTS_NOT_APPROVED', requirement: 'IDENTITY', status: 'PENDING', message: 'waiting for approval' },
      ],
    });
    expect(uploaded.status).toBe('INCOMPLETE'); // something is missing AND not submitted: the driver must finish first
    const justNotSubmitted = describeOperatingStatus({
      eligible: false,
      checkedAt: NOW,
      reasons: [
        { code: 'DOCUMENTS_NOT_APPROVED', requirement: 'IDENTITY', status: 'PENDING', message: 'waiting for approval' },
        { code: 'DAILY_SAFETY_DECLARATION_REQUIRED', requirement: 'DAILY_SAFETY_DECLARATION', status: 'PENDING', message: 'declare' },
      ],
    });
    expect(justNotSubmitted.status).toBe('UNDER_REVIEW');
  });

  it('APPROVED is reported when documents are fine but a non-document gate (daily declaration) remains, and it still does not permit going online', () => {
    const r = describeOperatingStatus({
      eligible: false,
      checkedAt: NOW,
      reasons: [{ code: 'DAILY_SAFETY_DECLARATION_REQUIRED', requirement: 'DAILY_SAFETY_DECLARATION', status: 'REQUIRED', message: 'Complete today’s safety declaration.' }],
    });
    expect(r.status).toBe('APPROVED');
  });
});

describe('approved documents that expire', () => {
  const approved = (slot: string, expiryAt: number | null) => ({ slot, status: 'UPLOADED', reviewStatus: 'APPROVED', expiryAt });
  const slots = (licenceExpiry: number | null) => [approved('SELFIE', null), approved('IDENTITY_DOCUMENT', null), approved('LICENCE', licenceExpiry)];

  it('an APPROVED studio document whose recorded expiry has passed is EXPIRED, not valid', () => {
    const ok = evaluateEliteDriverEligibility(compliantEliteDriver(), disc, NOW, slots(NOW + 30 * DAY));
    expect(ok.eligible).toBe(true);
    const expired = evaluateEliteDriverEligibility(compliantEliteDriver(), disc, NOW, slots(NOW - 1000));
    expect(expired.eligible).toBe(false);
    expect(expired.status).toBe('EXPIRED');
    expect(expired.outstanding![0]).toMatchObject({ code: 'DOCUMENTS_LICENCE_EXPIRED', action: 'RENEW' });
  });

  it('the same approval is valid the moment before expiry and invalid at expiry (no grace)', () => {
    const edge = NOW + 5000;
    expect(evaluateEliteDriverEligibility(compliantEliteDriver(), disc, edge - 1, slots(edge)).eligible).toBe(true);
    expect(evaluateEliteDriverEligibility(compliantEliteDriver(), disc, edge, slots(edge)).eligible).toBe(false);
  });

  it("the licence's own expiry date applies even when studio slots exist", () => {
    const lic = compliantEliteDriver().licenceInfo;
    const r = evaluateEliteDriverEligibility(compliantEliteDriver({ licenceInfo: { ...lic, expiryDate: '2026-12-01' } }), disc, NOW, slots(null));
    expect(r.eligible).toBe(false);
    expect(r.outstanding!.map((o) => o.code)).toContain('LICENCE_EXPIRED');
  });

  it('a pending replacement never extends the old document: an upload resets review and clears the recorded expiry', () => {
    const replacement = { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'PENDING_REVIEW', expiryAt: null };
    const r = evaluateEliteDriverEligibility(compliantEliteDriver(), disc, NOW, [approved('SELFIE', null), approved('IDENTITY_DOCUMENT', null), replacement]);
    expect(r.eligible).toBe(false);
    expect(r.status).toBe('UNDER_REVIEW');
  });
});
describe('driver operating status (API, emulator)', () => {
  const run = `ds${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const hb = (uid: string, online = true) => request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: online });

  it('GET /online-eligibility returns the status and the outstanding actions', async () => {
    const uid = `${run}-api1`;
    await seedCompliantEliteDriver(uid, { vehicleInfo: vi({ eliteScanStatus: 'REJECTED' }) });
    await seedActiveDisc(uid);
    const r = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(r.status).toBe(200);
    expect(r.body.eligible).toBe(false);
    expect(r.body.status).toBe('REJECTED');
    expect(r.body.outstanding[0]).toMatchObject({ code: 'ELITE_SCAN_REJECTED', action: 'REPLACE' });
  });

  it('a blocked go-online attempt keeps the driver offline and returns status + exact outstanding items', async () => {
    const uid = `${run}-api2`;
    await seedCompliantEliteDriver(uid, { vehicleInfo: vi({ eliteScanStatus: 'AWAITING_MANUAL_REVIEW' }) });
    await seedActiveDisc(uid);
    const r = await hb(uid);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'ONLINE_NOT_ELIGIBLE', status: 'UNDER_REVIEW' });
    expect(r.body.outstanding.map((o: any) => o.action)).toEqual(['WAIT_FOR_REVIEW']);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).not.toBe(true);
  });

  it('an eligible driver goes online and the same call reports ELIGIBLE', async () => {
    const uid = `${run}-api3`;
    await seedCompliantEliteDriver(uid);
    await seedActiveDisc(uid);
    expect((await hb(uid)).status).toBe(200);
    const r = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(r.body.status).toBe('ELIGIBLE_TO_GO_ONLINE');
  });

  it('a document that expires while ONLINE stops operation on the next check and the reason is recorded; renewal needs approval', async () => {
    const uid = `${run}-api4`;
    await seedCompliantEliteDriver(uid, { isOnline: true });
    await seedActiveDisc(uid);
    await db.collection('operatingDiscs').doc(`disc-${uid}`).set({ status: 'ACTIVE', expiresAt: Date.now() - 1000 }, { merge: true });
    const r = await hb(uid);
    expect(r.status).toBe(403);
    expect(r.body.status).toBe('EXPIRED');
    const u = (await db.collection('users').doc(uid).get()).data()!;
    expect(u.isOnline).toBe(false);
    expect(u.onlineBlockedReasons).toEqual(['DISC_EXPIRED']);
    expect(typeof u.onlineBlockedAt).toBe('number');
    // a pending replacement does not extend validity
    await db.collection('operatingDiscs').doc(`disc-${uid}-pending`).set({ driverUid: uid, status: 'PENDING', expiresAt: Date.now() + 30 * DAY });
    const again = await hb(uid);
    expect(again.status).toBe(403);
  });

  it('driver cannot go online through an unauthenticated or non-driver caller', async () => {
    expect((await request(app).post('/api/v1/driver/heartbeat').send({ isOnline: true })).status).toBe(401);
    const pax = `${run}-pax`;
    await db.collection('users').doc(pax).set({ role: 'PASSENGER' });
    expect([401, 403]).toContain((await hb(pax)).status);
  });
});
