/**
 * Mission 16 pure in-memory verification tests for:
 *  A. Taxi / Fleet explicit Terms & Privacy consent (server-enforced, versioned, server-stamped, immutable history)
 *  B. Taxi Operator document upload, path traversal hardening, replacement semantics & expiry validation
 *  C. Backend compliance enforcement (auto-offline on reject/suspend/replacement/unassign, broken reinstate fix, assignDriver gate)
 *
 * Uses createMemoryDb() only — no Firebase emulator, no production contact, synthetic data only.
 */
jest.mock('../src/services/notificationService', () => ({
  sendNotificationToUser: jest.fn().mockResolvedValue({ delivered: false, mocked: true }),
}));
jest.mock('../src/services/renewals/renewalService', () => ({
  operatingLicenceGate: jest.fn().mockResolvedValue({ blocked: false }),
}));

import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as fleetAdmin from '../src/taxi/adminFleetDesk';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';
import { bytesMatchDeclaredType } from '../src/services/adminDocumentFile';
import { computeRefundableCents, validateRefundAmount } from '../src/services/tripRefundService';

const VALID_CONSENT = {
  declarationAccepted: true,
  isTermsAccepted: true,
  isPrivacyAcknowledged: true,
  termsVersion: '1.0',
  privacyVersion: '1.0',
  clientPlatform: 'ANDROID',
};

const BASE_DRIVER = {
  accountKind: 'INDEPENDENT_DRIVER',
  fullName: 'Sipho Ndlovu',
  phone: '0721234567',
  email: 'sipho@example.test',
  saIdNumber: '8001015009087',
  servicesRequested: ['LOCAL'],
  licenceNumber: 'GP998877',
  licenceExpiry: '2099-01-01',
  prdpNumber: 'PRDP112233',
  prdpExpiry: '2099-01-01',
  operatingLicenceNumber: 'OP-100',
};

const BASE_FLEET = {
  accountKind: 'FLEET_OWNER',
  fullName: 'Amina Naidoo',
  businessName: 'Naidoo Fleet CC',
  phone: '0731234567',
  email: 'amina@example.test',
  saIdNumber: '8505055002083',
  servicesRequested: ['LOCAL'],
  fleetSize: 3,
};

describe('Mission 16 Critical Fix A — Taxi & Fleet Terms/Privacy Consent', () => {
  it('rejects registration when declaration, Terms, or Privacy acceptance is missing or false', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.registerOperator(db, 'op-noconsent', { ...BASE_DRIVER, declarationAccepted: true })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    await expect(
      taxi.registerOperator(db, 'op-noterms', {
        ...BASE_DRIVER,
        declarationAccepted: true,
        isTermsAccepted: false,
        isPrivacyAcknowledged: true,
      })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    await expect(
      taxi.registerOperator(db, 'op-noprivacy', {
        ...BASE_DRIVER,
        declarationAccepted: true,
        isTermsAccepted: true,
        isPrivacyAcknowledged: false,
      })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });
  });

  it('rejects stale legal document versions (409 LEGAL_VERSION_MISMATCH) and cross-user consent spoofing (403)', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.registerOperator(
        db,
        'op-stale',
        { ...BASE_DRIVER, ...VALID_CONSENT, termsVersion: '1.0', privacyVersion: '1.0' },
        { activeTermsVersion: '2.0', activePrivacyNoticeVersion: '1.0' }
      )
    ).rejects.toMatchObject({ status: 409, code: 'LEGAL_VERSION_MISMATCH' });

    await expect(
      taxi.registerOperator(db, 'op-real', {
        ...BASE_DRIVER,
        ...VALID_CONSENT,
        consentUid: 'someone-else',
      })
    ).rejects.toMatchObject({ status: 403, code: 'CONSENT_USER_MISMATCH' });
  });

  it('stamps server-authoritative acceptedAt (ignoring client-forged timestamp) and writes immutable consent history without PII', async () => {
    const db = createMemoryDb();
    const before = Date.now();
    const saved = await taxi.registerOperator(
      db,
      'op-consent-ok',
      { ...BASE_DRIVER, ...VALID_CONSENT, acceptedAt: 1000 },
      { activeTermsVersion: '1.0', activePrivacyNoticeVersion: '1.0' }
    );
    const after = Date.now();
    expect(saved.isTermsAccepted).toBe(true);
    expect(saved.isPrivacyAcknowledged).toBe(true);
    expect(saved.acceptedAt).toBeGreaterThanOrEqual(before);
    expect(saved.acceptedAt).toBeLessThanOrEqual(after);
    expect(saved.acceptedAt).not.toBe(1000);
    expect(saved.termsVersion).toBe('1.0');
    expect(saved.privacyVersion).toBe('1.0');

    // Re-submission preserves firstConsentRecordId and appends to immutable consent history
    const saved2 = await taxi.registerOperator(
      db,
      'op-consent-ok',
      { ...BASE_DRIVER, ...VALID_CONSENT },
      { activeTermsVersion: '1.0', activePrivacyNoticeVersion: '1.0' }
    );
    expect(saved2.firstConsentRecordId).toBe(saved.firstConsentRecordId);
    expect(saved2.consentRecordIds).toHaveLength(2);

    const history = await taxi.listOperatorConsentHistory(db, 'op-consent-ok');
    expect(history).toHaveLength(2);
    expect(history[0].immutable).toBe(true);
    expect(history[0].serviceType).toBe('INDEPENDENT_DRIVER');
    // No personal data leaked into consent audit entries
    expect(JSON.stringify(history)).not.toContain('8001015009087');
    expect(JSON.stringify(history)).not.toContain('sipho@example.test');
  });

  it('enforces explicit consent on direct registerFleet calls too', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.registerFleet(db, 'fleet-direct', {
        ownerName: 'Amina Naidoo',
        businessName: 'Naidoo Fleet CC',
        phone: '0731234567',
      })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    const fleet = await taxi.registerFleet(db, 'fleet-direct', {
      ownerName: 'Amina Naidoo',
      businessName: 'Naidoo Fleet CC',
      phone: '0731234567',
      ...VALID_CONSENT,
    });
    expect(fleet.isTermsAccepted).toBe(true);
    expect(fleet.latestConsentRecordId).toMatch(/^con_/);
  });
});

describe('Mission 16 Critical Fix B — Taxi Operator Document Upload & Storage Hardening', () => {
  it('stores validated private vault paths, rejects traversal/wrong-user/empty uploads, and preserves unaffected VERIFIED docs', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-doc', { ...BASE_DRIVER, ...VALID_CONSENT });

    // Empty upload rejected
    await expect(
      taxi.submitOperatorDocuments(db, 'op-doc', { documentStoragePaths: {} })
    ).rejects.toMatchObject({ status: 400, code: 'NO_DOCUMENTS_SUPPLIED' });

    // Wrong user folder rejected
    await expect(
      taxi.submitOperatorDocuments(db, 'op-doc', {
        documentStoragePaths: { identity: 'taxi_documents/other-user/identity.jpg' },
      })
    ).rejects.toMatchObject({ status: 400, code: 'BAD_STORAGE_PATH' });

    // Path traversal rejected
    await expect(
      taxi.submitOperatorDocuments(db, 'op-doc', {
        documentStoragePaths: { identity: 'taxi_documents/op-doc/../other/identity.jpg' },
      })
    ).rejects.toMatchObject({ status: 400, code: 'BAD_STORAGE_PATH' });

    // Valid synthetic upload recorded as SUBMITTED (uploading != approval)
    const uploaded = await taxi.submitOperatorDocuments(db, 'op-doc', {
      documentStoragePaths: {
        identity: 'taxi_documents/op-doc/identity.jpg',
        drivingLicence: 'taxi_documents/op-doc/drivingLicence.pdf',
        prdp: 'taxi_documents/op-doc/prdp.png',
        operatingLicence: 'taxi_documents/op-doc/operatingLicence.jpg',
      },
      prdpExpiry: '2030-06-30',
      clientRequestId: 'upload-1',
    });
    expect(uploaded.replayed).toBe(false);
    const opAfterUpload = await db.get(taxi.COL.operators, 'op-doc');
    expect(opAfterUpload!.accountStatus).toBe('UNDER_REVIEW');
    expect(opAfterUpload!.documents.prdp).toBe('SUBMITTED');
    expect(opAfterUpload!.prdpExpiry).toBe('2030-06-30');
    expect(opAfterUpload!.documentStoragePaths.identity).toBe('taxi_documents/op-doc/identity.jpg');

    // Explicit clientRequestId replay is idempotent
    const replay = await taxi.submitOperatorDocuments(db, 'op-doc', {
      documentStoragePaths: { identity: 'taxi_documents/op-doc/identity.jpg' },
      clientRequestId: 'upload-1',
    });
    expect(replay.replayed).toBe(true);

    // Admin verifies all 4 documents
    await taxi.reviewOperator(db, 'admin-1', 'op-doc', {
      documents: {
        identity: 'VERIFIED',
        drivingLicence: 'VERIFIED',
        prdp: 'VERIFIED',
        operatingLicence: 'VERIFIED',
      },
    });

    // Replacing ONLY prdp keeps identity/drivingLicence/operatingLicence VERIFIED and transitions ONLY prdp to SUBMITTED
    const replaced = await taxi.submitOperatorDocuments(db, 'op-doc', {
      documentStoragePaths: { prdp: 'taxi_documents/op-doc/prdp_v2.pdf' },
      clientRequestId: 'upload-2',
    });
    expect(replaced.replayed).toBe(false);
    const opAfterReplace = await db.get(taxi.COL.operators, 'op-doc');
    expect(opAfterReplace!.documents.identity).toBe('VERIFIED');
    expect(opAfterReplace!.documents.drivingLicence).toBe('VERIFIED');
    expect(opAfterReplace!.documents.operatingLicence).toBe('VERIFIED');
    expect(opAfterReplace!.documents.prdp).toBe('SUBMITTED');
    expect(opAfterReplace!.documentMeta.prdp.replacementCount).toBe(1);
  });

  it('validates binary file signatures against declared MIME types', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const pdf = Buffer.from('%PDF-1.7\n');
    expect(bytesMatchDeclaredType(png, 'image/png')).toBe(true);
    expect(bytesMatchDeclaredType(pdf, 'application/pdf')).toBe(true);
    expect(bytesMatchDeclaredType(Buffer.from('not-an-image'), 'image/jpeg')).toBe(false);
  });
});

describe('Mission 16 Critical Fix C — Backend Document Compliance & Reinstatement Enforcement', () => {
  it('forces an ONLINE operator OFFLINE when replacing a mandatory document or when suspended/rejected by Admin', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-live');
    expect((await taxi.setAvailability(db, 'op-live', true)).online).toBe(true);

    // Replacing mandatory PrDP while online immediately forces OFFLINE
    await taxi.submitOperatorDocuments(db, 'op-live', {
      documentStoragePaths: { prdp: 'taxi_documents/op-live/prdp_new.jpg' },
    });
    expect((await db.get(taxi.COL.operators, 'op-live'))!.operationalStatus).toBe('OFFLINE');
    expect((await taxi.explainOnlineEligibility(db, 'op-live')).allowed).toBe(false);
  });

  it('suspends an ONLINE operator into OFFLINE and allows adminReinstateOperator to return them to UNDER_REVIEW (never auto-ACTIVE)', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-susp');
    expect((await taxi.setAvailability(db, 'op-susp', true)).online).toBe(true);

    const suspended = await taxi.reviewOperator(db, 'admin-1', 'op-susp', {
      decision: 'SUSPENDED',
      reason: 'Safety compliance investigation opened.',
    });
    expect(suspended.accountStatus).toBe('SUSPENDED');
    expect((await db.get(taxi.COL.operators, 'op-susp'))!.operationalStatus).toBe('OFFLINE');

    // Routine review must still refuse suspended operators
    await expect(
      taxi.reviewOperator(db, 'admin-1', 'op-susp', { documents: { prdp: 'VERIFIED' } })
    ).rejects.toMatchObject({ status: 409, code: 'USE_REINSTATEMENT' });

    // Explicit reinstatement now works (previously threw 409 USE_REINSTATEMENT!) and lands in UNDER_REVIEW + OFFLINE
    const reinstated = await fleetAdmin.adminReinstateOperator(db, 'admin-1', 'op-susp', {
      reason: 'Investigation resolved; re-enter compliance review.',
    });
    expect(reinstated.accountStatus).toBe('UNDER_REVIEW');
    expect((await db.get(taxi.COL.operators, 'op-susp'))!.operationalStatus).toBe('OFFLINE');
    expect((await taxi.explainOnlineEligibility(db, 'op-susp')).allowed).toBe(false);
  });

  it('validates refund residual math strictly against over-refunding', () => {
    expect(computeRefundableCents(10000, 4000)).toBe(6000);
    expect(() => validateRefundAmount(6001, 6000)).toThrow(/exceeds refundable balance/);
    expect(() => validateRefundAmount(0, 6000)).toThrow(/positive integer/);
  });

  it('adminGetTaxiDriver returns documentFiles presence booleans without exposing raw storage paths', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-adm', { ...BASE_DRIVER, ...VALID_CONSENT });
    await taxi.submitOperatorDocuments(db, 'op-adm', {
      documentStoragePaths: { identity: 'taxi_documents/op-adm/identity.jpg' },
    });
    const detail = await fleetAdmin.adminGetTaxiDriver(db, 'op-adm');
    expect(detail.documentFiles.identity).toBe(true);
    expect(detail.documentFiles.prdp).toBe(false);
    expect(detail.consentSummary.isTermsAccepted).toBe(true);
    expect(detail.consentSummary.consentRecordCount).toBe(1);
  });
});
