/**
 * Renewal Centre — Elite Scan validity/expiry, SA vehicle operating licence lifecycle, reminders, fleet isolation,
 * and backend authority (a client can never make a date valid). Real services against the local emulators.
 */
import request from 'supertest';

jest.mock('../src/middleware/rateLimiter', () => {
  const actual = jest.requireActual('../src/middleware/rateLimiter');
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? pass : v]));
});

import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { checkEliteDriverOnlineEligibility } from '../src/services/driverOnlineEligibility';
import {
  DEFAULT_RENEWAL_POLICY,
  assessImageQuality,
  classifyRenewal,
  mergeRenewalPolicy,
} from '../src/services/renewals/renewalPolicy';
import {
  OP_LICENCES,
  OP_LICENCE_STATE,
  RENEWAL_AUDIT,
  RenewalCentreError,
  decideOperatingLicence,
  expireEliteScanIfDue,
  fleetOperatingLicenceOverview,
  getRenewalCentre,
  operatingLicenceGate,
  submitOperatingLicence,
} from '../src/services/renewals/renewalService';
import { RENEWAL_REMINDERS, outcomeOf, reminderLevelKey, runRenewalTick } from '../src/services/renewals/renewalReminders';
import { todayJohannesburg } from '../src/validation/identity';

const DAY = 86_400_000;
const ymd = (ms: number) => todayJohannesburg(ms);
const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

describe('renewal policy (pure)', () => {
  const today = '2026-12-10';
  const cls = (approvedExpiry: string | null, submission: any = 'NONE') => classifyRenewal({ approvedExpiry, today, submission, config: DEFAULT_RENEWAL_POLICY, label: 'X' });

  it('only an approved, unexpired date is valid', () => {
    expect(cls('2027-12-10').status).toBe('VALID');
    expect(cls('2027-12-10').validNow).toBe(true);
  });
  it('is due soon inside 30 days and renewal-required inside 7', () => {
    expect(cls('2027-01-05').status).toBe('DUE_SOON');
    expect(cls('2026-12-15').status).toBe('RENEWAL_REQUIRED');
  });
  it('is expired after the date, and a pending replacement does not make it valid', () => {
    expect(cls('2026-12-01').status).toBe('EXPIRED');
    const pending = cls('2026-12-01', 'SUBMITTED');
    expect(pending.validNow).toBe(false);
  });
  it('an upload with no approved date is never valid', () => {
    const c = cls(null, 'SUBMITTED');
    expect(c.validNow).toBe(false);
    expect(c.status).toBe('AWAITING_REVIEW');
    expect(cls(null, 'REJECTED').status).toBe('REJECTED');
    expect(cls(null).validNow).toBe(false);
  });
  it('reminder policy is configurable and sanitised; defaults are 30/14/7/1/0', () => {
    expect(DEFAULT_RENEWAL_POLICY.reminderDays).toEqual([30, 14, 7, 1, 0]);
    expect(mergeRenewalPolicy({ reminderDays: [60, 3, 3, -1, 'x'] }).reminderDays).toEqual([60, 3]);
    expect(mergeRenewalPolicy({ operatingLicence: { DRIVER: 'REQUIRE', TAXI: 'bogus' } }).operatingLicence).toEqual({ DRIVER: 'REQUIRE', TAXI: 'ENFORCE', FLEET: 'ENFORCE' });
  });
  it('maps days left to a single reminder level', () => {
    const d = DEFAULT_RENEWAL_POLICY.reminderDays;
    expect(reminderLevelKey(45, d)).toBeNull();
    expect(reminderLevelKey(30, d)).toBe('D30');
    expect(reminderLevelKey(20, d)).toBe('D30');
    expect(reminderLevelKey(14, d)).toBe('D14');
    expect(reminderLevelKey(1, d)).toBe('D1');
    expect(reminderLevelKey(0, d)).toBe('D0');
    expect(reminderLevelKey(-3, d)).toBe('EXPIRED');
  });
  it('never reports a failed send as delivered', () => {
    expect(outcomeOf('SENT')).toBe('DELIVERED_TO_PROVIDER');
    expect(outcomeOf('FAILED')).toBe('FAILED');
    expect(outcomeOf('SOMETHING_NEW')).toBe('FAILED');
    expect(outcomeOf('INBOX_ONLY')).toBe('IN_APP_ONLY');
  });
  it('image quality advice does not claim OCR or approval', () => {
    const q = assessImageQuality({ mime: 'image/jpeg', width: 400, height: 300, bytes: 20_000 });
    expect(q.ocr).toBe('NOT_CONFIGURED');
    expect(q.verdict).toBe('RETAKE');
    expect(JSON.stringify(q).toLowerCase()).not.toContain('verified');
  });
});

maybe('Renewal Centre (emulator)', () => {
  const run = `rc${Date.now().toString(36)}`;
  let seq = 0;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const adminUid = `${run}-admin`;
  const supportUid = `${run}-support`;
  const path = (uid: string, name = 'ol.jpg') => `driver_documents/${uid}/${name}`;
  const nextUid = (p: string) => `${run}-${p}${(seq += 1)}`;
  const NOW = Date.now();

  async function taxiVehicle(ownerUid: string, extra: Record<string, any> = {}) {
    const id = `${run}-veh${(seq += 1)}`;
    await db.collection('taxi_vehicles').doc(id).set({ ownerUid, registration: 'CA 123-456', operatingStatus: 'ACTIVE', capacity: 15, ...extra });
    return id;
  }
  const body = (vehicleId: string, o: Record<string, any> = {}) => ({
    vehicleSource: 'TAXI_VEHICLE',
    vehicleId,
    documentNumber: `OL-${run}-${seq}`.toUpperCase(),
    issueDate: ymd(NOW - 60 * DAY),
    expiryDate: ymd(NOW + 300 * DAY),
    documentPath: path(o.owner ?? 'x', `ol-${seq}.jpg`),
    statedPlate: 'CA123456',
    ...o,
  });
  async function submitAs(owner: string, vehicleId: string, o: Record<string, any> = {}) {
    seq += 1;
    return submitOperatingLicence(owner, body(vehicleId, { owner, documentNumber: `OL-${run}-${seq}`.toUpperCase(), documentPath: path(owner, `ol-${seq}.jpg`), ...o }));
  }
  const verified = (o: Record<string, any> = {}) => ({
    documentNumber: `V-${run}`,
    issueDate: ymd(NOW - 60 * DAY),
    expiryDate: ymd(NOW + 300 * DAY),
    plate: 'CA123456',
    ...o,
  });
  const approve = (recordId: string, v: Record<string, any> = verified(), extra: Record<string, any> = {}, by = adminUid) =>
    decideOperatingLicence(by, recordId, { decision: 'APPROVE', verified: v, ...extra });

  beforeAll(async () => {
    await db.collection('admin_users').doc(adminUid).set({ uid: adminUid, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(supportUid).set({ uid: supportUid, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
  });
  afterEach(async () => {
    await db.collection('config').doc('renewalPolicy').delete();
  });

  /* ---------------------------------------------------------------- Elite Scan */
  describe('Elite Scan renewal', () => {
    const scanDriver = async (dueInDays: number, status = 'APPROVED') => {
      const uid = nextUid('es');
      await seedCompliantEliteDriver(uid, {
        isOnline: false,
        vehicleInfo: { eliteScanStatus: status },
        eliteScanLedger: { renewalDueAtMs: NOW + dueInDays * DAY, lastApprovedScanId: 'scan-x', lastApprovedAtMs: NOW - 300 * DAY },
      });
      return uid;
    };
    const eliteItem = async (uid: string) => (await getRenewalCentre(uid, NOW)).items.find((i) => i.key === 'ELITE_SCAN')!;

    it('valid, then due soon, then renewal required, then expired — with dates and a next step each time', async () => {
      const valid = await eliteItem(await scanDriver(200));
      expect(valid.status).toBe('VALID');
      expect(valid.expiryDate).toBe(ymd(NOW + 200 * DAY));
      expect(valid.verifiedAtMs).toBeGreaterThan(0);
      expect((await eliteItem(await scanDriver(20))).status).toBe('DUE_SOON');
      expect((await eliteItem(await scanDriver(3))).status).toBe('RENEWAL_REQUIRED');
      const expired = await eliteItem(await scanDriver(-2));
      expect(expired.status).toBe('EXPIRED');
      expect(expired.nextAction.length).toBeGreaterThan(10);
    });

    it('an expired approval does not silently remain approved: it is marked EXPIRED, audited, and blocks going online', async () => {
      const uid = await scanDriver(-2);
      expect((await checkEliteDriverOnlineEligibility(uid)).reasons.map((r) => r.code)).toContain('ELITE_SCAN_EXPIRED');
      expect(await expireEliteScanIfDue(uid, NOW)).toBe(true);
      expect(await expireEliteScanIfDue(uid, NOW)).toBe(false); // idempotent
      const u = (await db.collection('users').doc(uid).get()).data()!;
      expect(u.vehicleInfo.eliteScanStatus).toBe('EXPIRED');
      expect(u.eliteScanLedger.history.at(-1).event).toBe('EXPIRED');
      const elig = await checkEliteDriverOnlineEligibility(uid);
      expect(elig.eligible).toBe(false);
      expect(elig.reasons.map((r) => r.code)).toContain('ELITE_SCAN_EXPIRED');
      const audit = await db.collection(RENEWAL_AUDIT).where('subjectUid', '==', uid).get();
      expect(audit.docs.map((d) => d.get('type'))).toContain('ELITE_SCAN_EXPIRED');
    });

    it('a client-written future date or flag cannot rescue an expired scan', async () => {
      const uid = await scanDriver(-5);
      await db.collection('users').doc(uid).set({ vehicleInfo: { eliteScanExpiresAt: NOW + 900 * DAY } }, { merge: true });
      expect((await checkEliteDriverOnlineEligibility(uid)).reasons.map((r) => r.code)).toContain('ELITE_SCAN_EXPIRED');
    });

    it('an unexpired scan is not touched by the expiry sweep', async () => {
      const uid = await scanDriver(100);
      expect(await expireEliteScanIfDue(uid, NOW)).toBe(false);
    });
  });

  /* ---------------------------------------------------------------- Operating licence */
  describe('operating licence lifecycle', () => {
    it('an upload alone is NOT valid: it waits for review, and a client cannot inject an approved expiry', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const r: any = await submitOperatingLicence(owner, { ...body(veh, { owner }), approvedExpiry: '2099-01-01', status: 'APPROVED', verified: { expiryDate: '2099-01-01' } } as any);
      expect(r.status).toBe('SUBMITTED');
      const state = (await db.collection(OP_LICENCE_STATE).doc(`TAXI_VEHICLE__${veh}`).get()).data()!;
      expect(state.approvedExpiry).toBeUndefined();
      const gate = await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', NOW, mergeRenewalPolicy({ operatingLicence: { TAXI: 'REQUIRE' } }));
      expect(gate.blocked).toBe(true);
      const centre = await getRenewalCentre(owner, NOW);
      const item = centre.items.find((i) => i.category === 'OPERATING_LICENCE')!;
      expect(item.status).toBe('AWAITING_REVIEW');
      expect(item.validNow).toBe(false);
    });

    it('validates the submission (dates, number, path, vehicle ownership)', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const bad = async (o: Record<string, any>, code: string) =>
        expect(submitOperatingLicence(owner, body(veh, { owner, ...o }))).rejects.toMatchObject({ code });
      await bad({ expiryDate: '2031-02-31' }, 'INVALID_EXPIRY');
      await bad({ expiryDate: ymd(NOW - 5 * DAY) }, 'DOCUMENT_ALREADY_EXPIRED');
      await bad({ issueDate: ymd(NOW + 90 * DAY), expiryDate: ymd(NOW + 400 * DAY) }, 'ISSUE_DATE_IN_FUTURE');
      await bad({ documentNumber: '' }, 'DOCUMENT_NUMBER_REQUIRED');
      await bad({ documentPath: 'driver_documents/someone-else/x.jpg' }, 'INVALID_DOCUMENT_PATH');
      await bad({ documentPath: `driver_documents/${owner}/../other/x.jpg` }, 'INVALID_DOCUMENT_PATH');
      await expect(submitOperatingLicence(owner, { ...body(veh, { owner }), vehicleSource: 'NOPE' })).rejects.toMatchObject({ code: 'BAD_VEHICLE_SOURCE' });
    });

    it('a user cannot attach a document to a vehicle they do not own (fleet cross-access)', async () => {
      const fleetA = nextUid('fa');
      const fleetB = nextUid('fb');
      const vehA = await taxiVehicle(fleetA, { fleetId: fleetA });
      await expect(submitAs(fleetB, vehA)).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_VEHICLE' });
      await expect(submitAs(fleetB, `${run}-no-such-vehicle`)).rejects.toMatchObject({ code: 'NOT_YOUR_VEHICLE' });
    });

    it('flags a plate mismatch and a reused document number, and staff must explain before approving', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const mismatch: any = await submitAs(owner, veh, { statedPlate: 'GP999999' });
      expect(mismatch.flags).toContain('PLATE_MISMATCH');
      await expect(approve(mismatch.recordId, verified({ plate: 'GP999999' }))).rejects.toMatchObject({ code: 'FLAGS_MUST_BE_RESOLVED' });
      await expect(approve(mismatch.recordId, verified({ plate: 'GP999999' }), { acknowledgeFlagsReason: 'ok' })).rejects.toMatchObject({ code: 'FLAGS_MUST_BE_RESOLVED' });

      const a = nextUid('op');
      const b = nextUid('op');
      const va = await taxiVehicle(a);
      const vb = await taxiVehicle(b);
      const shared = `SHARED-${run}`.toUpperCase();
      await submitAs(a, va, { documentNumber: shared });
      const second: any = await submitAs(b, vb, { documentNumber: shared });
      expect(second.flags).toContain('DOCUMENT_NUMBER_USED_ELSEWHERE');
      const q = await request(app).get('/api/v1/admin/renewals/operating-licence/queue').set(auth(adminUid));
      expect(q.status).toBe(200);
      expect(q.body.items.find((i: any) => i.recordId === second.recordId).priority).toBe('HIGH');
    });

    it('same upload retried is an idempotent replay; a newer upload supersedes the pending one', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const p = path(owner, `same-${seq}.jpg`);
      const one: any = await submitOperatingLicence(owner, body(veh, { owner, documentPath: p, documentNumber: `DUP-${run}-1`.toUpperCase() }));
      const two: any = await submitOperatingLicence(owner, body(veh, { owner, documentPath: p, documentNumber: `DUP-${run}-1`.toUpperCase() }));
      expect(two.replayed).toBe(true);
      expect(two.recordId).toBe(one.recordId);
      const three: any = await submitAs(owner, veh);
      expect(three.recordId).not.toBe(one.recordId);
      expect((await db.collection(OP_LICENCES).doc(one.recordId).get()).get('status')).toBe('SUPERSEDED');
      await expect(approve(one.recordId)).rejects.toMatchObject({ code: 'ALREADY_DECIDED' });
    });

    it('staff approval: needs the dates re-entered from the document, refuses expired, blocks self-review, then the vehicle is valid with a countdown', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const sub: any = await submitAs(owner, veh);
      await expect(decideOperatingLicence(adminUid, sub.recordId, { decision: 'APPROVE' })).rejects.toMatchObject({ code: 'VERIFIED_DATES_REQUIRED' });
      await expect(approve(sub.recordId, verified({ expiryDate: ymd(NOW - DAY) }))).rejects.toMatchObject({ code: 'DOCUMENT_EXPIRED' });
      await expect(approve(sub.recordId, verified({ plate: '' }))).rejects.toMatchObject({ code: 'VERIFIED_PLATE_REQUIRED' });
      // staff who submitted cannot approve their own upload
      await db.collection(OP_LICENCES).doc(sub.recordId).set({ submittedBy: adminUid }, { merge: true });
      await expect(approve(sub.recordId)).rejects.toMatchObject({ code: 'SELF_REVIEW' });
      await db.collection(OP_LICENCES).doc(sub.recordId).set({ submittedBy: owner }, { merge: true });

      const done = await approve(sub.recordId);
      expect(done.status).toBe('APPROVED');
      const item = (await getRenewalCentre(owner, NOW)).items.find((i) => i.category === 'OPERATING_LICENCE')!;
      expect(item.status).toBe('VALID');
      expect(item.daysUntil).toBe(300);
      expect((await db.collection('taxi_vehicles').doc(veh).get()).get('operatingLicenceExpiryDate')).toBe(ymd(NOW + 300 * DAY));
      const gate = await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', NOW);
      expect(gate.blocked).toBe(false);
    });

    it('after the approved date passes the vehicle is expired and a taxi/fleet vehicle is blocked (backend gate)', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner, { fleetId: owner });
      const sub: any = await submitAs(owner, veh);
      await approve(sub.recordId);
      const later = NOW + 320 * DAY;
      const taxi = await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', later);
      expect(taxi).toMatchObject({ blocked: true, code: 'OPERATING_LICENCE_EXPIRED' });
      expect((await operatingLicenceGate('TAXI_VEHICLE', veh, 'FLEET', later)).blocked).toBe(true);
      // driver ride-hailing vehicles are tracked, not blocked, until the owner enables enforcement
      expect((await operatingLicenceGate('TAXI_VEHICLE', veh, 'DRIVER', later)).blocked).toBe(false);
      // editing the mirrored field cannot rescue it
      await db.collection('taxi_vehicles').doc(veh).set({ operatingLicenceExpiryDate: '2099-01-01' }, { merge: true });
      expect((await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', later)).blocked).toBe(true);
    });

    it('a pending replacement never makes an expired licence valid; rejection needs a reason and keeps history', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const first: any = await submitAs(owner, veh);
      await approve(first.recordId);
      const later = NOW + 330 * DAY;
      await submitOperatingLicence(owner, body(veh, { owner, documentNumber: `NEW-${run}`.toUpperCase(), documentPath: path(owner, 'new.jpg'), issueDate: ymd(later - 10 * DAY), expiryDate: ymd(later + 365 * DAY) }), later);
      const pend = await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', later);
      expect(pend.blocked).toBe(true);
      const state = (await db.collection(OP_LICENCE_STATE).doc(`TAXI_VEHICLE__${veh}`).get()).data()!;
      await expect(decideOperatingLicence(adminUid, state.pendingRecordId, { decision: 'REJECT' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
      await decideOperatingLicence(adminUid, state.pendingRecordId, { decision: 'REJECT', reason: 'Photo is blurred; re-upload the full page.' });
      const item = (await getRenewalCentre(owner, later)).items.find((i) => i.category === 'OPERATING_LICENCE')!;
      // The latest decision (rejected) leads, but expiry is never hidden and the licence is not valid.
      expect(item.status).toBe('REJECTED');
      expect(item.validNow).toBe(false);
      expect(item.nextAction).toMatch(/expired on/);
      expect((await operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', later)).blocked).toBe(true);
      expect(item.rejectionReason).toContain('blurred');
      const centre = await getRenewalCentre(owner, later);
      const events = centre.history.map((h) => h.event);
      expect(events).toEqual(expect.arrayContaining(['SUBMITTED', 'APPROVED', 'REJECT']));
      const audit = await db.collection(RENEWAL_AUDIT).where('subjectUid', '==', owner).get();
      expect(audit.docs.map((d) => d.get('type'))).toEqual(expect.arrayContaining(['OPERATING_LICENCE_SUBMITTED', 'OPERATING_LICENCE_APPROVED', 'OPERATING_LICENCE_REJECTED']));
    });

    it('a rejected first submission shows REJECTED with the reason and is not valid', async () => {
      const owner = nextUid('op');
      const veh = await taxiVehicle(owner);
      const sub: any = await submitAs(owner, veh);
      await decideOperatingLicence(adminUid, sub.recordId, { decision: 'REQUEST_CORRECTIONS', reason: 'The number on the page is cut off.' });
      const item = (await getRenewalCentre(owner, NOW)).items.find((i) => i.category === 'OPERATING_LICENCE')!;
      expect(item.validNow).toBe(false);
      expect(['ACTION_REQUIRED', 'REJECTED']).toContain(item.status);
      expect(item.rejectionReason).toContain('cut off');
      expect(item.canSubmit).toBe(true);
    });

    it('policy: TRACK_ONLY never blocks, REQUIRE blocks a vehicle with no record, ENFORCE does not', async () => {
      const veh = await taxiVehicle(nextUid('op'));
      const g = (mode: any) => operatingLicenceGate('TAXI_VEHICLE', veh, 'TAXI', NOW, mergeRenewalPolicy({ operatingLicence: { TAXI: mode } }));
      expect((await g('TRACK_ONLY')).blocked).toBe(false);
      expect((await g('ENFORCE')).blocked).toBe(false);
      expect(await g('REQUIRE')).toMatchObject({ blocked: true, code: 'OPERATING_LICENCE_MISSING' });
    });

    it('a driver whose vehicle licence is required (policy) cannot go online without an approved one', async () => {
      const uid = nextUid('dr');
      await seedCompliantEliteDriver(uid, { isOnline: false });
      await db.collection('config').doc('renewalPolicy').set({ operatingLicence: { DRIVER: 'REQUIRE' } });
      const elig = await checkEliteDriverOnlineEligibility(uid);
      expect(elig.reasons.map((r) => r.code)).toContain('OPERATING_LICENCE_MISSING');
      const sub: any = await submitOperatingLicence(uid, { ...body('', { owner: uid }), vehicleSource: 'DRIVER_VEHICLE', vehicleId: undefined, statedPlate: 'TEST001GP' });
      expect(sub.status).toBe('SUBMITTED');
      expect((await checkEliteDriverOnlineEligibility(uid)).reasons.map((r) => r.code)).toContain('OPERATING_LICENCE_PENDING_REVIEW');
      await approve(sub.recordId, verified({ plate: 'TEST001GP' }));
      expect((await checkEliteDriverOnlineEligibility(uid)).reasons.map((r) => r.code)).not.toContain('OPERATING_LICENCE_MISSING');
    });

    it('default policy leaves ordinary ride-hailing drivers unaffected (no invented legal requirement)', async () => {
      const uid = nextUid('dr');
      await seedCompliantEliteDriver(uid, { isOnline: false });
      const codes = (await checkEliteDriverOnlineEligibility(uid)).reasons.map((r) => r.code);
      expect(codes.some((c) => c.startsWith('OPERATING_LICENCE_'))).toBe(false);
    });
  });

  /* ---------------------------------------------------------------- fleet overview */
  describe('fleet-wide overview', () => {
    it('counts compliant / due soon / expired / awaiting review / rejected and never shows another fleet', async () => {
      const fleet = nextUid('fl');
      const other = nextUid('fl');
      const mk = (o = fleet) => taxiVehicle(o, { fleetId: o });
      const [vValid, vSoon, vExpired, vPending, vRejected, vNone] = await Promise.all([mk(), mk(), mk(), mk(), mk(), mk()]);
      const otherVeh = await mk(other);
      const approveWith = async (veh: string, days: number, at = NOW) => {
        const s: any = await submitAs(fleet, veh);
        await approve(s.recordId, verified({ expiryDate: ymd(at + days * DAY) }));
      };
      await approveWith(vValid, 200);
      await approveWith(vSoon, 20);
      await approveWith(vExpired, 5);
      const p: any = await submitAs(fleet, vPending);
      expect(p.status).toBe('SUBMITTED');
      const rj: any = await submitAs(fleet, vRejected);
      await decideOperatingLicence(adminUid, rj.recordId, { decision: 'REJECT', reason: 'Not the right document.' });
      void vNone;
      void otherVeh;

      const ov = await fleetOperatingLicenceOverview(fleet, NOW + 10 * DAY); // vExpired (5 days) is now expired, vSoon has 10 left
      expect(ov.rows.length).toBe(6);
      expect(ov.rows.every((r) => r.ownerUid === fleet)).toBe(true);
      expect(ov.summary).toMatchObject({ total: 6, compliant: 1, dueSoon: 1, expired: 1, awaitingReview: 1, rejected: 1, actionRequired: 1 });
      expect(ov.rows[0].classification.status).toBe('EXPIRED'); // worst first
      expect((await fleetOperatingLicenceOverview(other, NOW)).rows.length).toBe(1);
    });

    it('HTTP: a fleet only sees its own vehicles; support staff cannot review; reviewers can', async () => {
      const fleet = nextUid('fl');
      const veh = await taxiVehicle(fleet, { fleetId: fleet });
      const post = await request(app).post('/api/v1/renewals/operating-licence').set(auth(fleet)).send(body(veh, { owner: fleet }));
      expect(post.status).toBe(201);
      const dup = await request(app).post('/api/v1/renewals/operating-licence').set(auth(fleet)).send({ ...body(veh, { owner: fleet }), documentPath: path(fleet, `ol-${seq}.jpg`) });
      expect([200, 201]).toContain(dup.status);
      const mine = await request(app).get('/api/v1/renewals/operating-licence/overview').set(auth(fleet));
      expect(mine.status).toBe(200);
      expect(mine.body.rows.map((r: any) => r.vehicleId)).toEqual([veh]);
      const stranger = await request(app).get('/api/v1/renewals/operating-licence/overview').set(auth(nextUid('x')));
      expect(stranger.body.rows).toEqual([]);
      const wrong = await request(app).post('/api/v1/renewals/operating-licence').set(auth(nextUid('x'))).send(body(veh, { owner: 'x' }));
      expect(wrong.status).toBe(403);
      expect((await request(app).get('/api/v1/renewals/centre')).status).toBe(401);
      const centre = await request(app).get('/api/v1/renewals/centre').set(auth(fleet));
      expect(centre.status).toBe(200);
      expect(centre.body.ocr).toBe('NOT_CONFIGURED');
      expect(centre.body.nextRequiredAction.text.length).toBeGreaterThan(5);

      const rec = post.body.recordId;
      const asSupport = await request(app).post(`/api/v1/admin/renewals/operating-licence/${rec}/decision`).set(auth(supportUid)).send({ decision: 'APPROVE', verified: verified() });
      expect(asSupport.status).toBe(403);
      const asUser = await request(app).get('/api/v1/admin/renewals/operating-licence/queue').set(auth(fleet));
      expect([401, 403]).toContain(asUser.status);
      const asAdmin = await request(app).post(`/api/v1/admin/renewals/operating-licence/${rec}/decision`).set(auth(adminUid)).send({ decision: 'APPROVE', verified: verified() });
      expect(asAdmin.status).toBe(200);
      const overview = await request(app).get('/api/v1/admin/renewals/operating-licence/overview').query({ ownerUid: fleet }).set(auth(adminUid));
      expect(overview.body.summary.compliant).toBe(1);
    });

    it('HTTP: quality check gives advice only', async () => {
      const r = await request(app).post('/api/v1/renewals/quality-check').set(auth(nextUid('q'))).send({ mime: 'image/jpeg', width: 3000, height: 2000, bytes: 900_000, sharpness: 0.9, brightness: 0.5, fullyInFrame: true, rotationDegrees: 0 });
      expect(r.status).toBe(200);
      expect(r.body.ocr).toBe('NOT_CONFIGURED');
      expect(r.body.verdict).not.toBe('APPROVED');
    });
  });

  /* ---------------------------------------------------------------- reminders */
  describe('reminders (idempotent, honest delivery)', () => {
    const sentTo = (calls: any[], uid: string) => calls.filter((c) => c[0] === uid).length;
    const driverDue = async (days: number) => {
      const uid = nextUid('rm');
      await seedCompliantEliteDriver(uid, {
        isOnline: false,
        eliteScanLedger: { renewalDueAtMs: NOW + days * DAY, lastApprovedScanId: 's' },
      });
      return uid;
    };

    it('sends each reminder once even when the tick runs many times', async () => {
      const uid = await driverDue(14);
      const calls: any[] = [];
      const send = jest.fn(async (...a: any[]) => {
        calls.push(a);
        return 'SENT' as any;
      });
      const t1 = await runRenewalTick(NOW, { uids: [uid], send });
      const t2 = await runRenewalTick(NOW, { uids: [uid], send });
      const t3 = await runRenewalTick(NOW + 3600_000, { uids: [uid], send });
      expect(t1.reminders).toBe(1);
      expect(t2.alreadySent).toBeGreaterThanOrEqual(1);
      expect(t3.reminders).toBe(0);
      expect(sentTo(calls, uid)).toBe(1);
      const rem = await db.collection(RENEWAL_REMINDERS).where('uid', '==', uid).get();
      expect(rem.size).toBe(1);
      const d = rem.docs[0].data();
      expect(d.status).toBe('DELIVERED_TO_PROVIDER');
      expect(d.attempts.find((a: any) => a.channel === 'SMS').outcome).toBe('NOT_ATTEMPTED');
    });

    it('moves to the next level as the date approaches, one message per level, and not before 30 days', async () => {
      const far = await driverDue(60);
      const sendFar = jest.fn(async () => 'SENT' as any);
      await runRenewalTick(NOW, { uids: [far], send: sendFar });
      expect(sendFar).not.toHaveBeenCalled();

      const uid = await driverDue(20);
      const send = jest.fn(async () => 'SENT' as any);
      await runRenewalTick(NOW, { uids: [uid], send });
      await runRenewalTick(NOW + 7 * DAY, { uids: [uid], send }); // 13 days left -> D14
      await runRenewalTick(NOW + 7 * DAY + 1000, { uids: [uid], send });
      await runRenewalTick(NOW + 19 * DAY, { uids: [uid], send }); // 1 day left -> D1
      expect(send).toHaveBeenCalledTimes(3);
    });

    it('a failed send is recorded as failed (never delivered), retried, and gives up after the limit for staff', async () => {
      const uid = await driverDue(7);
      const send = jest.fn(async () => 'FAILED' as any);
      const r1 = await runRenewalTick(NOW, { uids: [uid], send });
      expect(r1.retried).toBe(1);
      let doc = (await db.collection(RENEWAL_REMINDERS).where('uid', '==', uid).get()).docs[0];
      expect(doc.get('status')).toBe('RETRY_PENDING');
      await runRenewalTick(NOW + 60_000, { uids: [uid], send });
      const r3 = await runRenewalTick(NOW + 120_000, { uids: [uid], send });
      expect(r3.failed).toBe(1);
      doc = (await db.collection(RENEWAL_REMINDERS).where('uid', '==', uid).get()).docs[0];
      expect(doc.get('status')).toBe('FAILED');
      expect(doc.get('attempts').filter((a: any) => a.channel === 'PUSH' && a.outcome === 'DELIVERED_TO_PROVIDER')).toHaveLength(0);
      const r4 = await runRenewalTick(NOW + 180_000, { uids: [uid], send });
      expect(r4.failed).toBe(1);
      expect(send).toHaveBeenCalledTimes(3); // no unbounded retries
      const staff = await request(app).get('/api/v1/admin/renewals/failed-reminders').set(auth(adminUid));
      expect(staff.body.reminders.some((x: any) => x.uid === uid)).toBe(true);
    });

    it('a provider exception is also recorded as a failure, not a delivery', async () => {
      const uid = await driverDue(1);
      const send = jest.fn(async () => {
        throw new Error('push provider down');
      });
      await runRenewalTick(NOW, { uids: [uid], send: send as any });
      const d = (await db.collection(RENEWAL_REMINDERS).where('uid', '==', uid).get()).docs[0];
      expect(d.get('status')).toBe('RETRY_PENDING');
      expect(JSON.stringify(d.get('attempts'))).toContain('push provider down');
    });

    it('an in-app-only result is shown as in-app, not as a delivered push', async () => {
      const uid = await driverDue(30);
      await runRenewalTick(NOW, { uids: [uid], send: (async () => 'INBOX_ONLY') as any });
      const d = (await db.collection(RENEWAL_REMINDERS).where('uid', '==', uid).get()).docs[0];
      expect(d.get('status')).toBe('IN_APP_ONLY');
    });

    it('expiry: marks the approved scan EXPIRED, takes the driver offline, and sends one expiry notice', async () => {
      const uid = nextUid('ex');
      await seedCompliantEliteDriver(uid, { isOnline: true, eliteScanLedger: { renewalDueAtMs: NOW - 2 * DAY, lastApprovedScanId: 's' } });
      const send = jest.fn(async () => 'SENT' as any);
      const t = await runRenewalTick(NOW, { uids: [uid], send });
      await runRenewalTick(NOW + 1000, { uids: [uid], send });
      expect(t.expiredScans).toBe(1);
      const u = (await db.collection('users').doc(uid).get()).data()!;
      expect(u.vehicleInfo.eliteScanStatus).toBe('EXPIRED');
      expect(u.isOnline).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect((send.mock.calls[0] as any[])[2].title).toMatch(/expired/i);
    });

    it('operating-licence reminders are sent per vehicle and paused while a renewal is in review', async () => {
      const owner = nextUid('ol');
      const veh = await taxiVehicle(owner);
      const sub: any = await submitAs(owner, veh);
      await approve(sub.recordId, verified({ expiryDate: ymd(NOW + 6 * DAY) }));
      const send = jest.fn(async () => 'SENT' as any);
      await runRenewalTick(NOW, { uids: [owner], send });
      expect(send).toHaveBeenCalledTimes(1);
      expect(((send.mock.calls[0] as any[])[2] as any).body).toMatch(/operating licence/i);
      // a renewal now under review stops further nagging about a still-valid licence
      await submitAs(owner, veh, { expiryDate: ymd(NOW + 700 * DAY) });
      await runRenewalTick(NOW + 5 * DAY + 1000, { uids: [owner], send }); // 1 day left would be D1
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('error type is a RenewalCentreError with an HTTP status', async () => {
    await expect(submitAs(nextUid('z'), 'nope')).rejects.toBeInstanceOf(RenewalCentreError);
  });
});
