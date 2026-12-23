import { db } from '../../src/config/firebase';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A driver profile that satisfies every Phase 3 online requirement. */
export function compliantEliteDriver(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    role: 'DRIVER',
    verificationStatus: 'APPROVED',
    identityVerificationStatus: 'APPROVED',
    identityDocumentType: 'SA_ID',
    idNumberLast4: '0086',
    idNumberMasked: '•••• 0086',
    // Individual document approvals — account approval alone is not enough.
    selfiePath: 'driver_documents/test-driver/selfie.jpg',
    idDocumentPath: 'driver_documents/test-driver/id.jpg',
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
      licenceDocumentPath: 'driver_documents/test-driver/licence.jpg',
    },
    vehicleInfo: {
      make: 'Toyota',
      model: 'Corolla',
      year: '2020',
      color: 'White',
      registrationNumber: 'TEST 001 GP',
      vehicleApprovalStatus: 'APPROVED',
      eliteScanStatus: 'APPROVED',
      // Mandatory vehicle licence disc — required for Online under document-expiry policy.
      licenceDiscExpiryDate: '2035-01-01',
      licenceDiscReviewStatus: 'APPROVED',
      licenceDiscRequired: true,
      // Insurance is opt-in mandatory (not required unless flagged / platform default).
      insuranceRequired: false,
      insuranceExpiryDate: '2035-01-01',
      insuranceReviewStatus: 'APPROVED',
      roadworthyExpiresAt: Date.now() + 365 * DAY_MS,
      operatingLicenceExpiresAt: Date.now() + 365 * DAY_MS,
      insuranceExpiresAt: Date.now() + 365 * DAY_MS,
      eliteScanExpiresAt: Date.now() + 365 * DAY_MS,
    },
    eliteScanLedger: {
      renewalDueAtMs: Date.now() + 365 * DAY_MS,
    },
    ...overrides,
  };
}

/** Seeds a complete ACTIVE Operating Disc valid for 30 days. Returns the disc id. */
export async function seedActiveDisc(driverUid: string, overrides: Record<string, any> = {}): Promise<string> {
  const id = `disc-${driverUid}`;
  const issuedAt = Date.now() - DAY_MS;
  const expiresAt = Date.now() + 30 * DAY_MS;
  const discNumber =
    typeof overrides.discNumber === 'string' && overrides.discNumber
      ? overrides.discNumber
      : `EG-${String(Math.abs(hashUid(driverUid)) % 1_000_000).padStart(6, '0')}`;
  await db.collection('operatingDiscs').doc(id).set({
    discId: id,
    discNumber,
    driverUid,
    driverName: 'T.D.',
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
    ...overrides,
  });
  return id;
}

function hashUid(uid: string): number {
  let h = 0;
  for (let i = 0; i < uid.length; i++) h = (h * 31 + uid.charCodeAt(i)) | 0;
  return h;
}

/** Writes a compliant driver profile, approved mandatory document slots, and an active disc. */
export async function seedCompliantEliteDriver(uid: string, overrides: Record<string, any> = {}): Promise<void> {
  const base = compliantEliteDriver({
    selfiePath: `driver_documents/${uid}/selfie.jpg`,
    idDocumentPath: `driver_documents/${uid}/id.jpg`,
    licenceInfo: {
      ...compliantEliteDriver().licenceInfo,
      licenceDocumentPath: `driver_documents/${uid}/licence.jpg`,
    },
  });
  const mergedLicence = {
    ...(base.licenceInfo || {}),
    ...((overrides.licenceInfo as Record<string, any>) || {}),
  };
  const mergedVehicle = {
    ...(base.vehicleInfo || {}),
    ...((overrides.vehicleInfo as Record<string, any>) || {}),
  };
  await db.collection('users').doc(uid).set({
    ...base,
    ...overrides,
    licenceInfo: mergedLicence,
    vehicleInfo: mergedVehicle,
    eliteScanLedger: {
      ...(base.eliteScanLedger || {}),
      ...((overrides.eliteScanLedger as Record<string, any>) || {}),
    },
    documentReview: {
      ...(base.documentReview || {}),
      ...((overrides.documentReview as Record<string, any>) || {}),
      vehicleLicenceDisc: { status: 'APPROVED' },
      vehicleInsurance: { status: 'APPROVED' },
    },
  });
  // Explicit studio approvals — account approval never substitutes for these.
  for (const slot of ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE'] as const) {
    await db.collection('users').doc(uid).collection('verificationStudio').doc(slot).set({
      slot,
      status: 'UPLOADED',
      reviewStatus: 'APPROVED',
      uploadedAt: Date.now(),
      source: 'TEST_SEED',
    });
  }
  await seedActiveDisc(uid);
  await seedVerifiedDriverOtpSession(uid);
  await seedRecentVerifiedIdentityChallenge(uid);
  const { seedDailySafetyDeclarationForToday } = await import('../../src/services/dailySafetyDeclarationService');
  await seedDailySafetyDeclarationForToday(uid);
}

/**
 * A genuinely compliant driver has a recent VERIFIED Identity Shield (random selfie) check.
 * Without one, the heartbeat's fire-and-forget `maybeIssueIdentityChallenge` correctly issues a
 * PENDING challenge and forces the driver offline asynchronously — which made tests that read
 * `isOnline` immediately after go-online race that background job (order-dependent failure).
 * Tests that exercise challenge issuance create their own challenge documents.
 */
export async function seedRecentVerifiedIdentityChallenge(uid: string): Promise<void> {
  const now = Date.now();
  await db.collection('identity_challenges').doc(`${uid}-baseline-verified`).set({
    challengeId: `${uid}-baseline-verified`,
    driverUid: uid,
    status: 'VERIFIED',
    trigger: 'INTERVAL',
    createdAt: now - 60_000,
    updatedAt: now - 30_000,
    dueAt: now + 60_000,
    completedAt: now - 30_000,
    reviewerUid: 'test-seed',
    reviewerDecision: 'VERIFIED',
    decisionReason: 'Test fixture baseline',
    failureCount: 0,
    source: 'TEST_SEED',
  });
}

/** Verified Elite Go API Driver OTP session (auth_otp_sessions) — required before heartbeat online. */
export async function seedVerifiedDriverOtpSession(uid: string): Promise<void> {
  const now = Date.now();
  await db.collection('auth_otp_sessions').doc(uid).set(
    {
      uid,
      verified: true,
      verifiedAt: now,
      expiresAt: now + 12 * 60 * 60 * 1000,
      challengeId: `test-otp-${uid}`,
      channel: 'EMAIL',
      deviceId: 'test-device',
      updatedAt: now,
      source: 'TEST_SEED',
    },
    { merge: true }
  );
}
