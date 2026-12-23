/**
 * Referral / Reference Code: server-side validation, attribution, abuse handling. HTTP-level against the emulators.
 * A code never bypasses identity, document, fee or compliance checks.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { getOrCreateGrowthReferralCode } from '../src/services/growth/growthProgramService';
import { evaluateEliteDriverEligibility } from '../src/services/driverOnlineEligibility';
import { compliantEliteDriver } from './fixtures/eliteDriver';

jest.setTimeout(60_000);

describe('reference code', () => {
  const run = `rc${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const validate = (code: unknown) => request(app).post('/api/v1/growth/referrals/validate').send({ referralCode: code });
  const claim = (uid: string, code: string, role: 'DRIVER' | 'PASSENGER' = 'PASSENGER', extra: Record<string, any> = {}) =>
    request(app).post('/api/v1/growth/referrals/claim').set(auth(uid)).send({ referralCode: code, role, ...extra });
  const newPassenger = async (uid: string) => {
    await db.collection('users').doc(uid).set({ role: 'PASSENGER', createdAt: Date.now(), fullName: 'Reference Tester' });
  };

  let referrer = '';
  let code = '';
  beforeAll(async () => {
    referrer = `${run}-referrer`;
    await db.collection('users').doc(referrer).set({ role: 'PASSENGER', fullName: 'Owner Person', phone: '+27820000001', email: 'owner@example.test' });
    code = (await getOrCreateGrowthReferralCode(referrer, 'PASSENGER')).code;
  });

  describe('validation', () => {
    it('accepts a real code, trimming spaces and ignoring case, and never reveals the owner', async () => {
      const r = await validate(`  ${code.toLowerCase().slice(0, 3)} ${code.toLowerCase().slice(3)}  `);
      expect(r.status).toBe(200);
      expect(r.body.valid).toBe(true);
      expect(r.body.code).toBe(code);
      expect(r.body.message).toMatch(/Code accepted/);
      const text = JSON.stringify(r.body);
      expect(text).not.toContain(referrer);
      expect(text).not.toContain('Owner Person');
      expect(text).not.toContain('27820000001');
    });

    it.each([['an unknown code', 'ELITEPZZZZZZ'], ['too short', 'AB'], ['symbols', "'; DROP--"], ['empty', ''], ['not a string', { $gt: '' }], ['null', null]])(
      'rejects %s with the same generic response (no enumeration hint)',
      async (_n, value) => {
        const r = await validate(value);
        expect(r.status).toBe(404);
        expect(r.body.valid).toBe(false);
        expect(r.body.message).toMatch(/isn't valid/);
        expect(r.body.rewardSummary).toBeNull();
      }
    );

    it('reports an expired code and a disabled code with clear, distinct messages', async () => {
      const expired = (await getOrCreateGrowthReferralCode(`${run}-exp`, 'PASSENGER')).code;
      await db.collection('growthReferralCodes').doc(expired).set({ expiresAt: Date.now() - 1000 }, { merge: true });
      const e = await validate(expired);
      expect(e.status).toBe(404);
      expect(e.body).toMatchObject({ valid: false, reason: 'EXPIRED' });
      expect(e.body.message).toMatch(/expired/i);

      const disabled = (await getOrCreateGrowthReferralCode(`${run}-dis`, 'PASSENGER')).code;
      await db.collection('growthReferralCodes').doc(disabled).set({ disabled: true }, { merge: true });
      const d = await validate(disabled);
      expect(d.body).toMatchObject({ valid: false, reason: 'DISABLED' });
      expect(d.body.message).toMatch(/no longer active/i);

      const future = (await getOrCreateGrowthReferralCode(`${run}-fut`, 'PASSENGER')).code;
      await db.collection('growthReferralCodes').doc(future).set({ expiresAt: Date.now() + 86_400_000 }, { merge: true });
      expect((await validate(future)).body.valid).toBe(true);
    });
  });

  describe('claim / attribution', () => {
    it('registration WITHOUT a code needs no claim and creates no attribution', async () => {
      const uid = `${run}-nocode`;
      await newPassenger(uid);
      expect((await db.collection('growthReferralAttributions').doc(uid).get()).exists).toBe(false);
    });

    it('registration WITH a code records exactly one attribution against the account', async () => {
      const uid = `${run}-withcode`;
      await newPassenger(uid);
      const r = await claim(uid, code.toLowerCase());
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('REGISTERED');
      const attr = (await db.collection('growthReferralAttributions').doc(uid).get()).data()!;
      expect(attr).toMatchObject({ referredUid: uid, referrerUid: referrer, referralCode: code, source: 'REGISTRATION' });
      expect(JSON.stringify(r.body)).not.toContain(referrer);
    });

    it('a second claim (same or different code) never creates a duplicate attribution', async () => {
      const uid = `${run}-dup`;
      await newPassenger(uid);
      expect((await claim(uid, code)).status).toBe(201);
      const other = (await getOrCreateGrowthReferralCode(`${run}-other`, 'PASSENGER')).code;
      const again = await claim(uid, other);
      expect(again.body.status).toBe('DUPLICATE');
      const refs = await db.collection('growthReferrals').where('referredUid', '==', uid).get();
      expect(refs.size).toBe(1);
      expect(refs.docs[0].data().referrerUid).toBe(referrer);
    });

    it('self-referral is rejected and audited', async () => {
      const own = (await getOrCreateGrowthReferralCode(`${run}-selfie`, 'PASSENGER')).code;
      await newPassenger(`${run}-selfie`);
      const r = await claim(`${run}-selfie`, own);
      expect(r.status).toBe(403);
      expect(r.body.status).toBe('REJECTED_SELF');
      const audit = await db.collection('growthReferralAttempts').where('uid', '==', `${run}-selfie`).get();
      expect(audit.docs.map((d) => d.data().outcome)).toContain('SELF_REFERRAL');
      expect(JSON.stringify(audit.docs.map((d) => d.data()))).not.toContain(own); // only a hash of the code is stored
    });

    it('expired and disabled codes cannot be claimed (410) and leave no attribution', async () => {
      const expired = (await getOrCreateGrowthReferralCode(`${run}-e2`, 'PASSENGER')).code;
      await db.collection('growthReferralCodes').doc(expired).set({ expiresAt: Date.now() - 1 }, { merge: true });
      const disabled = (await getOrCreateGrowthReferralCode(`${run}-d2`, 'PASSENGER')).code;
      await db.collection('growthReferralCodes').doc(disabled).set({ status: 'DISABLED' }, { merge: true });
      const uid = `${run}-claimbad`;
      await newPassenger(uid);
      const e = await claim(uid, expired);
      const d = await claim(uid, disabled);
      expect([e.status, e.body.status]).toEqual([410, 'EXPIRED']);
      expect([d.status, d.body.status]).toEqual([410, 'DISABLED']);
      expect((await db.collection('growthReferralAttributions').doc(uid).get()).exists).toBe(false);
    });

    it('an unknown code is 404 and repeated wrong guesses are throttled and audited', async () => {
      const uid = `${run}-guesser`;
      await newPassenger(uid);
      let last: any;
      for (let i = 0; i < 11; i++) last = await claim(uid, `ELITEPBAD${String(i).padStart(3, '0')}`);
      expect(last.status).toBe(429);
      expect(last.body.status).toBe('TOO_MANY_ATTEMPTS');
      // even a genuine code is refused while throttled
      expect((await claim(uid, code)).status).toBe(429);
      expect((await db.collection('growthReferralAttributions').doc(uid).get()).exists).toBe(false);
    });

    it('a code cannot be added after the first completed ride', async () => {
      const uid = `${run}-late`;
      await newPassenger(uid);
      await db.collection('trips').doc(`${run}-trip-late`).set({ passengerUid: uid, status: 'COMPLETED' });
      const r = await claim(uid, code);
      expect(r.status).toBe(409);
      expect(r.body.status).toBe('INELIGIBLE');
    });

    it('requires authentication and a role', async () => {
      expect((await request(app).post('/api/v1/growth/referrals/claim').send({ referralCode: code, role: 'PASSENGER' })).status).toBe(401);
      const uid = `${run}-norole`;
      await newPassenger(uid);
      expect((await request(app).post('/api/v1/growth/referrals/claim').set(auth(uid)).send({ referralCode: code })).status).toBe(400);
    });
  });

  describe('a code never bypasses compliance', () => {
    it('a referred driver is VERIFICATION_PENDING, not approved, and is still blocked from going online', async () => {
      const uid = `${run}-drv`;
      await db.collection('users').doc(uid).set({ role: 'DRIVER', verificationStatus: 'PENDING_REVIEW', createdAt: Date.now() });
      const r = await claim(uid, code, 'DRIVER');
      expect(r.status).toBe(201);
      const ref = (await db.collection('growthReferrals').doc(r.body.referralId).get()).data()!;
      expect(ref.status).toBe('VERIFICATION_PENDING');
      expect(ref.rewardUnlocked).toBe(false);
      expect(ref.rewardPaid).toBe(false);
      const elig = evaluateEliteDriverEligibility({ ...compliantEliteDriver(), verificationStatus: 'PENDING_REVIEW', referredBy: referrer }, [], Date.now());
      expect(elig.eligible).toBe(false);
    });
  });
});
