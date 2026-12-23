/**
 * Firestore emulator proof for consent revocation and referral cash credit.
 * Isolated loopback emulator only. Fail loud if the emulator is down.
 * Do not point this suite at a live Firebase project.
 *
 * Intended isolated ports (firebase.isolated-rules.json):
 *   Firestore 127.0.0.1:18080, Auth 127.0.0.1:19099, Storage 127.0.0.1:19199
 * Intended project ID: szengo-3c533 (emulator vs cloud is selected by host env, not by inventing a demo ID).
 */
import crypto from 'crypto';
import { FieldPath } from 'firebase-admin/firestore';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { COL } from '../src/taxi/engine';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { employerConsentBody, guardianConsentBody } from './helpers/schoolConsent';
import {
  claimGrowthReferralCode,
  getOrCreateGrowthReferralCode,
  processPassengerReferralMilestone,
} from '../src/services/growth/growthProgramService';
import { confirmCashCollection } from '../src/services/tripLifecycle';

jest.setTimeout(120_000);

const ISOLATED_PROJECT_ID = 'szengo-3c533';
const ISOLATED_FIRESTORE_HOSTS = new Set(['127.0.0.1:18080', 'localhost:18080']);
const ISOLATED_AUTH_HOSTS = new Set(['127.0.0.1:19099', 'localhost:19099']);
const ISOLATED_STORAGE_HOSTS = new Set(['127.0.0.1:19199', 'localhost:19199']);

const run = `fsproof_${Date.now().toString(36)}`;
const prefixEnd = `${run}\uf8ff`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

let programsSnap: FirebaseFirestore.DocumentSnapshot | null = null;
let budgetSnap: FirebaseFirestore.DocumentSnapshot | null = null;
let emulatorReady = false;

function sha256Short(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24);
}

function requireIsolatedProofEnvironment(): void {
  const eliteEnv = String(process.env.ELITE_ENV || process.env.EG_ENV || '').trim().toUpperCase();
  if (eliteEnv === 'PRODUCTION' || eliteEnv === 'STAGING') {
    throw new Error(
      `[firestoreConsentReferralProof] ELITE_ENV='${eliteEnv}' is not allowed. This suite runs only against the isolated emulator.`
    );
  }
  if (process.env.USE_EMULATOR !== 'true') {
    throw new Error('[firestoreConsentReferralProof] USE_EMULATOR must be true. Refusing to run.');
  }
  const projectId = String(process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || '');
  if (projectId !== ISOLATED_PROJECT_ID) {
    throw new Error(
      `[firestoreConsentReferralProof] FIREBASE_PROJECT_ID='${projectId}' must equal '${ISOLATED_PROJECT_ID}'. Refusing to run.`
    );
  }
  const firestoreHost = String(process.env.FIRESTORE_EMULATOR_HOST || '');
  if (!ISOLATED_FIRESTORE_HOSTS.has(firestoreHost)) {
    throw new Error(
      `[firestoreConsentReferralProof] FIRESTORE_EMULATOR_HOST='${firestoreHost}' must be 127.0.0.1:18080. ` +
        'Refusing default 8080 and any non-isolated host.'
    );
  }
  const authHost = String(process.env.FIREBASE_AUTH_EMULATOR_HOST || '');
  if (!ISOLATED_AUTH_HOSTS.has(authHost)) {
    throw new Error(
      `[firestoreConsentReferralProof] FIREBASE_AUTH_EMULATOR_HOST='${authHost}' must be 127.0.0.1:19099.`
    );
  }
  const storageHost = String(process.env.FIREBASE_STORAGE_EMULATOR_HOST || '');
  if (!ISOLATED_STORAGE_HOSTS.has(storageHost)) {
    throw new Error(
      `[firestoreConsentReferralProof] FIREBASE_STORAGE_EMULATOR_HOST='${storageHost}' must be 127.0.0.1:19199.`
    );
  }
}

async function deleteQuery(query: FirebaseFirestore.Query): Promise<void> {
  const snap = await query.get();
  for (const doc of snap.docs) {
    await doc.ref.delete();
  }
}

async function deleteByPrefix(collection: string, field: string): Promise<void> {
  await deleteQuery(db.collection(collection).where(field, '>=', run).where(field, '<', prefixEnd));
}

async function deleteByDocIdPrefix(collection: string): Promise<void> {
  await deleteQuery(
    db.collection(collection).where(FieldPath.documentId(), '>=', run).where(FieldPath.documentId(), '<', prefixEnd)
  );
}

async function deleteDocsMentioningRun(collection: string): Promise<void> {
  const snap = await db.collection(collection).get();
  for (const doc of snap.docs) {
    const blob = `${doc.id} ${JSON.stringify(doc.data() || {})}`;
    if (blob.includes(run) || blob.includes('fsproof_')) {
      await doc.ref.delete();
    }
  }
}

async function cleanupProofDocuments(): Promise<void> {
  const prefixFields: Array<[string, string]> = [
    [COL.operators, 'uid'],
    [COL.learners, 'parentUid'],
    [COL.schoolRequests, 'parentUid'],
    [COL.schoolContracts, 'parentUid'],
    [COL.schoolContracts, 'operatorUid'],
    [COL.schoolDailyPins, 'parentUid'],
    [COL.schoolDailyPins, 'operatorUid'],
    [COL.attendance, 'operatorUid'],
    [COL.employers, 'ownerUid'],
    [COL.workRequests, 'requesterUid'],
    [COL.workRequests, 'operatorUid'],
    [COL.workContracts, 'requesterUid'],
    [COL.workContracts, 'operatorUid'],
    [COL.notifications, 'uid'],
    ['growthReferrals', 'referredUid'],
    ['growthReferrals', 'referrerUid'],
    ['growthReferralAttributions', 'referredUid'],
    ['growthReferralCodes', 'uid'],
    ['growthTransactions', 'uid'],
    ['trips', 'passengerUid'],
    ['trips', 'driverUid'],
  ];
  for (const [collection, field] of prefixFields) {
    await deleteByPrefix(collection, field);
  }
  await deleteByDocIdPrefix('users');
  await deleteByDocIdPrefix('trips');
  await deleteByDocIdPrefix('growthPassengerProfiles');
  await deleteByDocIdPrefix('growthReferralAttributions');

  // Generated IDs (learners, PINs, consent, attendance, contracts) do not use the run prefix.
  // Scan only the isolated emulator collections this suite writes.
  for (const collection of [
    COL.learners,
    COL.consentRecords,
    COL.schoolRequests,
    COL.schoolContracts,
    COL.schoolDailyPins,
    COL.attendance,
    COL.employers,
    COL.workRequests,
    COL.workContracts,
    COL.notifications,
    'growthPassengerProfiles',
    'growthIdentityFingerprints',
    'growthTransactions',
    'growthReferrals',
    'admin_audit_logs',
  ]) {
    await deleteDocsMentioningRun(collection);
  }
  await db.collection('_health').doc('firestoreConsentReferralProof').delete().catch(() => undefined);
}

async function restoreGrowthConfig(): Promise<void> {
  if (programsSnap?.exists) {
    await db.collection('growthConfig').doc('programs').set(programsSnap.data() || {});
  } else if (programsSnap) {
    await db.collection('growthConfig').doc('programs').delete().catch(() => undefined);
  }
  if (budgetSnap?.exists) {
    await db.collection('growthConfig').doc('passengerReferrerBudget').set(budgetSnap.data() || {});
  } else if (budgetSnap) {
    await db.collection('growthConfig').doc('passengerReferrerBudget').delete().catch(() => undefined);
  }
}

async function seedOperator(uid: string, service: 'SCHOOL' | 'WORK') {
  await db.collection(COL.operators).doc(uid).set({
    uid,
    accountStatus: 'ACTIVE',
    servicesApproved: [service],
    fullName: `${service} Driver`,
  });
}

async function schoolContract(parentUid: string, driverUid: string, firstName: string) {
  await seedOperator(driverUid, 'SCHOOL');
  const learnerRes = await request(app)
    .post('/api/v1/taxi/school/learners')
    .set(auth(parentUid))
    .send({ firstName, schoolName: 'Boitekong Primary', ...guardianConsentBody });
  expect(learnerRes.status).toBe(201);
  const learnerId = learnerRes.body.learnerId;
  const reqRes = await request(app)
    .post('/api/v1/taxi/school/requests')
    .set(auth(parentUid))
    .send({ learnerId, plan: 'WEEKLY' });
  expect(reqRes.status).toBe(201);
  const acceptRes = await request(app)
    .post(`/api/v1/taxi/school/requests/${reqRes.body.requestId}/accept`)
    .set(auth(driverUid))
    .send({ priceCents: 80000 });
  expect(acceptRes.status).toBe(200);
  const confirmRes = await request(app)
    .post(`/api/v1/taxi/school/contracts/${acceptRes.body.contractId}/confirm`)
    .set(auth(parentUid))
    .send({});
  expect(confirmRes.status).toBe(200);
  return { learnerId, contractId: acceptRes.body.contractId as string };
}

async function issuePin(parentUid: string, contractId: string, event: 'PICKUP' | 'DROPOFF') {
  const res = await request(app)
    .post(`/api/v1/taxi/school/contracts/${contractId}/daily-pin`)
    .set(auth(parentUid))
    .send({ event });
  expect(res.status).toBe(201);
  return res.body.pin as string;
}

async function workContract(ownerUid: string, driverUid: string) {
  await seedOperator(driverUid, 'WORK');
  const employerRes = await request(app)
    .post('/api/v1/taxi/work/employers')
    .set(auth(ownerUid))
    .send({ businessName: 'MineCo', ...employerConsentBody });
  expect(employerRes.status).toBe(201);
  const employerId = employerRes.body.employerId as string;
  const workReq = await request(app)
    .post('/api/v1/taxi/work/requests')
    .set(auth(ownerUid))
    .send({ employerId, workplace: 'Mine', pickupArea: 'Gate', plan: 'WEEKLY' });
  expect(workReq.status).toBe(201);
  const proposed = await request(app)
    .post(`/api/v1/taxi/work/requests/${workReq.body.requestId}/accept`)
    .set(auth(driverUid))
    .send({ priceCents: 50000 });
  expect(proposed.status).toBe(200);
  const confirmed = await request(app)
    .post(`/api/v1/taxi/work/contracts/${proposed.body.contractId}/confirm`)
    .set(auth(ownerUid))
    .send({});
  expect(confirmed.status).toBe(200);
  return {
    employerId,
    contractId: proposed.body.contractId as string,
    boardingCode: confirmed.body.boardingCode as string,
  };
}

describe('Firestore proof: consent revocation and referral cash credit', () => {
  beforeAll(async () => {
    requireIsolatedProofEnvironment();
    await requireFirestoreEmulator('firestoreConsentReferralProof');
    programsSnap = await db.collection('growthConfig').doc('programs').get();
    budgetSnap = await db.collection('growthConfig').doc('passengerReferrerBudget').get();
    emulatorReady = true;
  });

  afterAll(async () => {
    if (!emulatorReady) return;
    try {
      await cleanupProofDocuments();
    } finally {
      await restoreGrowthConfig();
    }
  });

  it('revokes guardian consent through the API, invalidates unused PINs, and keeps prior attendance', async () => {
    const parent = `${run}-p1`;
    const driver = `${run}-d1`;
    const otherParent = `${run}-p2`;
    const otherDriver = `${run}-d2`;
    const unused = await schoolContract(parent, driver, 'Lerato');
    const pickup = await issuePin(parent, unused.contractId, 'PICKUP');
    const dropoff = await issuePin(parent, unused.contractId, 'DROPOFF');
    const pinsBefore = await db.collection(COL.schoolDailyPins).where('learnerId', '==', unused.learnerId).get();
    expect(pinsBefore.docs.every((d) => !d.data().usedAt && !d.data().invalidatedAt)).toBe(true);

    const revoke = await request(app)
      .post(`/api/v1/taxi/school/learners/${unused.learnerId}/consent/revoke`)
      .set(auth(parent))
      .send({ reason: 'Guardian withdrew authority' });
    expect(revoke.status).toBe(200);
    expect(revoke.body.revokedBy).toBe(parent);
    expect(revoke.body.reason).toBe('Guardian withdrew authority');
    expect(revoke.body.contractIds).toContain(unused.contractId);
    expect(typeof revoke.body.revokedAt).toBe('number');

    const pinsAfter = await db.collection(COL.schoolDailyPins).where('learnerId', '==', unused.learnerId).get();
    expect(pinsAfter.docs.length).toBe(2);
    expect(pinsAfter.docs.every((d) => d.data().invalidatedAt && d.data().invalidReason === 'CONSENT_REVOKED')).toBe(true);

    const consent = await db.collection(COL.consentRecords).where('learnerId', '==', unused.learnerId).get();
    const revokedRow = consent.docs.map((d) => d.data()).find((row) => row.revoked === true);
    expect(revokedRow?.revokedBy).toBe(parent);
    expect(revokedRow?.revokeReason).toBe('Guardian withdrew authority');
    expect(revokedRow?.audit?.some((entry: any) => entry.action === 'CONSENT_REVOKED' && entry.actorUid === parent)).toBe(true);

    const replacement = await request(app)
      .post(`/api/v1/taxi/school/contracts/${unused.contractId}/daily-pin`)
      .set(auth(parent))
      .send({ event: 'DROPOFF', recover: true });
    expect(replacement.status).toBe(409);
    expect(replacement.body.code).toBe('CONSENT_REVOKED');

    for (const attempt of [
      { event: 'PICKUP', code: pickup },
      { event: 'DROPOFF', code: dropoff },
      { event: 'PICKUP', code: pickup },
      { event: 'DROPOFF', code: dropoff },
    ]) {
      const denied = await request(app)
        .post(`/api/v1/taxi/school/contracts/${unused.contractId}/attendance`)
        .set(auth(driver))
        .send(attempt);
      expect(denied.status).toBe(409);
      expect(denied.body.code).toBe('CONSENT_REVOKED');
    }
    const unusedAttendance = await db.collection(COL.attendance).where('contractId', '==', unused.contractId).get();
    expect(unusedAttendance.empty).toBe(true);

    const historyParent = `${run}-p1h`;
    const historyDriver = `${run}-d1h`;
    const history = await schoolContract(historyParent, historyDriver, 'Lerato');
    const historyPickup = await issuePin(historyParent, history.contractId, 'PICKUP');
    const historyDropoff = await issuePin(historyParent, history.contractId, 'DROPOFF');
    const recorded = await request(app)
      .post(`/api/v1/taxi/school/contracts/${history.contractId}/attendance`)
      .set(auth(historyDriver))
      .send({ event: 'PICKUP', code: historyPickup });
    expect(recorded.status).toBe(201);
    const attendanceId = recorded.body.attendanceId;
    const beforeAttendance = (await db.collection(COL.attendance).doc(attendanceId).get()).data();
    const historyRevoke = await request(app)
      .post(`/api/v1/taxi/school/learners/${history.learnerId}/consent/revoke`)
      .set(auth(historyParent))
      .send({ reason: 'Stop after pickup' });
    expect(historyRevoke.status).toBe(200);
    const afterAttendance = (await db.collection(COL.attendance).doc(attendanceId).get()).data();
    expect(afterAttendance).toEqual(beforeAttendance);
    const dropoffDenied = await request(app)
      .post(`/api/v1/taxi/school/contracts/${history.contractId}/attendance`)
      .set(auth(historyDriver))
      .send({ event: 'DROPOFF', code: historyDropoff });
    expect(dropoffDenied.status).toBe(409);
    expect(dropoffDenied.body.code).toBe('CONSENT_REVOKED');

    const other = await schoolContract(otherParent, otherDriver, 'Thabo');
    const otherPin = await issuePin(otherParent, other.contractId, 'PICKUP');
    const otherAttendance = await request(app)
      .post(`/api/v1/taxi/school/contracts/${other.contractId}/attendance`)
      .set(auth(otherDriver))
      .send({ event: 'PICKUP', code: otherPin });
    expect(otherAttendance.status).toBe(201);

    const replayRevoke = await request(app)
      .post(`/api/v1/taxi/school/learners/${unused.learnerId}/consent/revoke`)
      .set(auth(parent))
      .send({ reason: 'Again' });
    expect(replayRevoke.status).toBe(200);
    expect(replayRevoke.body.replayed).toBe(true);
  });

  it('orders revoke-before-attendance and documents a concurrent race without rewriting a prior commit', async () => {
    const parent = `${run}-p3`;
    const driver = `${run}-d3`;
    const row = await schoolContract(parent, driver, 'Naledi');
    const pickup = await issuePin(parent, row.contractId, 'PICKUP');

    const revokeFirst = await request(app)
      .post(`/api/v1/taxi/school/learners/${row.learnerId}/consent/revoke`)
      .set(auth(parent))
      .send({ reason: 'Revoke before attendance' });
    expect(revokeFirst.status).toBe(200);
    const denied = await request(app)
      .post(`/api/v1/taxi/school/contracts/${row.contractId}/attendance`)
      .set(auth(driver))
      .send({ event: 'PICKUP', code: pickup });
    expect(denied.status).toBe(409);
    expect(denied.body.code).toBe('CONSENT_REVOKED');
    const afterOrdered = await db.collection(COL.attendance).where('contractId', '==', row.contractId).get();
    expect(afterOrdered.empty).toBe(true);

    const parentB = `${run}-p4`;
    const driverB = `${run}-d4`;
    const race = await schoolContract(parentB, driverB, 'Karabo');
    const racePin = await issuePin(parentB, race.contractId, 'PICKUP');
    const [revokeRace, attendanceRace] = await Promise.all([
      request(app)
        .post(`/api/v1/taxi/school/learners/${race.learnerId}/consent/revoke`)
        .set(auth(parentB))
        .send({ reason: 'Concurrent revoke' }),
      request(app)
        .post(`/api/v1/taxi/school/contracts/${race.contractId}/attendance`)
        .set(auth(driverB))
        .send({ event: 'PICKUP', code: racePin }),
    ]);
    expect(revokeRace.status).toBe(200);
    const raceAttendance = await db.collection(COL.attendance).where('contractId', '==', race.contractId).get();
    if (attendanceRace.status === 201) {
      expect(raceAttendance.size).toBe(1);
    } else {
      expect(attendanceRace.status).toBe(409);
      expect(attendanceRace.body.code).toBe('CONSENT_REVOKED');
      expect(raceAttendance.empty).toBe(true);
    }
    const committedSize = raceAttendance.size;
    const replay = await request(app)
      .post(`/api/v1/taxi/school/contracts/${race.contractId}/attendance`)
      .set(auth(driverB))
      .send({ event: 'PICKUP', code: racePin });
    expect(replay.status).toBe(409);
    expect(['CONSENT_REVOKED', 'PIN_ALREADY_USED']).toContain(replay.body.code);
    const afterReplay = await db.collection(COL.attendance).where('contractId', '==', race.contractId).get();
    expect(afterReplay.size).toBe(committedSize);
  });

  it('revokes employer consent through the API and blocks later work boarding', async () => {
    const owner = `${run}-own`;
    const driver = `${run}-wd`;
    const row = await workContract(owner, driver);
    const pickup = await request(app)
      .post(`/api/v1/taxi/work/contracts/${row.contractId}/attendance`)
      .set(auth(driver))
      .send({ event: 'PICKUP', code: row.boardingCode });
    expect(pickup.status).toBe(201);
    const attendanceId = pickup.body.attendanceId;
    const before = (await db.collection(COL.attendance).doc(attendanceId).get()).data();

    const revoke = await request(app)
      .post(`/api/v1/taxi/work/employers/${row.employerId}/consent/revoke`)
      .set(auth(owner))
      .send({ reason: 'Authority withdrawn' });
    expect(revoke.status).toBe(200);
    expect(revoke.body.revokedBy).toBe(owner);

    const dropoff = await request(app)
      .post(`/api/v1/taxi/work/contracts/${row.contractId}/attendance`)
      .set(auth(driver))
      .send({ event: 'DROPOFF', code: row.boardingCode });
    expect(dropoff.status).toBe(409);
    expect(dropoff.body.code).toBe('CONSENT_REVOKED');
    const after = (await db.collection(COL.attendance).doc(attendanceId).get()).data();
    expect(after).toEqual(before);

    const replay = await request(app)
      .post(`/api/v1/taxi/work/employers/${row.employerId}/consent/revoke`)
      .set(auth(owner))
      .send({ reason: 'Again' });
    expect(replay.body.replayed).toBe(true);

    const ownerRace = `${run}-own2`;
    const driverRace = `${run}-wd2`;
    const race = await workContract(ownerRace, driverRace);
    const racePickup = await request(app)
      .post(`/api/v1/taxi/work/contracts/${race.contractId}/attendance`)
      .set(auth(driverRace))
      .send({ event: 'PICKUP', code: race.boardingCode });
    expect(racePickup.status).toBe(201);
    const pickupId = racePickup.body.attendanceId;
    const pickupBefore = (await db.collection(COL.attendance).doc(pickupId).get()).data();
    const [workRevokeRace, workDropoffRace] = await Promise.all([
      request(app)
        .post(`/api/v1/taxi/work/employers/${race.employerId}/consent/revoke`)
        .set(auth(ownerRace))
        .send({ reason: 'Concurrent work revoke' }),
      request(app)
        .post(`/api/v1/taxi/work/contracts/${race.contractId}/attendance`)
        .set(auth(driverRace))
        .send({ event: 'DROPOFF', code: race.boardingCode }),
    ]);
    expect(workRevokeRace.status).toBe(200);
    const dropoffRows = await db
      .collection(COL.attendance)
      .where('contractId', '==', race.contractId)
      .get();
    const dropoffDocs = dropoffRows.docs.filter((d) => d.data().event === 'DROPOFF');
    if (workDropoffRace.status === 201) {
      expect(dropoffDocs.length).toBe(1);
    } else {
      expect(workDropoffRace.status).toBe(409);
      expect(workDropoffRace.body.code).toBe('CONSENT_REVOKED');
      expect(dropoffDocs.length).toBe(0);
    }
    const pickupAfter = (await db.collection(COL.attendance).doc(pickupId).get()).data();
    expect(pickupAfter).toEqual(pickupBefore);
    const workReplay = await request(app)
      .post(`/api/v1/taxi/work/contracts/${race.contractId}/attendance`)
      .set(auth(driverRace))
      .send({ event: 'DROPOFF', code: race.boardingCode });
    expect(workReplay.status).toBe(409);
    expect(['CONSENT_REVOKED', 'ALREADY_RECORDED']).toContain(workReplay.body.code);
    const dropoffAfterReplay = (
      await db.collection(COL.attendance).where('contractId', '==', race.contractId).get()
    ).docs.filter((d) => d.data().event === 'DROPOFF');
    expect(dropoffAfterReplay.length).toBe(dropoffDocs.length);
  });

  it('credits a cash referral only with authoritative CASH_COLLECTED evidence, once', async () => {
    await db.collection('growthConfig').doc('programs').set({ passengerReferrerRewardEnabled: true }, { merge: true });
    const referrer = `${run}-ref`;
    const referred = `${run}-pax`;
    await db.collection('users').doc(referrer).set({ role: 'PASSENGER', fullName: 'Referrer', createdAt: Date.now() });
    await db.collection('users').doc(referred).set({ role: 'PASSENGER', fullName: 'Friend', createdAt: Date.now() });
    const code = (await getOrCreateGrowthReferralCode(referrer, 'PASSENGER')).code;
    expect((await claimGrowthReferralCode({ newUserUid: referred, newUserRole: 'PASSENGER', referralCode: code })).status).toBe(
      'REGISTERED'
    );
    const referralSnap = await db.collection('growthReferrals').where('referredUid', '==', referred).limit(1).get();
    const referralId = referralSnap.docs[0].id;
    const rewardTxId = sha256Short(`pax-referrer-reward:${referralId}`);

    const baseTrip = {
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      tripPaymentMethod: 'CASH',
      passengerUid: referred,
      driverUid: `${run}-cashdrv`,
      finalFareCents: 15000,
    };

    const cases: Array<{ id: string; patch: Record<string, unknown>; extra?: Record<string, unknown> }> = [
      { id: `${run}-t-completed`, patch: {} },
      { id: `${run}-t-no-at`, patch: { paymentStatus: 'CASH_COLLECTED', cashCollectedByUid: `${run}-cashdrv` } },
      { id: `${run}-t-no-uid`, patch: { paymentStatus: 'CASH_COLLECTED', cashCollectedAt: Date.now() } },
      {
        id: `${run}-t-wrong-uid`,
        patch: { paymentStatus: 'CASH_COLLECTED', cashCollectedAt: Date.now(), cashCollectedByUid: 'stranger' },
      },
      { id: `${run}-t-bool`, patch: { cashCollected: true, paymentLabel: 'Cash collected', walletAmountCents: 15000 } },
      {
        id: `${run}-t-disputed`,
        patch: {
          paymentStatus: 'CASH_COLLECTED',
          cashCollectedAt: Date.now(),
          cashCollectedByUid: `${run}-cashdrv`,
          cashDisputedAt: Date.now(),
        },
      },
      {
        id: `${run}-t-reversed`,
        patch: {
          paymentStatus: 'REVERSED',
          cashCollectedAt: Date.now(),
          cashCollectedByUid: `${run}-cashdrv`,
        },
      },
    ];

    for (const row of cases) {
      await db.collection('trips').doc(row.id).set({ ...baseTrip, tripId: row.id, ...row.patch });
      const result = await processPassengerReferralMilestone({
        tripId: row.id,
        passengerUid: referred,
        finalFareCents: 1,
        paymentMethod: 'CASH',
        paymentProvider: null,
        trip: { cashCollected: true, paymentStatus: 'PAID' },
      });
      expect(result.credited).toBe(false);
      expect((await db.collection('growthTransactions').doc(rewardTxId).get()).exists).toBe(false);
    }

    const paidTrip = `${run}-t-paid`;
    await db.collection('trips').doc(paidTrip).set({
      ...baseTrip,
      tripId: paidTrip,
      paymentStatus: 'CASH_COLLECTED',
      cashCollectedAt: Date.now(),
      cashCollectedByUid: `${run}-cashdrv`,
    });
    const first = await processPassengerReferralMilestone({
      tripId: paidTrip,
      passengerUid: referred,
      finalFareCents: 1,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(first.credited).toBe(true);
    const credited = await db.collection('growthTransactions').doc(rewardTxId).get();
    expect(credited.exists).toBe(true);
    expect(credited.data()?.tripId).toBe(paidTrip);
    expect(credited.data()?.calculation?.tripId).toBe(paidTrip);
    expect(credited.data()?.calculation?.cashCollectedByUid).toBe(`${run}-cashdrv`);
    expect(credited.data()?.uid).toBe(referrer);
    const paidTxs = await db.collection('growthTransactions').where('tripId', '==', paidTrip).get();
    expect(paidTxs.size).toBe(1);

    const second = await processPassengerReferralMilestone({
      tripId: paidTrip,
      passengerUid: referred,
      finalFareCents: 15000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(second).toEqual({ credited: false, reason: 'already_paid' });

    const concurrentReferrer = `${run}-ref2`;
    const concurrentPax = `${run}-pax2`;
    await db.collection('users').doc(concurrentReferrer).set({ role: 'PASSENGER', createdAt: Date.now() });
    await db.collection('users').doc(concurrentPax).set({ role: 'PASSENGER', createdAt: Date.now() });
    const code2 = (await getOrCreateGrowthReferralCode(concurrentReferrer, 'PASSENGER')).code;
    await claimGrowthReferralCode({ newUserUid: concurrentPax, newUserRole: 'PASSENGER', referralCode: code2 });
    const referral2 = (await db.collection('growthReferrals').where('referredUid', '==', concurrentPax).limit(1).get()).docs[0];
    const trip2 = `${run}-t-concurrent`;
    await db.collection('trips').doc(trip2).set({
      ...baseTrip,
      tripId: trip2,
      passengerUid: concurrentPax,
      paymentStatus: 'CASH_COLLECTED',
      cashCollectedAt: Date.now(),
      cashCollectedByUid: `${run}-cashdrv`,
    });
    const raced = await Promise.all([
      processPassengerReferralMilestone({
        tripId: trip2,
        passengerUid: concurrentPax,
        finalFareCents: 15000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      }),
      processPassengerReferralMilestone({
        tripId: trip2,
        passengerUid: concurrentPax,
        finalFareCents: 15000,
        paymentMethod: 'CASH',
        paymentProvider: null,
      }),
    ]);
    expect(raced.filter((row) => row.credited).length).toBe(1);
    const reward2 = sha256Short(`pax-referrer-reward:${referral2.id}`);
    expect((await db.collection('growthTransactions').doc(reward2).get()).exists).toBe(true);
    const concurrentTxs = await db.collection('growthTransactions').where('tripId', '==', trip2).get();
    expect(concurrentTxs.size).toBe(1);
    expect(concurrentTxs.docs[0].id).toBe(reward2);

    await referral2.ref.set({ referrerRewardPaid: false, rewardPaid: false }, { merge: true });
    const idempotentRetry = await processPassengerReferralMilestone({
      tripId: trip2,
      passengerUid: concurrentPax,
      finalFareCents: 15000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(idempotentRetry.credited).toBe(false);
    expect(idempotentRetry.reason).toBe('already_paid');
    const afterIdempotent = await db.collection('growthTransactions').where('tripId', '==', trip2).get();
    expect(afterIdempotent.size).toBe(1);
    expect((await db.collection('growthTransactions').doc(reward2).get()).exists).toBe(true);

    const self = `${run}-self`;
    await db.collection('users').doc(self).set({ role: 'PASSENGER', createdAt: Date.now() });
    const selfCode = (await getOrCreateGrowthReferralCode(self, 'PASSENGER')).code;
    expect((await claimGrowthReferralCode({ newUserUid: self, newUserRole: 'PASSENGER', referralCode: selfCode })).status).toBe(
      'REJECTED_SELF'
    );

    const collectTrip = `${run}-t-confirm`;
    const collectPax = `${run}-pax3`;
    const collectRef = `${run}-ref3`;
    await db.collection('users').doc(collectRef).set({ role: 'PASSENGER', createdAt: Date.now() });
    await db.collection('users').doc(collectPax).set({ role: 'PASSENGER', createdAt: Date.now() });
    const code3 = (await getOrCreateGrowthReferralCode(collectRef, 'PASSENGER')).code;
    await claimGrowthReferralCode({ newUserUid: collectPax, newUserRole: 'PASSENGER', referralCode: code3 });
    const collectReferral = (await db.collection('growthReferrals').where('referredUid', '==', collectPax).limit(1).get()).docs[0];
    const collectRewardTxId = sha256Short(`pax-referrer-reward:${collectReferral.id}`);
    await db.collection('trips').doc(collectTrip).set({
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      tripPaymentMethod: 'CASH',
      passengerUid: collectPax,
      driverUid: `${run}-cashdrv`,
      finalFareCents: 15000,
    });
    const beforeCollect = await processPassengerReferralMilestone({
      tripId: collectTrip,
      passengerUid: collectPax,
      finalFareCents: 15000,
      paymentMethod: 'CASH',
      paymentProvider: null,
    });
    expect(beforeCollect.credited).toBe(false);
    expect((await db.collection('growthTransactions').doc(collectRewardTxId).get()).exists).toBe(false);
    await confirmCashCollection(collectTrip, `${run}-cashdrv`);
    const collectedTrip = (await db.collection('trips').doc(collectTrip).get()).data();
    expect(collectedTrip?.paymentStatus).toBe('CASH_COLLECTED');
    expect(collectedTrip?.cashCollectedByUid).toBe(`${run}-cashdrv`);
    expect(typeof collectedTrip?.cashCollectedAt).toBe('number');
    const afterCollect = (await db.collection('growthReferrals').where('referredUid', '==', collectPax).limit(1).get()).docs[0].data();
    expect(afterCollect.referrerRewardPaid).toBe(true);
    expect((await db.collection('growthTransactions').doc(collectRewardTxId).get()).exists).toBe(true);
    const collectTxs = await db.collection('growthTransactions').where('tripId', '==', collectTrip).get();
    expect(collectTxs.size).toBe(1);
  });
});
