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
    },
    ...overrides,
  };
}

/** Seeds an ACTIVE Operating Disc valid for 30 days. Returns the disc id. */
export async function seedActiveDisc(driverUid: string, overrides: Record<string, any> = {}): Promise<string> {
  const id = `disc-${driverUid}`;
  await db.collection('operatingDiscs').doc(id).set({
    driverUid,
    status: 'ACTIVE',
    issuedAt: Date.now() - DAY_MS,
    expiresAt: Date.now() + 30 * DAY_MS,
    ...overrides,
  });
  return id;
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
  await db.collection('users').doc(uid).set({
    ...base,
    ...overrides,
    licenceInfo: mergedLicence,
    documentReview: {
      ...(base.documentReview || {}),
      ...((overrides.documentReview as Record<string, any>) || {}),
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
}
