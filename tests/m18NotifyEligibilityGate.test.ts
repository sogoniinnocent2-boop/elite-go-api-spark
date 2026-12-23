/**
 * M18/FINAL — trip request fan-out must not notify RESTRICTED or Identity Shield PENDING drivers.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

import crypto from 'crypto';
import { db } from '../src/config/firebase';
import { drainPendingNotifications, notifyTripRequested } from '../src/services/notificationService';

const run = `m18n-${Date.now().toString(36)}`;

async function seedOnlineDriver(uid: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  await db
    .collection('users')
    .doc(uid)
    .set(
      {
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        accountStatus: 'ACTIVE',
        status: 'ACTIVE',
        isOnline: true,
        identityDocumentType: 'SA_ID',
        selfiePath: 'selfies/x.jpg',
        documentReview: {
          selfie: { status: 'APPROVED' },
          identity: { status: 'APPROVED' },
          licence: { status: 'APPROVED' },
          prdp: { status: 'APPROVED' },
        },
        identityVerificationStatus: 'APPROVED',
        licenceInfo: {
          licenceNumber: '123456',
          expiryDate: '2030-01-01',
          licenceReviewStatus: 'APPROVED',
          prdpNumber: 'P1',
          prdpExpiryDate: '2030-01-01',
          prdpReviewStatus: 'APPROVED',
        },
        vehicleInfo: {
          registrationNumber: 'ABC123GP',
          vehicleApprovalStatus: 'APPROVED',
          year: '2020',
          eliteScanStatus: 'APPROVED',
        },
        lastKnownLocation: { latitude: -26.1076, longitude: 28.0567, updatedAt: now },
        matchingLocation: { latitude: -26.1076, longitude: 28.0567, updatedAt: now, source: 'PILOT_MATCHING_PIN' },
        ...overrides,
      },
      { merge: true }
    );
  await db.collection('operating_discs').doc(`${uid}-disc`).set(
    {
      driverUid: uid,
      status: 'ACTIVE',
      discNumber: `D-${uid.slice(0, 6)}`,
      createdAt: now,
      expiresAt: now + 86_400_000,
    },
    { merge: true }
  );
}

async function broadcastTokenCount(tripId: string) {
  await notifyTripRequested(tripId, `${run}-pax`, 'Sandton City', {
    rideCategory: 'standard',
    pickupLatitude: -26.1076,
    pickupLongitude: 28.0567,
  });
  await drainPendingNotifications();
  const logId = crypto.createHash('sha256').update(`TRIP_REQUESTED-${tripId}-broadcast`).digest('hex').slice(0, 20);
  const snap = await db.collection('notificationLogs').doc(logId).get();
  expect(snap.exists).toBe(true);
  return {
    tokenCount: Number(snap.data()?.tokenCount || 0),
    notified: ((await db.collection('trips').doc(tripId).get()).data()?.notifiedDriverUids || []) as string[],
  };
}

describe('M18 notifyTripRequested eligibility gate', () => {
  const lat = -26.1076;
  const lng = 28.0567;

  afterAll(async () => {
    await drainPendingNotifications();
  });

  it('does not notify RESTRICTED drivers and force-offlines them', async () => {
    const uid = `${run}-restricted`;
    await seedOnlineDriver(uid, { accountStatus: 'RESTRICTED', status: 'RESTRICTED' });
    const tripId = `${run}-trip-restricted`;
    await db.collection('trips').doc(tripId).set({
      passengerUid: `${run}-pax`,
      status: 'REQUESTED',
      rideCategory: 'standard',
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      pickupLocation: { latitude: lat, longitude: lng, address: 'Sandton' },
      destination: { latitude: lat + 0.01, longitude: lng, address: 'Rosebank' },
    });

    const out = await broadcastTokenCount(tripId);
    expect(out.notified).not.toContain(uid);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.isOnline).toBe(false);
    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  it('does not notify Identity Shield PENDING drivers and force-offlines them', async () => {
    const uid = `${run}-pending`;
    await seedOnlineDriver(uid, { accountStatus: 'ACTIVE', status: 'ACTIVE', isOnline: true });
    await db.collection('identity_challenges').doc(`${uid}-ch`).set({
      challengeId: `${uid}-ch`,
      driverUid: uid,
      status: 'PENDING',
      trigger: 'INTERVAL',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      dueAt: Date.now() + 15 * 60_000,
    });
    const tripId = `${run}-trip-pending`;
    await db.collection('trips').doc(tripId).set({
      passengerUid: `${run}-pax`,
      status: 'REQUESTED',
      rideCategory: 'standard',
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      pickupLocation: { latitude: lat, longitude: lng, address: 'Sandton' },
      destination: { latitude: lat + 0.01, longitude: lng, address: 'Rosebank' },
    });

    const out = await broadcastTokenCount(tripId);
    expect(out.notified).not.toContain(uid);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.isOnline).toBe(false);
    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });
});
