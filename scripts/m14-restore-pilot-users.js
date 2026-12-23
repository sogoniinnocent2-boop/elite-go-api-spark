/**
 * Restore Firestore pilot profiles wiped during M14 rules tests.
 * Matches seedCompliantEliteDriver + OTP + daily safety declaration.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

const { db } = require('../dist/config/firebase');

const DAY_MS = 24 * 60 * 60 * 1000;

async function seedCompliantEliteDriver(uid, overrides = {}) {
  const base = {
    role: 'DRIVER',
    verificationStatus: 'APPROVED',
    identityVerificationStatus: 'APPROVED',
    identityDocumentType: 'SA_ID',
    idNumberLast4: '0086',
    selfiePath: `driver_documents/${uid}/selfie.jpg`,
    idDocumentPath: `driver_documents/${uid}/id.jpg`,
    documentReview: {
      selfie: { status: 'APPROVED' },
      identity: { status: 'APPROVED' },
      licence: { status: 'APPROVED' },
      prdp: { status: 'APPROVED' },
      overallStatus: 'APPROVED',
    },
    licenceInfo: {
      licenceNumber: 'LIC-TEST-001',
      expiryDate: '2035-01-01',
      prdpNumber: 'PRDP-TEST-001',
      prdpExpiryDate: '2035-01-01',
      licenceReviewStatus: 'APPROVED',
      prdpReviewStatus: 'APPROVED',
      licenceDocumentPath: `driver_documents/${uid}/licence.jpg`,
    },
    vehicleInfo: {
      make: 'Toyota',
      model: 'Corolla',
      year: '2020',
      color: 'White',
      registrationNumber: 'TEST 001 GP',
      vehicleApprovalStatus: 'APPROVED',
      eliteScanStatus: 'APPROVED',
    },
  };
  await db.collection('users').doc(uid).set({ ...base, ...overrides }, { merge: true });
  for (const slot of ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE']) {
    await db.collection('users').doc(uid).collection('verificationStudio').doc(slot).set({
      slot,
      status: 'UPLOADED',
      reviewStatus: 'APPROVED',
      uploadedAt: Date.now(),
      source: 'M14_RESTORE',
    });
  }
  await db.collection('operatingDiscs').doc(`disc-${uid}`).set({
    driverUid: uid,
    status: 'ACTIVE',
    issuedAt: Date.now() - DAY_MS,
    expiresAt: Date.now() + 30 * DAY_MS,
  });
  const now = Date.now();
  await db.collection('auth_otp_sessions').doc(uid).set(
    {
      uid,
      verified: true,
      verifiedAt: now,
      expiresAt: now + 12 * 60 * 60 * 1000,
      challengeId: `m14-otp-${uid}`,
      channel: 'EMAIL',
      deviceId: 'm14-restore',
      updatedAt: now,
      source: 'M14_RESTORE',
    },
    { merge: true }
  );
  // Clear identity challenges if any
  const ch = await db.collection('identity_challenges').where('driverUid', '==', uid).limit(10).get();
  for (const d of ch.docs) {
    await d.ref.set({ status: 'CLEARED', clearedAt: now, source: 'M14_RESTORE' }, { merge: true });
  }
}

async function main() {
  const passengerUid = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
  const driverUid = process.argv[2];
  if (!driverUid) {
    console.error('Usage: node m14-restore-pilot-users.js <driverUid>');
    process.exit(1);
  }

  await db.collection('users').doc(passengerUid).set(
    {
      role: 'PASSENGER',
      fullName: 'M25 Passenger',
      email: 'replacement.passenger@elitego.test',
      status: 'ACTIVE',
      verificationStatus: 'APPROVED',
      updatedAt: Date.now(),
    },
    { merge: true }
  );

  await seedCompliantEliteDriver(driverUid, {
    email: 'replacement.driver@elitego.test',
    fullName: 'M25 Driver',
    isOnline: false,
    lastKnownLocation: {
      latitude: -26.1076,
      longitude: 28.0567,
      updatedAt: Date.now(),
    },
  });

  // Daily safety via service if compiled
  try {
    const { seedDailySafetyDeclarationForToday } = require('../dist/services/dailySafetyDeclarationService');
    await seedDailySafetyDeclarationForToday(driverUid);
  } catch (e) {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
    await db.collection('dailySafetyDeclarations').doc(`${driverUid}_${today}`).set({
      driverUid,
      date: today,
      satisfied: true,
      createdAt: Date.now(),
      source: 'M14_RESTORE',
      tyresSafe: true,
      brakesWorking: true,
      lightsWorking: true,
      seatbeltsWorking: true,
      noDangerousDamage: true,
      noMechanicalWarning: true,
    });
  }

  console.log(JSON.stringify({ restored: { passengerUid, driverUid } }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
