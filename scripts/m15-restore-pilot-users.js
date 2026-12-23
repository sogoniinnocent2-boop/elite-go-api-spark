/**
 * M15 — Idempotent restore of authorised EMULATOR_PILOT accounts.
 * Never targets production. Never invents passwords.
 *
 * Usage:
 *   node scripts/m15-restore-pilot-users.js IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ
 *
 * Seeds a COMPLETE Operating Disc (discNumber + createdAt) so /disc/my and
 * eligibility stay consistent — M14 stub discs without createdAt broke Android UI.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

const { db } = require('../dist/config/firebase');

const DAY_MS = 24 * 60 * 60 * 1000;
const PASSENGER_UID = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
const PASSENGER_EMAIL = 'replacement.passenger@elitego.test';
const DRIVER_EMAIL = 'replacement.driver@elitego.test';

function hashUid(uid) {
  let h = 0;
  for (let i = 0; i < uid.length; i++) h = (h * 31 + uid.charCodeAt(i)) | 0;
  return h;
}

async function seedCompleteActiveDisc(uid) {
  const id = `disc-${uid}`;
  const issuedAt = Date.now() - DAY_MS;
  const expiresAt = Date.now() + 30 * DAY_MS;
  const discNumber = `EG-${String(Math.abs(hashUid(uid)) % 1_000_000).padStart(6, '0')}`;
  await db.collection('operatingDiscs').doc(id).set(
    {
      discId: id,
      discNumber,
      driverUid: uid,
      driverName: 'M.D.',
      vehicleRegNumber: 'TEST001GP',
      vehicleMake: 'Toyota',
      vehicleModel: 'Corolla',
      status: 'ACTIVE',
      issuedAt,
      expiresAt,
      createdAt: issuedAt,
      issueFeeCents: 0,
      isFirstIssue: true,
      isReplacement: false,
      auditRef: `DISC-${discNumber}`,
      source: 'M15_RESTORE',
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  return { id, discNumber, expiresAt };
}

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
      // Mandatory vehicle licence disc — required for Online after document-compliance gate.
      licenceDiscExpiryDate: '2035-01-01',
      licenceDiscReviewStatus: 'APPROVED',
      licenceDiscRequired: true,
      insuranceRequired: false,
      roadworthyExpiresAt: Date.now() + 365 * DAY_MS,
      operatingLicenceExpiresAt: Date.now() + 365 * DAY_MS,
      insuranceExpiresAt: Date.now() + 365 * DAY_MS,
      eliteScanExpiresAt: Date.now() + 365 * DAY_MS,
    },
    eliteScanLedger: { renewalDueAtMs: Date.now() + 365 * DAY_MS },
  };
  await db.collection('users').doc(uid).set({ ...base, ...overrides }, { merge: true });
  for (const slot of ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE']) {
    await db.collection('users').doc(uid).collection('verificationStudio').doc(slot).set(
      {
        slot,
        status: 'UPLOADED',
        reviewStatus: 'APPROVED',
        uploadedAt: Date.now(),
        source: 'M15_RESTORE',
      },
      { merge: true }
    );
  }
  const disc = await seedCompleteActiveDisc(uid);
  const now = Date.now();
  await db.collection('auth_otp_sessions').doc(uid).set(
    {
      uid,
      verified: true,
      verifiedAt: now,
      expiresAt: now + 12 * 60 * 60 * 1000,
      challengeId: `m15-otp-${uid}`,
      channel: 'EMAIL',
      deviceId: 'm15-restore',
      updatedAt: now,
      source: 'M15_RESTORE',
    },
    { merge: true }
  );
  const ch = await db.collection('identity_challenges').where('driverUid', '==', uid).limit(10).get();
  for (const d of ch.docs) {
    await d.ref.set({ status: 'CLEARED', clearedAt: now, source: 'M15_RESTORE' }, { merge: true });
  }
  return disc;
}

async function seedDailySafety(driverUid) {
  try {
    const { seedDailySafetyDeclarationForToday } = require('../dist/services/dailySafetyDeclarationService');
    await seedDailySafetyDeclarationForToday(driverUid);
    return 'service';
  } catch {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
    await db.collection('dailySafetyDeclarations').doc(`${driverUid}_${today}`).set(
      {
        driverUid,
        date: today,
        satisfied: true,
        createdAt: Date.now(),
        source: 'M15_RESTORE',
        tyresSafe: true,
        brakesWorking: true,
        lightsWorking: true,
        seatbeltsWorking: true,
        noDangerousDamage: true,
        noMechanicalWarning: true,
      },
      { merge: true }
    );
    return 'direct';
  }
}

async function main() {
  const driverUid = process.argv[2] || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  if (!/^[A-Za-z0-9]{20,}$/.test(driverUid)) {
    console.error('Refusing: driverUid does not look like a Firebase uid.');
    process.exit(1);
  }

  await db.collection('users').doc(PASSENGER_UID).set(
    {
      role: 'PASSENGER',
      fullName: 'M25 Passenger',
      email: PASSENGER_EMAIL,
      status: 'ACTIVE',
      verificationStatus: 'APPROVED',
      updatedAt: Date.now(),
      source: 'M15_RESTORE',
    },
    { merge: true }
  );

  const disc = await seedCompliantEliteDriver(driverUid, {
    email: DRIVER_EMAIL,
    fullName: 'M25 Driver',
    isOnline: false,
    lastKnownLocation: {
      latitude: -26.1076,
      longitude: 28.0567,
      updatedAt: Date.now(),
    },
  });

  const safety = await seedDailySafety(driverUid);

  console.log(
    JSON.stringify(
      {
        environment: process.env.FIRESTORE_EMULATOR_HOST || null,
        restored: {
          passengerUid: PASSENGER_UID,
          passengerEmail: PASSENGER_EMAIL,
          driverUid,
          driverEmail: DRIVER_EMAIL,
          disc,
          dailySafety: safety,
        },
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
