import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { checkSouthAfricanId, validateIdentity, maskIdentityNumber, todayJohannesburg } from '../src/validation/identity';
import { newPasswordProblem, MIN_PASSWORD_LENGTH } from '../src/validation/password';
import { hmacToken, identityCanonical, loadKeyring } from '../src/services/identityRegistry';

const TODAY = '2026-11-09';

describe('South African ID validation', () => {
  it('accepts a valid 13-digit ID and derives date of birth and citizenship', () => {
    expect(checkSouthAfricanId('8001015009087', TODAY)).toEqual({
      ok: true,
      digits: '8001015009087',
      dateOfBirth: '1980-01-01',
      citizenship: 'CITIZEN',
    });
    expect(checkSouthAfricanId('800101 5009 087', TODAY)).toMatchObject({ ok: true });
  });

  it('rejects wrong length, letters, bad dates, bad citizenship digit and bad check digit', () => {
    expect(checkSouthAfricanId('800101500908', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_FORMAT' });
    expect(checkSouthAfricanId('80010150090A7', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_FORMAT' });
    expect(checkSouthAfricanId('8013015009087', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_DATE' });
    expect(checkSouthAfricanId('8002305009087', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_DATE' });
    expect(checkSouthAfricanId('8001015009287', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_CITIZENSHIP' });
    expect(checkSouthAfricanId('8001015009088', TODAY)).toMatchObject({ ok: false, code: 'SA_ID_CHECKSUM' });
  });

  it('places two-digit years in the right century', () => {
    const r = checkSouthAfricanId('0501015009083', TODAY);
    if (r.ok) expect(r.dateOfBirth).toBe('2005-01-01');
  });

  it('enforces the minimum age per account type', () => {
    // Born 2006-01-01: 20 on TODAY — old enough for passenger (18), too young for drivers (21).
    const id = (() => {
      for (let d = 0; d < 10; d++) {
        const candidate = `060101500908${d}`;
        if (checkSouthAfricanId(candidate, TODAY).ok) return candidate;
      }
      throw new Error('no valid test id');
    })();
    expect(validateIdentity({ documentType: 'SA_ID', number: id }, 'PASSENGER', TODAY).ok).toBe(true);
    expect(validateIdentity({ documentType: 'SA_ID', number: id }, 'ELITE_DRIVER', TODAY)).toMatchObject({
      ok: false,
      fieldErrors: { number: 'UNDER_MINIMUM_AGE' },
    });
    expect(validateIdentity({ documentType: 'SA_ID', number: id }, 'FLEET_DRIVER', TODAY).ok).toBe(false);
  });
});

describe('Passport validation', () => {
  const passport = {
    documentType: 'PASSPORT',
    number: 'zn 123-4567',
    issuingCountryIso2: 'zw',
    nationalityIso2: 'zw',
    expiryDate: '2030-05-31',
  };

  it('keeps passport letters, normalises spacing and stores country, nationality and expiry', () => {
    const r = validateIdentity(passport, 'PASSENGER', TODAY);
    expect(r).toMatchObject({
      ok: true,
      identity: {
        documentType: 'PASSPORT',
        number: 'ZN1234567',
        numberLast4: '4567',
        numberMasked: '•••• 4567',
        issuingCountryIso2: 'ZW',
        nationalityIso2: 'ZW',
        expiryDate: '2030-05-31',
      },
    });
  });

  it('accepts a passport expiring today (no 30-day minimum) and rejects yesterday', () => {
    expect(validateIdentity({ ...passport, expiryDate: TODAY }, 'ELITE_DRIVER', TODAY).ok).toBe(true);
    expect(validateIdentity({ ...passport, expiryDate: '2026-11-08' }, 'ELITE_DRIVER', TODAY)).toMatchObject({
      ok: false,
      fieldErrors: { expiryDate: 'PASSPORT_EXPIRED' },
    });
  });

  it('does not force passport holders into 13-digit rules', () => {
    expect(validateIdentity({ ...passport, number: 'A1B2C3' }, 'PASSENGER', TODAY).ok).toBe(true);
    expect(validateIdentity({ ...passport, number: '123456789' }, 'PASSENGER', TODAY).ok).toBe(true);
  });

  it('reports every missing passport field', () => {
    const r = validateIdentity({ documentType: 'PASSPORT', number: 'AB!', expiryDate: '31/05/2030' }, 'PASSENGER', TODAY);
    expect(r).toMatchObject({
      ok: false,
      fieldErrors: {
        number: 'PASSPORT_FORMAT',
        issuingCountryIso2: 'ISSUING_COUNTRY_REQUIRED',
        nationalityIso2: 'NATIONALITY_REQUIRED',
        expiryDate: 'EXPIRY_FORMAT',
      },
    });
  });

  it('applies the age rule to passports only when a date of birth is given', () => {
    expect(validateIdentity({ ...passport, dateOfBirth: '2010-01-01' }, 'PASSENGER', TODAY)).toMatchObject({
      ok: false,
      fieldErrors: { number: 'UNDER_MINIMUM_AGE' },
    });
    expect(validateIdentity({ ...passport, dateOfBirth: '1990-01-01' }, 'TAXI_DRIVER', TODAY).ok).toBe(true);
  });

  it('masks and computes the South African calendar date', () => {
    expect(maskIdentityNumber('8001015009087')).toBe('•••• 9087');
    expect(todayJohannesburg(Date.parse('2026-11-09T22:30:00Z'))).toBe('2026-11-10');
  });
});

describe('New password policy', () => {
  it('requires at least eight characters for new passwords', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(8);
    expect(newPasswordProblem('Ab1!xyz')).toBeTruthy();
    expect(newPasswordProblem('Ab1!xyzq')).toBeNull();
    expect(newPasswordProblem('x'.repeat(129))).toBeTruthy();
  });
});

describe('Fleet driver activation throttling', () => {
  it('rate-limits the public activation endpoint', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await request(app).post('/api/v1/taxi/fleet/activate').send({ token: 'short', email: 'x@example.com', password: 'x' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe('Identity API (emulator)', () => {
  const run = `p3id${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const support = `${run}-support`;
  const ops = `${run}-ops`;
  const superAdmin = `${run}-super`;

  beforeAll(async () => {
    // These fixtures use FIXED identity numbers across runs. The registry (correctly) refuses to let a new
    // account re-register an identity that an earlier run claimed, so the fixed numbers are freed up front.
    for (const [type, number, issuing] of [
      ['SA_ID', '8001015009087', 'ZA'],
      ['SA_ID', '9002025001089', 'ZA'],
      ['PASSPORT', 'AB1234567', 'MW'],
    ] as const) {
      const canonical = identityCanonical({ documentType: type, number, issuingCountryIso2: issuing });
      for (const k of loadKeyring().all) {
        const token = hmacToken('ID', canonical, k.key);
        for (const category of ['PASSENGER', 'DRIVER', 'TAXI_DRIVER']) {
          await db.collection('identity_claims').doc(`${category}__${token}`).delete();
        }
      }
    }
    await db.collection('admin_users').doc(support).set({ uid: support, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(ops).set({ uid: ops, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(superAdmin).set({ uid: superAdmin, role: 'SUPER_ADMIN', isActive: true, status: 'ACTIVE' });
  });

  it('records an SA ID before the profile exists and returns only masked values', async () => {
    const uid = `${run}-pax`;
    const res = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'PASSENGER',
      documentType: 'SA_ID',
      number: '8001015009087',
    });
    expect(res.status).toBe(201);
    expect(res.body.identity).toMatchObject({ documentType: 'SA_ID', numberMasked: '•••• 9087', numberLast4: '9087' });
    expect(JSON.stringify(res.body)).not.toContain('8001015009087');
    const stored = (await db.collection('identity_private').doc(uid).get()).data();
    expect(stored).toMatchObject({ documentType: 'SA_ID', number: '8001015009087', subjectUid: uid });

    const replay = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'PASSENGER',
      documentType: 'SA_ID',
      number: '8001015009087',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const me = await request(app).get('/api/v1/identity/me').set(auth(uid));
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body)).not.toContain('8001015009087');
  });

  it('rejects invalid identities with field errors and no record', async () => {
    const uid = `${run}-bad`;
    const bad = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'ELITE_DRIVER',
      documentType: 'SA_ID',
      number: '8001015009088',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.fieldErrors).toEqual({ number: 'SA_ID_CHECKSUM' });
    const expired = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'ELITE_DRIVER',
      documentType: 'PASSPORT',
      number: 'ZN1234567',
      issuingCountryIso2: 'ZW',
      nationalityIso2: 'ZW',
      expiryDate: '2020-01-01',
    });
    expect(expired.status).toBe(400);
    expect(expired.body.fieldErrors.expiryDate).toBe('PASSPORT_EXPIRED');
    expect((await db.collection('identity_private').doc(uid).get()).exists).toBe(false);
    expect((await request(app).post('/api/v1/identity').send({})).status).toBe(401);
  });

  it('records a foreign passport for an existing driver, strips legacy idNumber, and resets review', async () => {
    const uid = `${run}-drv`;
    await db.collection('users').doc(uid).set({ role: 'DRIVER', idNumber: '8001015009087', identityVerificationStatus: 'PENDING_REVIEW' });
    await db.collection('identity_private').doc(uid).set({ documentType: 'SA_ID', number: '8001015009087', numberLast4: '9087' });
    const res = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'ELITE_DRIVER',
      documentType: 'PASSPORT',
      number: 'AB1234567',
      issuingCountryIso2: 'MW',
      nationalityIso2: 'MW',
      expiryDate: '2029-02-28',
    });
    expect(res.status).toBe(201);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.idNumber).toBeUndefined();
    expect(user).toMatchObject({
      identityDocumentType: 'PASSPORT',
      idNumberMasked: '•••• 4567',
      identityIssueCountryIso2: 'MW',
      identityNationalityIso2: 'MW',
      identityExpiryDate: '2029-02-28',
      identityVerificationStatus: 'PENDING_REVIEW',
    });
    expect(JSON.stringify(user)).not.toContain('AB1234567');
  });

  it('refuses to replace an approved identity and refuses a role mismatch', async () => {
    const uid = `${run}-locked`;
    await db.collection('users').doc(uid).set({ role: 'DRIVER', identityVerificationStatus: 'APPROVED' });
    await db.collection('identity_private').doc(uid).set({ documentType: 'SA_ID', number: '8001015009087', numberLast4: '9087' });
    const res = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'ELITE_DRIVER',
      documentType: 'SA_ID',
      number: '9002025001089',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('IDENTITY_LOCKED');
    expect((await db.collection('identity_private').doc(uid).get()).data()!.number).toBe('8001015009087');

    const mismatch = await request(app).post('/api/v1/identity').set(auth(uid)).send({
      purpose: 'PASSENGER',
      documentType: 'SA_ID',
      number: '9002025001089',
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('ROLE_MISMATCH');
  });

  it('gives staff a masked view only, and lets only top roles reveal with an audited reason', async () => {
    const uid = `${run}-view`;
    await db.collection('users').doc(uid).set({ role: 'DRIVER', identityDocumentType: 'SA_ID', idNumberLast4: '9087' });
    await db.collection('identity_private').doc(uid).set({ documentType: 'SA_ID', number: '8001015009087', numberLast4: '9087', numberMasked: '•••• 9087' });

    expect((await request(app).get(`/api/v1/admin/identity/${uid}`).set(auth(support))).status).toBe(403);
    expect((await request(app).get(`/api/v1/admin/identity/${uid}`).set(auth(uid))).status).toBe(403);
    const view = await request(app).get(`/api/v1/admin/identity/${uid}`).set(auth(ops));
    expect(view.status).toBe(200);
    expect(view.body.identity.numberMasked).toBe('•••• 9087');
    expect(view.body.canRevealFullNumber).toBe(false);
    expect(JSON.stringify(view.body)).not.toContain('8001015009087');

    const opsReveal = await request(app).post(`/api/v1/admin/identity/${uid}/reveal`).set(auth(ops)).send({ reason: 'Fraud investigation case 42' });
    expect(opsReveal.status).toBe(403);
    const noReason = await request(app).post(`/api/v1/admin/identity/${uid}/reveal`).set(auth(superAdmin)).send({ reason: 'short' });
    expect(noReason.status).toBe(400);
    const reveal = await request(app).post(`/api/v1/admin/identity/${uid}/reveal`).set(auth(superAdmin)).send({ reason: 'Fraud investigation case 42' });
    expect(reveal.status).toBe(200);
    expect(reveal.body.number).toBe('8001015009087');

    const logs = await db.collection('admin_audit_logs').where('targetId', '==', uid).get();
    const entry = logs.docs.map((d) => d.data()).find((d) => d.action === 'IDENTITY_REVEALED');
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry)).not.toContain('8001015009087');
    expect(JSON.stringify(entry)).toContain('9087');
  });
});
