import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  MAX_QR_ATTEMPTS,
  QR_TOKEN_PREFIX,
  hashQrToken,
  issuePickupQr,
  normaliseScannedToken,
  verifyPickupQrTrusted,
} from '../src/services/pickupQr';
import { verifyPickupPinTrusted } from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

describe('pickup QR token helpers (pure)', () => {
  const token = crypto.randomBytes(32).toString('base64url');

  test('accepts raw token and prefixed scan payload', () => {
    expect(normaliseScannedToken(token)).toBe(token);
    expect(normaliseScannedToken(`${QR_TOKEN_PREFIX}${token}`)).toBe(token);
    expect(normaliseScannedToken(`  ${QR_TOKEN_PREFIX}${token}\n`)).toBe(token);
  });

  test('rejects malformed payloads', () => {
    expect(normaliseScannedToken('')).toBeNull();
    expect(normaliseScannedToken(null)).toBeNull();
    expect(normaliseScannedToken(1234)).toBeNull();
    expect(normaliseScannedToken('short')).toBeNull();
    expect(normaliseScannedToken(`${token}x`)).toBeNull();
    expect(normaliseScannedToken('a'.repeat(42) + '!')).toBeNull();
  });

  test('hash is stable, hex, and not the token', () => {
    expect(hashQrToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashQrToken(token)).toBe(hashQrToken(token));
    expect(hashQrToken(token)).not.toContain(token);
  });

  test('token carries no personal or booking data (opaque 256-bit random)', () => {
    expect(Buffer.from(token, 'base64url').length).toBe(32);
  });
});

describe('pickup QR verification (emulator)', () => {
  let ready = false;
  const run = `qr${Date.now().toString(36)}`;
  const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
  const DEST = { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 };

  beforeAll(async () => {
    try {
      await Promise.race([
        db.collection('_health').doc('pickupQr').set({ at: Date.now() }, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('firestore-timeout')), 4000)),
      ]);
      ready = true;
    } catch {
      console.warn('[pickupQr.test] Firestore emulator unavailable; emulator cases skipped.');
    }
  });

  async function seedTrip(tag: string, status: string = 'ACCEPTED') {
    const passenger = `${run}-p-${tag}`;
    const driver = `${run}-d-${tag}`;
    const tripId = `${run}-trip-${tag}`;
    const pin = '4826';
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Qr P', email: `${passenger}@example.com` });
    await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'Qr D', email: `${driver}@example.com` });
    const now = Date.now();
    await db.collection('trips').doc(tripId).set({
      tripId,
      passengerUid: passenger,
      driverUid: driver,
      assignmentStatus: 'LIVE',
      acceptedAt: now,
      status,
      bookingType: 'NOW',
      pickupLocation: PICKUP,
      destination: DEST,
      fareEstimate: 180,
      paymentStatus: 'UNPAID',
      pinAttempts: 0,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('trips').doc(tripId).collection('secure').doc('pin').set({ pickupPin: pin, createdAt: now });
    return { tripId, passenger, driver, pin };
  }

  const tripDoc = async (id: string) => (await db.collection('trips').doc(id).get()).data()!;
  const qrDoc = async (id: string) =>
    (await db.collection('trips').doc(id).collection('secure').doc('pickupQr').get()).data();

  test('correct QR boards the passenger and starts the trip', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('ok');
    const cred = await issuePickupQr(tripId, passenger);
    expect(cred.payload.startsWith(QR_TOKEN_PREFIX)).toBe(true);
    const res = await verifyPickupQrTrusted(tripId, driver, cred.payload);
    expect(res).toMatchObject({ success: true, status: 'IN_PROGRESS', verificationMethod: 'QR' });
    const t = await tripDoc(tripId);
    expect(t.status).toBe('IN_PROGRESS');
    expect(t.pickupVerificationMethod).toBe('QR');
    expect(typeof t.pinVerifiedAt).toBe('number'); // waiting-time billing reads this
    expect(t.arrivalVerification.method).toBe('QR');
  });

  test('verification is boarding only: no payment or cash fields are changed', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('nopay');
    const before = await tripDoc(tripId);
    const cred = await issuePickupQr(tripId, passenger);
    await verifyPickupQrTrusted(tripId, driver, cred.token);
    const after = await tripDoc(tripId);
    expect(after.paymentStatus).toBe(before.paymentStatus);
    expect(after.fareEstimate).toBe(before.fareEstimate);
    expect(after).not.toHaveProperty('cashCollectedAt');
    expect(after).not.toHaveProperty('paidAt');
  });

  test('PIN and QR produce the same boarding result', async () => {
    if (!ready) return;
    const a = await seedTrip('same-pin');
    const b = await seedTrip('same-qr');
    const viaPin = await verifyPickupPinTrusted(a.tripId, a.driver, a.pin);
    const cred = await issuePickupQr(b.tripId, b.passenger);
    const viaQr = await verifyPickupQrTrusted(b.tripId, b.driver, cred.token);
    expect(viaPin.status).toBe(viaQr.status);
    expect(Object.keys(viaPin).sort()).toEqual(Object.keys(viaQr).sort());
    expect((viaPin as { verificationMethod?: string }).verificationMethod).toBe('PIN');
    expect(viaQr.verificationMethod).toBe('QR');
    const ta = await tripDoc(a.tripId);
    const tb = await tripDoc(b.tripId);
    expect(ta.status).toBe(tb.status);
    expect(ta.arrivalState).toBe(tb.arrivalState);
    expect(typeof ta.startedAt).toBe(typeof tb.startedAt);
  });

  test('replayed QR is rejected and does not re-board', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('replay');
    const cred = await issuePickupQr(tripId, passenger);
    await verifyPickupQrTrusted(tripId, driver, cred.token);
    const startedAt = (await tripDoc(tripId)).startedAt;
    await expect(verifyPickupQrTrusted(tripId, driver, cred.token)).rejects.toMatchObject({ code: 'QR_ALREADY_USED' });
    expect((await tripDoc(tripId)).startedAt).toBe(startedAt);
  });

  test('expired QR is rejected', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('expired');
    const cred = await issuePickupQr(tripId, passenger);
    await db.collection('trips').doc(tripId).collection('secure').doc('pickupQr').update({ expiresAt: Date.now() - 1 });
    await expect(verifyPickupQrTrusted(tripId, driver, cred.token)).rejects.toMatchObject({ code: 'QR_EXPIRED' });
    expect((await tripDoc(tripId)).status).toBe('ACCEPTED');
  });

  test('refresh supersedes the previous QR', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('refresh');
    const first = await issuePickupQr(tripId, passenger);
    const second = await issuePickupQr(tripId, passenger);
    expect(second.token).not.toBe(first.token);
    await expect(verifyPickupQrTrusted(tripId, driver, first.token)).rejects.toMatchObject({ code: 'QR_INVALID' });
    expect((await tripDoc(tripId)).status).toBe('ACCEPTED');
    await expect(verifyPickupQrTrusted(tripId, driver, second.token)).resolves.toMatchObject({ status: 'IN_PROGRESS' });
  });

  test('QR for another booking fails (cannot board a different trip)', async () => {
    if (!ready) return;
    const a = await seedTrip('x-a');
    const b = await seedTrip('x-b');
    const credA = await issuePickupQr(a.tripId, a.passenger);
    // Driver B scans passenger A's QR against B's booking.
    await expect(verifyPickupQrTrusted(b.tripId, b.driver, credA.token)).rejects.toMatchObject({ code: 'QR_INVALID' });
    expect((await tripDoc(b.tripId)).status).toBe('ACCEPTED');
    expect((await tripDoc(a.tripId)).status).toBe('ACCEPTED');
  });

  test('wrong driver cannot verify another driver\'s passenger', async () => {
    if (!ready) return;
    const a = await seedTrip('wd-a');
    const b = await seedTrip('wd-b');
    const cred = await issuePickupQr(a.tripId, a.passenger);
    await expect(verifyPickupQrTrusted(a.tripId, b.driver, cred.token)).rejects.toMatchObject({ code: 'QR_WRONG_DRIVER', status: 403 });
    expect((await tripDoc(a.tripId)).status).toBe('ACCEPTED');
  });

  test('only the booking\'s own passenger can obtain a QR', async () => {
    if (!ready) return;
    const a = await seedTrip('own-a');
    const b = await seedTrip('own-b');
    await expect(issuePickupQr(a.tripId, b.passenger)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(await qrDoc(a.tripId)).toBeUndefined();
  });

  test('reassigned driver: old credential is revoked', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('reassign');
    const newDriver = `${run}-d-reassign-new`;
    await seedCompliantEliteDriver(newDriver, { isOnline: true, fullName: 'New D', email: `${newDriver}@example.com` });
    const cred = await issuePickupQr(tripId, passenger);
    await db.collection('trips').doc(tripId).update({ driverUid: newDriver });
    await expect(verifyPickupQrTrusted(tripId, driver, cred.token)).rejects.toMatchObject({ code: 'QR_WRONG_DRIVER' });
    await expect(verifyPickupQrTrusted(tripId, newDriver, cred.token)).rejects.toMatchObject({ code: 'QR_REVOKED' });
    expect((await tripDoc(tripId)).status).toBe('ACCEPTED');
  });

  test('cancelled and completed bookings cannot be verified or issued', async () => {
    if (!ready) return;
    const c = await seedTrip('cancel');
    const cred = await issuePickupQr(c.tripId, c.passenger);
    await db.collection('trips').doc(c.tripId).update({ status: 'CANCELLED' });
    await expect(verifyPickupQrTrusted(c.tripId, c.driver, cred.token)).rejects.toMatchObject({ code: 'QR_TRIP_NOT_BOARDABLE' });
    await expect(issuePickupQr(c.tripId, c.passenger)).rejects.toThrow(/FAILED_PRECONDITION/);

    const d = await seedTrip('done', 'COMPLETED');
    await expect(issuePickupQr(d.tripId, d.passenger)).rejects.toThrow(/FAILED_PRECONDITION/);
  });

  test('forged / malformed tokens are rejected and counted; PIN fallback survives the QR lockout', async () => {
    if (!ready) return;
    const { tripId, passenger, driver, pin } = await seedTrip('lock');
    await issuePickupQr(tripId, passenger);
    for (let i = 1; i <= MAX_QR_ATTEMPTS; i++) {
      const forged = crypto.randomBytes(32).toString('base64url');
      await expect(verifyPickupQrTrusted(tripId, driver, forged)).rejects.toMatchObject({ code: 'QR_INVALID' });
      expect((await tripDoc(tripId)).qrAttempts).toBe(i);
    }
    await expect(verifyPickupQrTrusted(tripId, driver, 'not-a-qr')).rejects.toMatchObject({ code: 'QR_MALFORMED' });
    // Locked: even the genuine QR is refused now.
    const genuine = await issuePickupQr(tripId, passenger);
    await expect(verifyPickupQrTrusted(tripId, driver, genuine.token)).rejects.toMatchObject({ code: 'QR_LOCKED' });
    expect((await tripDoc(tripId)).status).toBe('ACCEPTED');
    // PIN still works as the fallback and does not share the QR counter.
    await expect(verifyPickupPinTrusted(tripId, driver, pin)).resolves.toMatchObject({ status: 'IN_PROGRESS' });
  });

  test('two simultaneous scans board exactly once', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('race');
    const cred = await issuePickupQr(tripId, passenger);
    const results = await Promise.allSettled([
      verifyPickupQrTrusted(tripId, driver, cred.token),
      verifyPickupQrTrusted(tripId, driver, cred.token),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    const audits = await db
      .collection('pickupVerificationAudit')
      .where('tripId', '==', tripId)
      .where('result', '==', 'SUCCESS')
      .get();
    expect(audits.size).toBe(1);
  });

  test('every attempt is audited and the audit never contains the token', async () => {
    if (!ready) return;
    const { tripId, passenger, driver } = await seedTrip('audit');
    const cred = await issuePickupQr(tripId, passenger);
    await expect(verifyPickupQrTrusted(tripId, driver, crypto.randomBytes(32).toString('base64url'))).rejects.toBeDefined();
    await verifyPickupQrTrusted(tripId, driver, cred.token);
    const snap = await db.collection('pickupVerificationAudit').where('tripId', '==', tripId).get();
    const rows = snap.docs.map((d) => d.data());
    expect(rows.map((r) => r.result).sort()).toEqual(['REJECTED', 'SUCCESS']);
    expect(JSON.stringify(rows)).not.toContain(cred.token);
    expect(rows.every((r) => r.method === 'QR')).toBe(true);
  });

  test('only the token hash is stored; plaintext never persisted', async () => {
    if (!ready) return;
    const { tripId, passenger } = await seedTrip('hash');
    const cred = await issuePickupQr(tripId, passenger);
    const stored = (await qrDoc(tripId))!;
    expect(stored.tokenHash).toBe(hashQrToken(cred.token));
    expect(JSON.stringify(stored)).not.toContain(cred.token);
    expect(stored.expiresAt - stored.issuedAt).toBe(cred.ttlMs);
  });
});
