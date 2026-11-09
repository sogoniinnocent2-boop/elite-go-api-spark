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
    licenceInfo: {
      licenceNumber: 'LIC-TEST-001',
      expiryDate: '2035-01-01',
      prdpNumber: 'PRDP-TEST-001',
      prdpExpiryDate: '2035-01-01',
      licenceReviewStatus: 'APPROVED',
      prdpReviewStatus: 'APPROVED',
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

/** Writes a compliant driver profile and an active disc. */
export async function seedCompliantEliteDriver(uid: string, overrides: Record<string, any> = {}): Promise<void> {
  await db.collection('users').doc(uid).set(compliantEliteDriver(overrides));
  await seedActiveDisc(uid);
}
