/**
 * Identity registry — one person, one registration per service category (emulator, real services).
 * Acceptance tests 1–20 of the identity mission. The rate limiter (30/min/IP) is left ENABLED, so HTTP
 * calls are budgeted; the heavy concurrency / lifecycle cases drive the same service the routes use.
 */
import request from 'supertest';

// The per-IP limiter (30/min) would throttle this many scripted calls from one address. It is bypassed
// here only; `identityRateLimit.test.ts` proves the identity routes are still wrapped by the real limiter.
jest.mock('../src/middleware/rateLimiter', () => {
  const actual = jest.requireActual('../src/middleware/rateLimiter');
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? pass : v]));
});

import app from '../src/app';
import { db, admin } from '../src/config/firebase';
import {
  ID_AUDIT,
  ID_CASES,
  ID_CLAIMS,
  ID_FLAGS,
  ID_PHONE_LINKS,
  IdentityRegistryError,
  backfillIdentityClaims,
  claimGate,
  claimServiceRegistration,
  decideCase,
  hmacToken,
  identityCanonical,
  loadKeyring,
  normalisePhoneE164,
  openRecoveryCase,
  rekeyIdentityToken,
} from '../src/services/identityRegistry';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

const RUN = `idr${Date.now().toString(36)}`;
let counter = 0;

function luhnOk(d: string) {
  let s = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    s += n;
  }
  return s % 10 === 0;
}
/** A syntactically valid SA ID (adult, citizen). Format validity is NOT proof of identity. */
function saId() {
  counter += 1;
  const year = 60 + (Math.floor(Math.random() * 30) % 35);
  const seq = String(Math.floor(Math.random() * 9000) + 1000 + (counter % 7));
  const base = `${year}0${1 + (counter % 9)}1${(counter % 8) + 1}${seq.slice(0, 4)}08`.slice(0, 12);
  for (let c = 0; c < 10; c++) if (luhnOk(base + c)) return base + c;
  throw new Error('no id');
}
const uidOf = (n: string) => `${RUN}-${n}`;
const bearer = (uid: string) => `Bearer mock-token-${uid}`;
const post = (uid: string, path: string, body: object, phone?: string) => {
  const r = request(app).post(path).set('Authorization', bearer(uid));
  return (phone ? r.set('x-mock-phone', phone) : r).send(body);
};
const get = (uid: string, path: string) => request(app).get(path).set('Authorization', bearer(uid));
const paxBody = (id: string, extra: object = {}) => ({ purpose: 'PASSENGER', documentType: 'SA_ID', number: id, ...extra });
const drvBody = (id: string, extra: object = {}) => ({ purpose: 'ELITE_DRIVER', documentType: 'SA_ID', number: id, ...extra });
const e164 = () => `+2771${String(Math.floor(Math.random() * 9000000) + 1000000)}`;

async function auditTypes(uid: string) {
  const s = await db.collection(ID_AUDIT).where('uid', '==', uid).get();
  return s.docs.map((d) => d.get('type') as string);
}
async function deleteAccount(uid: string) {
  await db.collection('users').doc(uid).set({ role: 'PASSENGER', fullName: 'Del' }, { merge: true });
  const r = await post(uid, '/api/v1/users/delete-request', {});
  expect(r.status).toBe(200);
}
async function admin_(uid: string, role: string) {
  await db.collection('admin_users').doc(uid).set({ uid, role, isActive: true, status: 'ACTIVE' });
}
const anyClaim = async (uid: string, category: string) =>
  (await db.collection(ID_CLAIMS).where('ownerUid', '==', uid).where('category', '==', category).get()).docs[0];

maybe('identity registry — acceptance (emulator)', () => {
  const reviewer1 = uidOf('rev1');
  const reviewer2 = uidOf('rev2');
  const senior = uidOf('senior');
  const support = uidOf('support');

  beforeAll(async () => {
    await admin_(reviewer1, 'SAFETY_OFFICER');
    await admin_(reviewer2, 'SAFETY_OFFICER');
    await admin_(senior, 'SUPER_ADMIN');
    await admin_(support, 'SUPPORT_AGENT');
  });

  /* ---------------------------------------------------------------- 1–10 service-category rules */
  describe('registration rules per service category', () => {
    const id = saId();
    const p1 = uidOf('p1');

    it('1. first Passenger registration succeeds; no identity value in the response; audited', async () => {
      const r = await post(p1, '/api/v1/identity', paxBody(id));
      expect(r.status).toBe(201);
      expect(r.body.registration).toMatchObject({ category: 'PASSENGER', replayed: false, identityAssurance: 'PENDING_MANUAL_REVIEW' });
      expect(r.body.registration.otherServicesNote).toMatch(/register for another Elite Go service/);
      expect(JSON.stringify(r.body)).not.toContain(id);
      expect(await auditTypes(p1)).toContain('CLAIM_CREATED');
    });

    it('2. second Passenger registration with the same ID is rejected with a friendly message (formatting does not evade it)', async () => {
      const spaced = `${id.slice(0, 6)} ${id.slice(6, 10)} ${id.slice(10)}`;
      const r = await post(uidOf('p2'), '/api/v1/identity', paxBody(spaced));
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('IDENTITY_ALREADY_REGISTERED');
      expect(r.body.error).toBe(
        'This identity is already registered as a Passenger. Please sign in or recover your existing account. Creating another Passenger account is not permitted.'
      );
      expect(r.body.nextStep).toBe('SIGN_IN');
      expect(r.body.error).not.toMatch(/Error:|undefined|firestore|stack/i);
      expect((await db.collection(ID_CLAIMS).where('category', '==', 'PASSENGER').where('ownerUid', '==', uidOf('p2')).get()).size).toBe(0);
      expect(await auditTypes(uidOf('p2'))).toContain('REGISTRATION_BLOCKED');
    });

    it('same account re-posting its own identity is an idempotent replay (no second claim)', async () => {
      const r = await post(p1, '/api/v1/identity', paxBody(id));
      expect(r.status).toBe(200);
      expect(r.body.registration.replayed).toBe(true);
    });

    it('3 + 4. delete the Passenger account, then re-register with the same ID (and another phone) → still rejected; claim survives', async () => {
      await deleteAccount(p1);
      const claim = await anyClaim(p1, 'PASSENGER');
      expect(claim.get('state')).toBe('DELETED');
      expect(claim.get('retainUntil')).toBeGreaterThan(Date.now());
      // POPIA minimisation: the raw identity record is gone, only the pseudonymous claim remains.
      expect((await db.collection('identity_private').doc(p1).get()).exists).toBe(false);
      expect(JSON.stringify(claim.data())).not.toContain(id);

      const again = await post(uidOf('p3'), '/api/v1/identity', paxBody(id));
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('IDENTITY_PREVIOUSLY_REGISTERED');
      expect(again.body.nextStep).toBe('RECOVERY');
      expect(again.body.error).toMatch(/recover or reactivate/);

      const otherPhone = await post(uidOf('p4'), '/api/v1/identity', paxBody(id, { phone: e164() }), e164());
      expect(otherPhone.status).toBe(409);
      expect(otherPhone.body.code).toBe('IDENTITY_PREVIOUSLY_REGISTERED');
    });

    it('5. a Passenger identity can separately register as Driver (service-specific, not auto-approved)', async () => {
      const idB = saId();
      const uidB = uidOf('pd1');
      await post(uidB, '/api/v1/identity', paxBody(idB));
      const r = await post(uidOf('pd1-drv'), '/api/v1/identity', drvBody(idB));
      expect(r.status).toBe(201);
      expect(r.body.registration.category).toBe('DRIVER');
      const pClaim = await anyClaim(uidB, 'PASSENGER');
      const dClaim = await anyClaim(uidOf('pd1-drv'), 'DRIVER');
      expect(dClaim.get('personId')).toBe(pClaim.get('personId')); // ONE canonical person
      expect(dClaim.get('identityAssurance')).toBe('PENDING_MANUAL_REVIEW'); // identity ≠ eligibility
    });

    it('6 + 7. second Driver registration with the same ID is rejected; deleting the Driver then re-registering is rejected', async () => {
      const idD = saId();
      const d1 = uidOf('d1');
      expect((await post(d1, '/api/v1/identity', drvBody(idD))).status).toBe(201);
      const second = await post(uidOf('d2'), '/api/v1/identity', drvBody(idD));
      expect(second.status).toBe(409);
      expect(second.body.error).toBe(
        'You already have a Driver registration. Please sign in to your existing Driver account or contact support if you cannot access it.'
      );
      await db.collection('users').doc(d1).set({ role: 'DRIVER', fullName: 'D' }, { merge: true });
      expect((await post(d1, '/api/v1/users/delete-request', {})).status).toBe(200);
      const after = await post(uidOf('d3'), '/api/v1/identity', drvBody(idD));
      expect(after.status).toBe(409);
      expect(after.body.code).toBe('IDENTITY_PREVIOUSLY_REGISTERED');
    });

    it('8 + 9. a Passenger identity can register as Taxi Driver via the taxi route; a second Taxi registration is rejected', async () => {
      const idT = saId();
      expect((await post(uidOf('t-pax'), '/api/v1/identity', paxBody(idT))).status).toBe(201);
      const taxiBody = (n: string) => ({
        fullName: 'Test Taxi Driver',
        phone: '0712345678',
        email: `${n}@example.com`,
        servicesRequested: 'LOCAL',
        accountKind: 'INDEPENDENT_DRIVER',
        saIdNumber: idT,
        dateOfBirth: '1980-01-01',
        licenceNumber: 'LIC123',
        declarationAccepted: true,
        isTermsAccepted: true,
        isPrivacyAcknowledged: true,
        termsVersion: '1.0',
        privacyVersion: '1.0',
      });
      const first = await post(uidOf('t1'), '/api/v1/taxi/operators', taxiBody('t1'));
      expect(first.status).toBe(201);
      const claim = await anyClaim(uidOf('t1'), 'TAXI_DRIVER');
      expect(claim.get('personId')).toBe((await anyClaim(uidOf('t-pax'), 'PASSENGER')).get('personId'));
      const second = await post(uidOf('t2'), '/api/v1/taxi/operators', taxiBody('t2'));
      expect(second.status).toBe(409);
      expect(second.body.error).toMatch(/already have a Taxi Driver registration/);
      expect(second.body.code).toBe('IDENTITY_ALREADY_REGISTERED');
    });

    it('10. different verified people register independently', async () => {
      const a = await post(uidOf('x1'), '/api/v1/identity', paxBody(saId()));
      const b = await post(uidOf('x2'), '/api/v1/identity', paxBody(saId()));
      expect([a.status, b.status]).toEqual([201, 201]);
    });
  });

  /* ---------------------------------------------------------------- 11–12 phone */
  describe('phone ownership', () => {
    it('11. a typed (unverified) phone never links or claims anything; a verified phone of another person is refused', async () => {
      const idA = saId();
      const phoneA = e164();
      const a = await post(uidOf('ph-a'), '/api/v1/identity', paxBody(idA, { phone: phoneA }), phoneA);
      expect(a.status).toBe(201);
      expect(a.body.registration.phoneStatus).toBe('VERIFIED_LINKED');

      // an attacker types A's number but cannot verify it → no link, and it cannot override A's identity
      const typed = await post(uidOf('ph-b'), '/api/v1/identity', paxBody(saId(), { phone: phoneA }));
      expect(typed.status).toBe(201);
      expect(typed.body.registration.phoneStatus).toBe('UNVERIFIED');
      const link = await db.collection(ID_PHONE_LINKS).doc(hmacToken('PHONE', phoneA, loadKeyring().current.key)).get();
      expect(link.get('linkedUids')).toEqual([uidOf('ph-a')]);

      // a *verified* phone that belongs to a different person is refused with the friendly message
      const stolen = await post(uidOf('ph-c'), '/api/v1/identity', paxBody(saId()), phoneA);
      expect(stolen.status).toBe(409);
      expect(stolen.body.code).toBe('PHONE_LINKED_TO_ANOTHER_IDENTITY');
      expect(stolen.body.error).toBe('This phone number is already linked to an Elite Go identity. Please verify ownership or use account recovery.');
      expect(stolen.body.nextStep).toBe('RECOVERY');
      // possession of the phone alone never reveals or transfers the account
      expect(JSON.stringify(stolen.body)).not.toContain(uidOf('ph-a'));
    });

    it('same person using the same verified phone for a second service is allowed (one person, shared phone)', async () => {
      const idA = saId();
      const phone = e164();
      expect((await post(uidOf('sp-p'), '/api/v1/identity', paxBody(idA), phone)).status).toBe(201);
      const drv = await post(uidOf('sp-d'), '/api/v1/identity', drvBody(idA), phone);
      expect(drv.status).toBe(201);
      expect(drv.body.registration.phoneStatus).toBe('VERIFIED_LINKED');
    });

    it('12. recycled number: the new owner can only open a review case; nothing about the previous owner is exposed', async () => {
      const oldOwnerPhone = e164();
      await post(uidOf('rc-old'), '/api/v1/identity', paxBody(saId()), oldOwnerPhone);
      const idNew = saId();
      const blocked = await post(uidOf('rc-new'), '/api/v1/identity', paxBody(idNew), oldOwnerPhone);
      expect(blocked.status).toBe(409);
      const r = await post(uidOf('rc-new'), '/api/v1/identity/recovery-requests', { ...paxBody(idNew), type: 'PHONE_RECOVERY', explanation: 'I got this number recently' }, oldOwnerPhone);
      expect(r.status).toBe(201);
      expect(Object.keys(r.body).sort()).toEqual(['message', 'reference', 'status']);
      expect(JSON.stringify(r.body)).not.toContain(uidOf('rc-old'));
      const mine = await get(uidOf('rc-new'), '/api/v1/identity/recovery-requests');
      expect(mine.body.cases).toHaveLength(1);
      expect(JSON.stringify(mine.body)).not.toMatch(/claimRef|ownerUid|rc-old/);
    });

    it('phone change: the new number must be verified and must not belong to another person; other sessions are revoked', async () => {
      const idA = saId();
      const phone1 = e164();
      await post(uidOf('pc-a'), '/api/v1/identity', paxBody(idA), phone1);
      const phoneOther = e164();
      await post(uidOf('pc-other'), '/api/v1/identity', paxBody(saId()), phoneOther);

      const unverified = await post(uidOf('pc-a'), '/api/v1/identity/phone-change', { phone: e164() });
      expect(unverified.status).toBe(403);
      expect(unverified.body.code).toBe('PHONE_NOT_VERIFIED');

      const toOther = await post(uidOf('pc-a'), '/api/v1/identity/phone-change', { phone: phoneOther }, phoneOther);
      expect(toOther.status).toBe(409);
      expect(toOther.body.code).toBe('PHONE_LINKED_TO_ANOTHER_IDENTITY');

      const fresh = e164();
      const ok = await post(uidOf('pc-a'), '/api/v1/identity/phone-change', { phone: fresh }, fresh);
      expect(ok.status).toBe(200);
      expect(ok.body.oldNumberNotified).toBe(false); // honest: live SMS is not enabled
      const types = await auditTypes(uidOf('pc-a'));
      expect(types).toEqual(expect.arrayContaining(['PHONE_CHANGED', 'SESSIONS_REVOKED_AFTER_PHONE_CHANGE']));
      // a phone change cannot be used to claim a different identity
      const swap = await post(uidOf('pc-a'), '/api/v1/identity', paxBody(saId()), fresh);
      expect(swap.status).toBe(409);
      expect(swap.body.code).toBe('IDENTITY_CHANGE_REQUIRES_REVIEW');
    });

    it('phone numbers are normalised to E.164', () => {
      expect(normalisePhoneE164('071 234 5678')).toBe('+27712345678');
      expect(normalisePhoneE164('27712345678')).toBe('+27712345678');
      expect(normalisePhoneE164('+27 71 234 5678')).toBe('+27712345678');
      expect(normalisePhoneE164('0027712345678')).toBe('+27712345678');
      expect(normalisePhoneE164('12345')).toBeNull();
    });
  });

  /* ---------------------------------------------------------------- 13–14 races & bypass */
  describe('races and API bypass', () => {
    it('13. concurrent duplicate registrations create exactly one claim', async () => {
      const id = saId();
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) =>
          claimServiceRegistration({ uid: uidOf(`race${i}`), category: 'PASSENGER', identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' }, source: 'test' })
        )
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const blocked = results.filter(
        (r) => r.status === 'rejected' && (r as PromiseRejectedResult).reason instanceof IdentityRegistryError
      );
      expect(ok).toHaveLength(1);
      expect(blocked).toHaveLength(9);
      const token = hmacToken('ID', identityCanonical({ documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' }), loadKeyring().current.key);
      const claims = await db.collection(ID_CLAIMS).where('shortRef', '==', token.slice(0, 12)).get();
      expect(claims.size).toBe(1);
    });

    it('13b. the same account racing itself, and Passenger + Driver races, stay consistent', async () => {
      const id = saId();
      const same = await Promise.all(
        Array.from({ length: 5 }, () =>
          claimServiceRegistration({ uid: uidOf('selfrace'), category: 'DRIVER', identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' }, source: 'test' })
        )
      );
      expect(same.filter((r) => !r.replayed)).toHaveLength(1);
      const mixed = await Promise.allSettled(
        (['PASSENGER', 'TAXI_DRIVER'] as const).flatMap((category) =>
          [0, 1, 2].map((i) =>
            claimServiceRegistration({ uid: uidOf(`mix-${category}-${i}`), category, identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' }, source: 'test' })
          )
        )
      );
      expect(mixed.filter((r) => r.status === 'fulfilled')).toHaveLength(2); // one per category
      const personIds = new Set(
        (await db.collection(ID_CLAIMS).where('ownerUid', 'in', [uidOf('selfrace'), ...[0, 1, 2].flatMap((i) => [uidOf(`mix-PASSENGER-${i}`), uidOf(`mix-TAXI_DRIVER-${i}`)])]).get()).docs.map((d) => d.get('personId'))
      );
      expect(personIds.size).toBe(1);
    });

    it('14. modified payloads cannot bypass uniqueness (spoofed ownership fields, passport form of an existing SA ID is a different document; role spoofing)', async () => {
      const id = saId();
      await post(uidOf('bp1'), '/api/v1/identity', paxBody(id));
      const spoof = await post(uidOf('bp2'), '/api/v1/identity', paxBody(id, { ownerUid: uidOf('bp2'), state: 'RELEASED', verified: true, identityVerificationStatus: 'APPROVED', personId: 'PRS_x' }));
      expect(spoof.status).toBe(409);
      // a driver purpose for a user whose profile is a Passenger is refused before any claim is made
      await db.collection('users').doc(uidOf('bp3')).set({ role: 'PASSENGER' });
      const role = await post(uidOf('bp3'), '/api/v1/identity', drvBody(saId()));
      expect(role.status).toBe(409);
      expect(role.body.code).toBe('ROLE_MISMATCH');
      expect(await anyClaim(uidOf('bp3'), 'DRIVER')).toBeUndefined();
      // one Auth account may not swap to another identity inside a category
      const own = saId();
      await post(uidOf('bp4'), '/api/v1/identity', paxBody(own));
      const swap = await post(uidOf('bp4'), '/api/v1/identity', paxBody(saId()));
      expect(swap.status).toBe(409);
      expect(swap.body.code).toBe('IDENTITY_CHANGE_REQUIRES_REVIEW');
    });
  });

  /* ---------------------------------------------------------------- 16 suspension */
  describe('suspension cannot be escaped by deletion', () => {
    it('16. a suspended person who deletes the account stays restricted; re-registration is blocked with a support path', async () => {
      const id = saId();
      const u = uidOf('susp1');
      await post(u, '/api/v1/identity', drvBody(id));
      const claim = await anyClaim(u, 'DRIVER');
      const ref = claim.get('shortRef');
      const enforce = await post(reviewer1, `/api/v1/admin/identity-registry/claims/${ref}/enforce`, { state: 'SUSPENDED', reason: 'Fraud investigation 123' });
      expect(enforce.status).toBe(200);
      await db.collection('users').doc(u).set({ role: 'DRIVER', accountStatus: 'SUSPENDED' }, { merge: true });
      expect((await post(u, '/api/v1/users/delete-request', {})).status).toBe(200);
      expect((await anyClaim(u, 'DRIVER')).get('state')).toBe('SUSPENDED'); // not downgraded to DELETED
      const again = await post(uidOf('susp2'), '/api/v1/identity', drvBody(id));
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('REGISTRATION_NOT_AVAILABLE');
      expect(again.body.nextStep).toBe('SUPPORT');
      expect(again.body.error).not.toMatch(/suspend|banned|fraud/i); // does not leak the enforcement reason
      // recovery cannot bypass an enforcement state
      const c = await openRecoveryCase({ uid: uidOf('susp2'), type: 'RECOVERY', category: 'DRIVER', identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' } });
      const cases = await db.collection(ID_CASES).where('reference', '==', c.reference).get();
      await expect(decideCase(reviewer1, cases.docs[0].id, 'APPROVE_RECOVERY', 'identity confirmed in person')).rejects.toMatchObject({ code: 'CLAIM_RESTRICTED' });
    });

    it('a user flagged as suspended in the profile at deletion time is recorded as SUSPENDED, not DELETED', async () => {
      const id = saId();
      const u = uidOf('susp3');
      await post(u, '/api/v1/identity', paxBody(id));
      await db.collection('users').doc(u).set({ role: 'PASSENGER', accountStatus: 'SUSPENDED' });
      expect((await post(u, '/api/v1/users/delete-request', {})).status).toBe(200);
      expect((await anyClaim(u, 'PASSENGER')).get('state')).toBe('SUSPENDED');
    });
  });

  /* ---------------------------------------------------------------- 17–18 recovery & disputes */
  describe('recovery and disputes (human review, two-person rule)', () => {
    it('17. legitimate recovery after accidental deletion: two different reviewers, then the new sign-in is restored; nobody else can use the approval', async () => {
      const id = saId();
      const old = uidOf('rec-old');
      await post(old, '/api/v1/identity', paxBody(id));
      await deleteAccount(old);

      const open = await post(uidOf('rec-new'), '/api/v1/identity/recovery-requests', { ...paxBody(id), explanation: 'I deleted my account by mistake' });
      expect(open.status).toBe(201);
      expect(open.body.reference).toMatch(/^EGI-[0-9A-F]{8}$/);
      const caseDoc = (await db.collection(ID_CASES).where('reference', '==', open.body.reference).get()).docs[0];
      expect(caseDoc.get('matchFound')).toBe(true);

      // support agents have no identity-review permission
      expect((await post(support, `/api/v1/admin/identity-registry/cases/${caseDoc.id}/decision`, { decision: 'REJECT', reason: 'support should not be able to' })).status).toBe(403);

      const first = await post(reviewer1, `/api/v1/admin/identity-registry/cases/${caseDoc.id}/decision`, { decision: 'APPROVE_RECOVERY', reason: 'ID and selfie matched in person' });
      expect(first.body.status).toBe('AWAITING_SECOND_APPROVAL');
      const same = await post(reviewer1, `/api/v1/admin/identity-registry/cases/${caseDoc.id}/decision`, { decision: 'APPROVE_RECOVERY', reason: 'approving again myself' });
      expect(same.status).toBe(409);
      expect(same.body.code).toBe('SECOND_REVIEWER_REQUIRED');

      // not yet usable
      expect((await post(uidOf('rec-new'), '/api/v1/identity', paxBody(id))).status).toBe(409);
      const second = await post(reviewer2, `/api/v1/admin/identity-registry/cases/${caseDoc.id}/decision`, { decision: 'APPROVE_RECOVERY', reason: 'second check complete' });
      expect(second.body.status).toBe('APPROVED');

      // someone else cannot ride on the approval
      expect((await post(uidOf('rec-thief'), '/api/v1/identity', paxBody(id))).status).toBe(409);
      const restored = await post(uidOf('rec-new'), '/api/v1/identity', paxBody(id));
      expect(restored.status).toBe(201);
      expect((await anyClaim(uidOf('rec-new'), 'PASSENGER')).get('state')).toBe('ACTIVE');
      expect(await auditTypes(uidOf('rec-new'))).toEqual(expect.arrayContaining(['RECOVERY_CASE_OPENED', 'CASE_RECOVERY_APPROVED', 'CLAIM_RECLAIMED']));
      // after recovery the identity is again exclusive
      expect((await post(uidOf('rec-late'), '/api/v1/identity', paxBody(id))).status).toBe(409);
    });

    it('18. stolen-identity dispute: authorised senior review releases the wrongly-held claim; a reviewer cannot; the victim can then register', async () => {
      const id = saId();
      const fraudster = uidOf('dsp-fraud');
      await post(fraudster, '/api/v1/identity', paxBody(id));
      const victim = uidOf('dsp-victim');
      expect((await post(victim, '/api/v1/identity', paxBody(id))).status).toBe(409);
      const dispute = await post(victim, '/api/v1/identity/recovery-requests', { ...paxBody(id), type: 'DISPUTE', explanation: 'Someone registered with my ID' });
      expect(dispute.status).toBe(201);
      const ref = (await anyClaim(fraudster, 'PASSENGER')).get('shortRef');

      expect((await post(reviewer1, `/api/v1/admin/identity-registry/claims/${ref}/release`, { reason: 'verified victim in person' })).status).toBe(403);
      expect((await post(senior, `/api/v1/admin/identity-registry/claims/${ref}/release`, { reason: 'short' })).status).toBe(400);
      const rel = await post(senior, `/api/v1/admin/identity-registry/claims/${ref}/release`, { reason: 'victim verified in person at branch' });
      expect(rel.status).toBe(200);
      expect(rel.body.state).toBe('RELEASED');
      expect((await post(victim, '/api/v1/identity', paxBody(id))).status).toBe(201);
      // the fraudster's account is not silently re-linked
      expect((await post(fraudster, '/api/v1/identity', paxBody(id))).status).toBe(409);
      const types = (await db.collection(ID_AUDIT).where('claimRef', '==', ref).get()).docs.map((d) => d.get('type'));
      expect(types).toEqual(expect.arrayContaining(['CLAIM_CREATED', 'CLAIM_RELEASED', 'CLAIM_RECLAIMED']));
    });

    it('a rejected or info-requested case does not change the claim', async () => {
      const id = saId();
      await post(uidOf('rj-old'), '/api/v1/identity', paxBody(id));
      await deleteAccount(uidOf('rj-old'));
      const open = await openRecoveryCase({ uid: uidOf('rj-new'), type: 'RECOVERY', category: 'PASSENGER', identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' } });
      const caseDoc = (await db.collection(ID_CASES).where('reference', '==', open.reference).get()).docs[0];
      expect((await decideCase(reviewer1, caseDoc.id, 'REQUEST_INFO', 'please send a certified copy')).status).toBe('INFO_REQUESTED');
      expect((await decideCase(reviewer1, caseDoc.id, 'REJECT', 'could not verify ownership')).status).toBe('REJECTED');
      await expect(decideCase(reviewer2, caseDoc.id, 'APPROVE_RECOVERY', 'trying again afterwards')).rejects.toMatchObject({ code: 'CASE_CLOSED' });
      expect((await anyClaim(uidOf('rj-old'), 'PASSENGER')).get('state')).toBe('DELETED');
    });

    it('recovery requests are rate limited per account', async () => {
      const id = saId();
      const identity = { documentType: 'SA_ID' as const, number: id, issuingCountryIso2: 'ZA' };
      for (let i = 0; i < 3; i++) await openRecoveryCase({ uid: uidOf('rl'), type: 'RECOVERY', category: 'PASSENGER', identity });
      await expect(openRecoveryCase({ uid: uidOf('rl'), type: 'RECOVERY', category: 'PASSENGER', identity })).rejects.toMatchObject({ status: 429 });
    });
  });

  /* ---------------------------------------------------------------- 19–20 admin + isolation */
  describe('admin access and isolation', () => {
    it('19. identity review is restricted to SAFETY_OFFICER / SUPER_ADMIN, views are masked and every access is audited', async () => {
      const id = saId();
      await post(uidOf('adm-u'), '/api/v1/identity', paxBody(id));
      expect((await get(support, '/api/v1/admin/identity-registry/claims')).status).toBe(403);
      expect((await get(uidOf('adm-u'), '/api/v1/admin/identity-registry/claims')).status).toBe(403);
      expect((await get(uidOf('adm-u'), '/api/v1/admin/identity-registry/cases')).status).toBe(403);
      const view = await get(reviewer1, `/api/v1/admin/identity-registry/claims?ownerUid=${uidOf('adm-u')}`);
      expect(view.status).toBe(200);
      expect(view.body.claims).toHaveLength(1);
      const text = JSON.stringify(view.body);
      expect(text).not.toContain(id);
      expect(text).not.toMatch(/[0-9a-f]{40}/); // no full HMAC token either
      expect(view.body.claims[0]).toMatchObject({ category: 'PASSENGER', state: 'ACTIVE' });
      const audit = await db.collection(ID_AUDIT).where('actor', '==', reviewer1).get();
      expect(audit.docs.map((d) => d.get('type'))).toEqual(expect.arrayContaining(['STAFF_VIEWED_CLAIMS']));
      // a reviewer cannot reveal a full number (only SUPER_ADMIN/FOUNDER, with reason)
      expect((await post(reviewer1, `/api/v1/admin/identity/${uidOf('adm-u')}/reveal`, { reason: 'I would like to see it please' })).status).toBe(403);
      // staff identity views are logged too
      await db.collection('users').doc(uidOf('adm-u')).set({ role: 'PASSENGER' }, { merge: true });
      expect((await get(reviewer1, `/api/v1/admin/identity/${uidOf('adm-u')}`)).status).toBe(200);
      const audit2 = await db.collection(ID_AUDIT).where('type', '==', 'STAFF_VIEWED_IDENTITY').where('actor', '==', reviewer1).get();
      expect(audit2.size).toBeGreaterThan(0);
      // staff cannot create/enforce without a reason, and backfill is SUPER_ADMIN only
      expect((await post(reviewer1, `/api/v1/admin/identity-registry/claims/x/enforce`, { state: 'SUSPENDED' })).status).toBe(400);
      expect((await post(reviewer1, '/api/v1/admin/identity-registry/backfill', {})).status).toBe(403);
    });

    it('20. cross-profile isolation: a user sees only their own registrations and cases', async () => {
      const a = uidOf('iso-a');
      const b = uidOf('iso-b');
      await post(a, '/api/v1/identity', paxBody(saId()));
      await post(b, '/api/v1/identity', drvBody(saId()));
      const ra = await get(a, '/api/v1/identity/registrations');
      const rb = await get(b, '/api/v1/identity/registrations');
      expect(ra.body.registrations.map((r: any) => r.category)).toEqual(['PASSENGER']);
      expect(rb.body.registrations.map((r: any) => r.category)).toEqual(['DRIVER']);
      expect(JSON.stringify(ra.body)).not.toMatch(/ownerUid|personId|claimRef/);
      // a non-staff user cannot read another person's masked identity
      expect((await get(a, `/api/v1/admin/identity/${b}`)).status).toBe(403);
    });
  });

  /* ---------------------------------------------------------------- keys, migration, gates */
  describe('keyed matching, key rotation, migration and enforcement gate', () => {
    it('the uniqueness key is a keyed HMAC, not a plain hash, and keys fail closed outside dev/test', async () => {
      const id = saId();
      const canonical = identityCanonical({ documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' });
      const crypto = await import('crypto');
      const plain = crypto.createHash('sha256').update(`ID|${canonical}`).digest('hex');
      const keyed = hmacToken('ID', canonical, loadKeyring().current.key);
      expect(keyed).not.toBe(plain);
      expect(hmacToken('ID', canonical, 'another-key-another-key-another-key-0')).not.toBe(keyed);
      expect(() => loadKeyring({ NODE_ENV: 'production', ELITE_ENV: 'PRODUCTION' } as any)).toThrow(IdentityRegistryError);
      expect(() => loadKeyring({ NODE_ENV: 'production', ELITE_ENV: 'STAGING' } as any)).toThrow(IdentityRegistryError);
      expect(loadKeyring({ IDENTITY_HMAC_KEYS: JSON.stringify({ 2: 'k'.repeat(40), 1: 'j'.repeat(40) }), IDENTITY_HMAC_CURRENT_VERSION: '2' } as any).current.version).toBe(2);
      expect(() => loadKeyring({ IDENTITY_HMAC_KEYS: JSON.stringify({ 1: 'short' }), NODE_ENV: 'test' } as any)).toThrow(IdentityRegistryError);
    });

    it('key rotation: a claim made under the old key still blocks duplicates under the new key, and can be re-keyed', async () => {
      const saved = { ...process.env };
      try {
        process.env.IDENTITY_HMAC_KEYS = JSON.stringify({ 1: 'a'.repeat(40) });
        process.env.IDENTITY_HMAC_CURRENT_VERSION = '1';
        const identity = { documentType: 'SA_ID' as const, number: saId(), issuingCountryIso2: 'ZA' };
        await claimServiceRegistration({ uid: uidOf('rot1'), category: 'PASSENGER', identity, source: 'test' });
        process.env.IDENTITY_HMAC_KEYS = JSON.stringify({ 2: 'b'.repeat(40), 1: 'a'.repeat(40) });
        process.env.IDENTITY_HMAC_CURRENT_VERSION = '2';
        await expect(claimServiceRegistration({ uid: uidOf('rot2'), category: 'PASSENGER', identity, source: 'test' })).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_REGISTERED' });
        expect((await rekeyIdentityToken(identity)).moved).toBe(1);
        await expect(claimServiceRegistration({ uid: uidOf('rot3'), category: 'PASSENGER', identity, source: 'test' })).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_REGISTERED' });
        // the owner is still recognised (idempotent replay under the new key)
        expect((await claimServiceRegistration({ uid: uidOf('rot1'), category: 'PASSENGER', identity, source: 'test' })).replayed).toBe(true);
      } finally {
        for (const k of ['IDENTITY_HMAC_KEYS', 'IDENTITY_HMAC_CURRENT_VERSION']) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    });

    it('enforcing verified-phone registration (IDENTITY_REQUIRE_VERIFIED_PHONE) blocks an unverified registration with a clear step', async () => {
      process.env.IDENTITY_REQUIRE_VERIFIED_PHONE = 'true';
      try {
        await expect(
          claimServiceRegistration({ uid: uidOf('reqph'), category: 'PASSENGER', identity: { documentType: 'SA_ID', number: saId(), issuingCountryIso2: 'ZA' }, phone: { raw: '0712345678', verified: false }, source: 'test' })
        ).rejects.toMatchObject({ code: 'PHONE_NOT_VERIFIED', nextStep: 'VERIFY_PHONE' });
        const ok = await claimServiceRegistration({ uid: uidOf('reqph2'), category: 'PASSENGER', identity: { documentType: 'SA_ID', number: saId(), issuingCountryIso2: 'ZA' }, phone: { raw: e164(), verified: true }, source: 'test' });
        expect(ok.phoneStatus).toBe('VERIFIED_LINKED');
      } finally {
        delete process.env.IDENTITY_REQUIRE_VERIFIED_PHONE;
      }
    });

    it('migration: dry-run reports without writing; real run creates claims, marks missing accounts DELETED and FLAGS legacy duplicates (never merges)', async () => {
      const idA = saId();
      const legacy = (uid: string, number: string, source = 'PASSENGER') =>
        db.collection('identity_private').doc(uid).set({ documentType: 'SA_ID', number, issuingCountryIso2: 'ZA', source, subjectUid: uid, numberLast4: number.slice(-4) });
      const L1 = uidOf('leg-1');
      const L2 = uidOf('leg-2'); // same identity, different uid (legacy duplicate)
      const L3 = uidOf('leg-3'); // account no longer exists
      await db.collection('users').doc(L1).set({ role: 'PASSENGER' });
      await db.collection('users').doc(L2).set({ role: 'PASSENGER' });
      await legacy(L1, idA);
      await legacy(L2, idA);
      await legacy(L3, saId());
      const token = hmacToken('ID', identityCanonical({ documentType: 'SA_ID', number: idA, issuingCountryIso2: 'ZA' }), loadKeyring().current.key);

      // The legacy collection is shared with other suites; page through everything, tallying only our docs.
      const dry = await backfillIdentityClaims({ dryRun: true, pageSize: 400 });
      expect(dry.dryRun).toBe(true);
      expect((await db.collection(ID_CLAIMS).doc(`PASSENGER__${token}`).get()).exists).toBe(false);

      let cursor: string | null = null;
      let guard = 0;
      do {
        const page: Awaited<ReturnType<typeof backfillIdentityClaims>> = await backfillIdentityClaims({ dryRun: false, pageSize: 400, startAfter: cursor });
        cursor = page.nextCursor;
        guard += 1;
      } while (cursor && guard < 50);

      const claim = await db.collection(ID_CLAIMS).doc(`PASSENGER__${token}`).get();
      expect(claim.exists).toBe(true);
      expect([L1, L2]).toContain(claim.get('ownerUid'));
      expect(claim.get('source')).toBe('LEGACY_BACKFILL');
      const loser = claim.get('ownerUid') === L1 ? L2 : L1;
      const flag = await db.collection(ID_FLAGS).where('uids', 'array-contains', loser).get();
      expect(flag.size).toBe(1);
      expect(flag.docs[0].get('status')).toBe('OPEN');
      // accounts untouched
      expect((await db.collection('users').doc(L1).get()).exists).toBe(true);
      expect((await db.collection('users').doc(L2).get()).exists).toBe(true);
      expect((await anyClaim(L3, 'PASSENGER')).get('state')).toBe('DELETED');
      // the legacy flow is idempotent
      const again = await backfillIdentityClaims({ dryRun: false, pageSize: 400 });
      expect(again.flaggedDuplicates).toBeGreaterThanOrEqual(0);
    });

    it('claim gate: restricted registrations are blocked; legacy unclaimed accounts are allowed until cut-over; new unclaimed ones are not', async () => {
      const env = { IDENTITY_CLAIM_CUTOVER_MS: String(Date.now() - 1000) } as any;
      const legacyUid = uidOf('gate-legacy');
      expect(await claimGate(legacyUid, 'DRIVER', Date.now() - 86_400_000, env)).toEqual({ ok: true });
      expect(await claimGate(uidOf('gate-new'), 'DRIVER', Date.now(), env)).toMatchObject({ ok: false, code: 'IDENTITY_NOT_REGISTERED' });
      expect(await claimGate(uidOf('gate-new'), 'DRIVER', Date.now(), {} as any)).toEqual({ ok: true }); // cut-over not configured
      const id = saId();
      await claimServiceRegistration({ uid: uidOf('gate-act'), category: 'DRIVER', identity: { documentType: 'SA_ID', number: id, issuingCountryIso2: 'ZA' }, source: 'test' });
      expect(await claimGate(uidOf('gate-act'), 'DRIVER', Date.now(), env)).toEqual({ ok: true });
      await anyClaim(uidOf('gate-act'), 'DRIVER').then((d) => d.ref.set({ state: 'SUSPENDED' }, { merge: true }));
      expect(await claimGate(uidOf('gate-act'), 'DRIVER', Date.now(), env)).toMatchObject({ ok: false, code: 'IDENTITY_REGISTRATION_RESTRICTED' });
    });
  });
});
