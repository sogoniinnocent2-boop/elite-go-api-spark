import { db } from '../src/config/firebase';
import {
  MIGRATION_RUNS_COLLECTION,
  planTaxiMigration,
  planUserMigration,
  runIdentityMigration,
} from '../src/services/identityMigration';

const TODAY = '2026-11-09';
const PREFIX = 'mig-p3-';
const only = (_source: string, docId: string) => docId.startsWith(PREFIX);

describe('identity migration planning (pure)', () => {
  it('keeps passport letters and marks legacy values that fail validation for review', () => {
    const passport = planUserMigration(`${PREFIX}a`, {
      idNumber: 'ab 123-456c',
      identityDocumentType: 'PASSPORT',
      identityIssueCountryIso2: 'zw',
      identityNationalityIso2: 'zw',
      identityExpiryDate: '2030-01-01',
    }, TODAY)!;
    expect(passport.number).toBe('AB123456C');
    expect(passport.record.legacyValidation).toBe('VALID');
    expect(passport.profilePatch.idNumberMasked).toBe('•••• 456C');

    const badChecksum = planUserMigration(`${PREFIX}b`, { idNumber: '8001015009088' }, TODAY)!;
    expect(badChecksum.documentType).toBe('SA_ID');
    expect(badChecksum.number).toBe('8001015009088');
    expect(badChecksum.record.legacyValidation).toBe('NEEDS_REVIEW');
    expect(badChecksum.record.legacyValidationCodes).toEqual(['SA_ID_CHECKSUM']);
  });

  it('skips profiles that hold no full number', () => {
    expect(planUserMigration('x', { idNumberLast4: '9087' })).toBeNull();
    expect(planUserMigration('x', { idNumber: '•••• 9087' })).toBeNull();
    expect(planTaxiMigration('taxi_operators', 'x', { saIdNumber: '••••9087' })).toBeNull();
  });

  it('uses the engine keys for taxi records', () => {
    expect(planTaxiMigration('taxi_operators', 'op1', { saIdNumber: '8001015009087' }, TODAY)!.key).toBe('op1');
    expect(planTaxiMigration('taxi_sponsored_drivers', 'drv1', { passportNumber: 'P1234567', passportIssueCountry: 'MZ', nationality: 'MZ', passportExpiry: '2031-01-01' }, TODAY)!.key).toBe('app_drv1');
  });
});

describe('identity migration on the emulator', () => {
  const ids = {
    user: `${PREFIX}user`,
    userBad: `${PREFIX}user-bad`,
    userConflict: `${PREFIX}user-conflict`,
    userMasked: `${PREFIX}user-masked`,
    operator: `${PREFIX}op`,
    sponsored: `${PREFIX}drv`,
  };

  beforeAll(async () => {
    const batch = db.batch();
    for (const key of [ids.user, ids.userBad, ids.operator, `app_${ids.sponsored}`]) {
      batch.delete(db.collection('identity_private').doc(key));
    }
    batch.set(db.collection('users').doc(ids.user), { role: 'PASSENGER', idNumber: '8001015009087' });
    batch.set(db.collection('users').doc(ids.userBad), { role: 'DRIVER', idNumber: '8001015009088' });
    batch.set(db.collection('users').doc(ids.userConflict), { role: 'PASSENGER', idNumber: '9002025001089' });
    batch.set(db.collection('users').doc(ids.userMasked), { role: 'PASSENGER', idNumberMasked: '•••• 2083', idNumberLast4: '2083' });
    batch.set(db.collection('identity_private').doc(ids.userConflict), { documentType: 'SA_ID', number: '8505055002083' });
    batch.set(db.collection('taxi_operators').doc(ids.operator), { accountKind: 'FLEET_OWNER', saIdNumber: '8505055002083' });
    batch.set(db.collection('taxi_sponsored_drivers').doc(ids.sponsored), {
      identityDocumentType: 'PASSPORT',
      passportNumber: 'MZ9876543',
      passportIssueCountry: 'MZ',
      nationality: 'MZ',
      passportExpiry: '2031-06-30',
    });
    await batch.commit();
  });

  it('dry run reports counts and writes nothing', async () => {
    const summary = await runIdentityMigration(db, { apply: false, today: TODAY, include: only });
    expect(summary.mode).toBe('DRY_RUN');
    expect(summary.outcomes).toMatchObject({ MIGRATED: 4, CONFLICT: 1, NO_FULL_NUMBER: 1 });
    expect((await db.collection('identity_private').doc(ids.user).get()).exists).toBe(false);
    expect((await db.collection('users').doc(ids.user).get()).data()?.idNumber).toBe('8001015009087');
  });

  it('apply copies, verifies, masks, preserves invalid legacy values and never overwrites a conflict', async () => {
    const summary = await runIdentityMigration(db, { apply: true, today: TODAY, include: only });
    expect(summary.outcomes).toMatchObject({ MIGRATED: 4, CONFLICT: 1, NO_FULL_NUMBER: 1, VERIFY_FAILED: 0 });
    expect(summary.needsReview).toBe(1);

    const priv = (await db.collection('identity_private').doc(ids.user).get()).data()!;
    expect(priv).toMatchObject({ documentType: 'SA_ID', number: '8001015009087', source: 'PHASE3_MIGRATION', legacyValidation: 'VALID' });
    const user = (await db.collection('users').doc(ids.user).get()).data()!;
    expect(user.idNumber).toBeUndefined();
    expect(user).toMatchObject({ idNumberMasked: '•••• 9087', idNumberLast4: '9087', identityRecordStatus: 'RECORDED' });

    const bad = (await db.collection('identity_private').doc(ids.userBad).get()).data()!;
    expect(bad).toMatchObject({ number: '8001015009088', legacyValidation: 'NEEDS_REVIEW' });

    const conflictUser = (await db.collection('users').doc(ids.userConflict).get()).data()!;
    expect(conflictUser.idNumber).toBe('9002025001089');
    expect((await db.collection('identity_private').doc(ids.userConflict).get()).data()!.number).toBe('8505055002083');

    const op = (await db.collection('taxi_operators').doc(ids.operator).get()).data()!;
    expect(op).toMatchObject({ saIdNumber: '••••2083', identityRef: ids.operator });
    expect((await db.collection('identity_private').doc(ids.operator).get()).data()!.number).toBe('8505055002083');

    const drv = (await db.collection('taxi_sponsored_drivers').doc(ids.sponsored).get()).data()!;
    expect(drv).toMatchObject({ passportNumber: '••••6543', identityRef: `app_${ids.sponsored}` });
    expect((await db.collection('identity_private').doc(`app_${ids.sponsored}`).get()).data()).toMatchObject({
      number: 'MZ9876543',
      nationalityIso2: 'MZ',
      expiryDate: '2031-06-30',
    });

    const runs = await db.collection(MIGRATION_RUNS_COLLECTION).where('mode', '==', 'APPLY').get();
    const text = JSON.stringify(runs.docs.map((d) => d.data()));
    expect(runs.size).toBeGreaterThan(0);
    for (const n of ['8001015009087', '8001015009088', '8505055002083', 'MZ9876543']) expect(text).not.toContain(n);
  });

  it('is idempotent on a second apply', async () => {
    const summary = await runIdentityMigration(db, { apply: true, today: TODAY, include: only });
    expect(summary.outcomes).toMatchObject({ MIGRATED: 0, CONFLICT: 1, NO_FULL_NUMBER: 5 });
  });
});
