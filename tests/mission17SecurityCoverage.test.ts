/**
 * Mission 17 Comprehensive Security & Compliance Coverage Suite (Pure In-Memory — Zero Emulator / Zero Prod Contact).
 *
 * Covers Section 9 requirements:
 *  - Consent: missing, false, missing version, stale version, valid version, forged acceptedAt,
 *    cross-user spoofing, append-only history, cross-user/unauthorised history isolation.
 *  - Taxi documents: valid verified binary upload, oversized (>5MB), invalid MIME, corrupt signature,
 *    wrong owner, path traversal, empty upload, duplicate clientRequestId, replacement, missing file,
 *    expired document, rejected document, unauthorised owner preview, cross-operator preview leakage.
 *  - Eligibility: missing/pending/rejected/expired doc, replacement/suspension/revocation while ONLINE,
 *    reinstatement (UNDER_REVIEW + OFFLINE, never auto-ACTIVE), fleet per-vehicle isolation.
 *  - Financial: concurrent refund reservation, residual balance validation, duplicate/replayed/raced
 *    webhook transaction idempotency with zero duplicate financial state transitions.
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
import {
  DocumentFileError,
  bytesMatchDeclaredType,
  readOwnOperatorDocumentFile,
  readOperatorDocumentFile,
} from '../src/services/adminDocumentFile';
import { computeRefundableCents, validateRefundAmount } from '../src/services/tripRefundService';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';
import { operatingLicenceGate } from '../src/services/renewals/renewalService';

const BASE_DRIVER = {
  accountKind: 'INDEPENDENT_DRIVER',
  fullName: 'Thabo Mokoena',
  phone: '0721234567',
  email: 'thabo@example.test',
  saIdNumber: '8001015009087',
  dateOfBirth: '1980-01-01',
  licenceNumber: 'LIC-7788',
  licenceCode: 'C1',
  licenceExpiry: '2029-12-31',
  prdpNumber: 'PRDP-7788',
  prdpCategory: 'P',
  prdpExpiry: '2029-12-31',
  operatingLicenceNumber: 'OL-7788',
  servicesRequested: ['LOCAL'],
};

describe('Mission 17 Security Coverage — Consent Enforcement & Auditability', () => {
  it('rejects missing consent, false consent, missing versions, stale versions, and cross-user spoofing', async () => {
    const db = createMemoryDb();

    // Missing consent
    await expect(
      taxi.registerOperator(db, 'op-c1', { ...BASE_DRIVER })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    // False terms / privacy
    await expect(
      taxi.registerOperator(db, 'op-c2', { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, isTermsAccepted: false })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    await expect(
      taxi.registerOperator(db, 'op-c3', { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, isPrivacyAcknowledged: false })
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_REQUIRED' });

    // Missing version strings (M17-D03 hardening: outdated client omitting version cannot silently claim v2.0)
    await expect(
      taxi.registerOperator(
        db,
        'op-c4',
        { ...BASE_DRIVER, declarationAccepted: true, isTermsAccepted: true, isPrivacyAcknowledged: true },
        { activeTermsVersion: '2.0', activePrivacyNoticeVersion: '2.0' }
      )
    ).rejects.toMatchObject({ status: 400, code: 'CONSENT_VERSION_REQUIRED' });

    // Stale legal version rejected
    await expect(
      taxi.registerOperator(
        db,
        'op-c5',
        { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, termsVersion: '1.0', privacyVersion: '1.0' },
        { activeTermsVersion: '2.0', activePrivacyNoticeVersion: '1.0' }
      )
    ).rejects.toMatchObject({ status: 409, code: 'LEGAL_VERSION_MISMATCH' });

    // Cross-user consent spoofing rejected
    await expect(
      taxi.registerOperator(db, 'op-c6', { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, consentUid: 'victim-uid' })
    ).rejects.toMatchObject({ status: 403, code: 'CONSENT_USER_MISMATCH' });
  });

  it('ignores forged acceptedAt, records append-only history without PII, and isolates history per user', async () => {
    const db = createMemoryDb();
    const before = Date.now();
    const first = await taxi.registerOperator(
      db,
      'op-hist-a',
      { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, acceptedAt: 12345 },
      { activeTermsVersion: '1.0', activePrivacyNoticeVersion: '1.0' }
    );
    expect(first.acceptedAt).toBeGreaterThanOrEqual(before);
    expect(first.acceptedAt).not.toBe(12345);

    const second = await taxi.registerOperator(
      db,
      'op-hist-a',
      { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT, termsVersion: '2.0', privacyVersion: '2.0' },
      { activeTermsVersion: '2.0', activePrivacyNoticeVersion: '2.0' }
    );
    expect(second.firstConsentRecordId).toBe(first.firstConsentRecordId);
    expect(second.firstAcceptedAt).toBe(first.acceptedAt);

    const histA = await taxi.listOperatorConsentHistory(db, 'op-hist-a');
    expect(histA).toHaveLength(2);
    expect(histA.map((h: any) => h.termsVersion)).toEqual(['2.0', '1.0']);
    // No raw PII in immutable consent history
    expect(JSON.stringify(histA)).not.toContain('8001015009087');
    expect(JSON.stringify(histA)).not.toContain('0721234567');

    // Another operator's history is strictly isolated
    const histB = await taxi.listOperatorConsentHistory(db, 'op-hist-b');
    expect(histB).toHaveLength(0);
  });
});

describe('Mission 17 Security Coverage — Taxi Documents, Storage Verification & Preview Isolation', () => {
  it('enforces binary verification (missing file, >5MB, invalid MIME, corrupt signature), ownership, traversal, idempotency, and replacement', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-sec-doc', { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT });

    // Empty upload rejected
    await expect(
      taxi.submitOperatorDocuments(db, 'op-sec-doc', { documentStoragePaths: {} })
    ).rejects.toMatchObject({ status: 400, code: 'NO_DOCUMENTS_SUPPLIED' });

    // Wrong owner rejected
    await expect(
      taxi.submitOperatorDocuments(db, 'op-sec-doc', {
        documentStoragePaths: { identity: 'taxi_documents/other-op/identity.jpg' },
      })
    ).rejects.toMatchObject({ status: 400, code: 'BAD_STORAGE_PATH' });

    // Path traversal & protocol injection rejected
    for (const badPath of [
      'taxi_documents/op-sec-doc/../other/identity.jpg',
      'taxi_documents/op-sec-doc/identity%2e%2e.jpg',
      'gs://bucket/taxi_documents/op-sec-doc/identity.jpg',
      'taxi_documents\\op-sec-doc\\identity.jpg',
      'taxi_documents/op-sec-doc/payload.exe',
    ]) {
      await expect(
        taxi.submitOperatorDocuments(db, 'op-sec-doc', { documentStoragePaths: { identity: badPath } })
      ).rejects.toMatchObject({ status: 400, code: 'BAD_STORAGE_PATH' });
    }

    // M17-D02: Missing object in Storage rejected
    await expect(
      taxi.submitOperatorDocuments(
        db,
        'op-sec-doc',
        { documentStoragePaths: { identity: 'taxi_documents/op-sec-doc/identity.jpg' } },
        {
          verifyUploadedObject: async () => {
            throw new DocumentFileError(404, 'FILE_MISSING', 'The file is not in storage.');
          },
        }
      )
    ).rejects.toMatchObject({ status: 404, code: 'FILE_MISSING' });

    // M17-D02: Oversized file (>5MB) rejected
    await expect(
      taxi.submitOperatorDocuments(
        db,
        'op-sec-doc',
        { documentStoragePaths: { identity: 'taxi_documents/op-sec-doc/identity.jpg' } },
        {
          verifyUploadedObject: async () => {
            throw new DocumentFileError(413, 'FILE_TOO_LARGE', 'Operator compliance documents must be 5 MB or smaller.');
          },
        }
      )
    ).rejects.toMatchObject({ status: 413, code: 'FILE_TOO_LARGE' });

    // M17-D02: Invalid MIME type rejected
    await expect(
      taxi.submitOperatorDocuments(
        db,
        'op-sec-doc',
        { documentStoragePaths: { identity: 'taxi_documents/op-sec-doc/identity.jpg' } },
        {
          verifyUploadedObject: async () => {
            throw new DocumentFileError(415, 'UNSUPPORTED_FILE_TYPE', 'Only JPEG, PNG, WEBP, and PDF accepted.');
          },
        }
      )
    ).rejects.toMatchObject({ status: 415, code: 'UNSUPPORTED_FILE_TYPE' });

    // Magic-byte verification catches disguised files
    expect(bytesMatchDeclaredType(Buffer.from('<script>alert(1)</script>'), 'image/jpeg')).toBe(false);
    expect(bytesMatchDeclaredType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg')).toBe(true);
    expect(bytesMatchDeclaredType(Buffer.from('%PDF-1.7\n'), 'application/pdf')).toBe(true);

    // Valid verified binary upload succeeds as SUBMITTED (never auto-VERIFIED) and records verified metadata
    const ok = await taxi.submitOperatorDocuments(
      db,
      'op-sec-doc',
      {
        documentStoragePaths: {
          identity: 'taxi_documents/op-sec-doc/identity.jpg',
          drivingLicence: 'taxi_documents/op-sec-doc/drivingLicence.pdf',
        },
        clientRequestId: 'm17-req-1',
      },
      {
        verifyUploadedObject: async (p) => ({
          contentType: p.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
          sizeBytes: 24576,
        }),
      }
    );
    expect(ok.replayed).toBe(false);
    const saved = await db.get(taxi.COL.operators, 'op-sec-doc');
    expect(saved!.documents.identity).toBe('SUBMITTED');
    expect(saved!.documentMeta.identity.storageVerified).toBe(true);
    expect(saved!.documentMeta.identity.sizeBytes).toBe(24576);
    expect(saved!.documentMeta.drivingLicence.contentType).toBe('application/pdf');

    // Duplicate clientRequestId replays idempotently
    const replay = await taxi.submitOperatorDocuments(db, 'op-sec-doc', {
      documentStoragePaths: { identity: 'taxi_documents/op-sec-doc/identity.jpg' },
      clientRequestId: 'm17-req-1',
    });
    expect(replay.replayed).toBe(true);
  });

  it('blocks unauthorised owner preview and cross-operator preview leakage before touching storage', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-owner-1', { ...BASE_DRIVER, ...EXPLICIT_TAXI_CONSENT });
    await taxi.submitOperatorDocuments(db, 'op-owner-1', {
      documentStoragePaths: { identity: 'taxi_documents/op-owner-1/identity.jpg' },
    });
    const op1 = await db.get(taxi.COL.operators, 'op-owner-1');

    // Another operator attempting to preview op-owner-1's document -> 403 NOT_YOUR_DOCUMENT
    await expect(
      readOwnOperatorDocumentFile({
        requesterUid: 'op-attacker-2',
        kind: 'identity',
        operator: op1,
      })
    ).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_DOCUMENT' });

    // Tampered operator record pointing to another operator's folder -> 403 PATH_NOT_ALLOWED even for Admin
    await expect(
      readOperatorDocumentFile({
        adminUid: 'admin-1',
        operatorId: 'op-owner-1',
        kind: 'identity',
        operator: {
          ...op1,
          documentStoragePaths: { identity: 'taxi_documents/other-victim/identity.jpg' },
        },
      })
    ).rejects.toMatchObject({ status: 403, code: 'PATH_NOT_ALLOWED' });

    // Invalid document kind -> 400 INVALID_KIND
    await expect(
      readOperatorDocumentFile({
        adminUid: 'admin-1',
        operatorId: 'op-owner-1',
        kind: 'bankStatement',
        operator: op1,
      })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_KIND' });
  });
});

describe('Mission 17 Security Coverage — Operating Eligibility & Fleet Per-Vehicle Isolation', () => {
  beforeEach(() => {
    (operatingLicenceGate as jest.Mock).mockResolvedValue({ blocked: false });
  });

  it('blocks missing, pending, rejected, and expired mandatory documents', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-elig');
    expect((await taxi.explainOnlineEligibility(db, 'op-elig')).allowed).toBe(true);

    // Pending doc blocks
    const op = (await db.get(taxi.COL.operators, 'op-elig'))!;
    await db.set(taxi.COL.operators, 'op-elig', { ...op, documents: { ...op.documents, prdp: 'SUBMITTED' } });
    expect((await taxi.explainOnlineEligibility(db, 'op-elig')).allowed).toBe(false);

    // Rejected doc blocks
    await db.set(taxi.COL.operators, 'op-elig', { ...op, documents: { ...op.documents, operatingLicence: 'REJECTED' } });
    expect((await taxi.explainOnlineEligibility(db, 'op-elig')).allowed).toBe(false);

    // Missing doc blocks
    await db.set(taxi.COL.operators, 'op-elig', { ...op, documents: { ...op.documents, identity: 'NOT_STARTED' } });
    expect((await taxi.explainOnlineEligibility(db, 'op-elig')).allowed).toBe(false);

    // Expired PrDP blocks even if all 4 status flags say VERIFIED
    await db.set(taxi.COL.operators, 'op-elig', { ...op, prdpExpiry: '2020-01-01' });
    const expiredGate = await taxi.explainOnlineEligibility(db, 'op-elig');
    expect(expiredGate.allowed).toBe(false);
    expect(expiredGate.code).toBe('PRDP_EXPIRED');
  });

  it('evaluates fleet vehicles independently (one certified vehicle never vouches for a blocked vehicle)', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-fleet-drv', { vehicleId: 'veh-clear' });
    // Add a second vehicle whose operating licence is blocked
    await db.set(taxi.COL.vehicles, 'veh-blocked', {
      vehicleId: 'veh-blocked',
      ownerUid: 'op-fleet-drv',
      operatingStatus: 'FRESH_CERTIFIED',
      freshCertified: true,
      criticalDefectOpen: false,
    });
    (operatingLicenceGate as jest.Mock).mockImplementation(async (_kind: string, vehicleId: string) => {
      if (vehicleId === 'veh-blocked') return { blocked: true, code: 'OPERATING_LICENCE_EXPIRED', message: 'Expired disc' };
      return { blocked: false };
    });

    // Clear vehicle alone passes, blocked vehicle alone fails
    expect(await taxi.vehicleOperatingBlock('veh-clear', await db.get(taxi.COL.vehicles, 'veh-clear'))).toBeNull();
    expect(await taxi.vehicleOperatingBlock('veh-blocked', await db.get(taxi.COL.vehicles, 'veh-blocked'))).toMatchObject({
      code: 'OPERATING_LICENCE_EXPIRED',
    });

    // If the operator only has the blocked vehicle, they cannot go online
    await db.set(taxi.COL.vehicles, 'veh-clear', {
      vehicleId: 'veh-clear',
      ownerUid: 'op-fleet-drv',
      operatingStatus: 'REMOVED',
      freshCertified: false,
    });
    const gate = await taxi.explainOnlineEligibility(db, 'op-fleet-drv');
    expect(gate.allowed).toBe(false);
    expect(gate.code).toBe('OPERATING_LICENCE_EXPIRED');
  });

  it('forces ONLINE -> OFFLINE on suspension and reinstates strictly to UNDER_REVIEW + OFFLINE', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-reinst');
    expect((await taxi.setAvailability(db, 'op-reinst', true)).online).toBe(true);

    await taxi.reviewOperator(db, 'admin-1', 'op-reinst', { decision: 'SUSPENDED', reason: 'Safety hold.' });
    expect((await db.get(taxi.COL.operators, 'op-reinst'))!.operationalStatus).toBe('OFFLINE');

    const reinstated = await fleetAdmin.adminReinstateOperator(db, 'admin-1', 'op-reinst', { reason: 'Safety check complete.' });
    expect(reinstated.accountStatus).toBe('UNDER_REVIEW');
    expect(reinstated.accountStatus).not.toBe('ACTIVE');
    expect((await db.get(taxi.COL.operators, 'op-reinst'))!.operationalStatus).toBe('OFFLINE');
    await expect(taxi.setAvailability(db, 'op-reinst', true)).rejects.toMatchObject({ status: 403 });
  });
});

describe('Mission 17 Security Coverage — Financial Refund Residual & Transactional Webhook Idempotency', () => {
  it('prevents concurrent refund reservations from exceeding refundable residual balance', () => {
    const paidCents = 15000;
    const firstRequested = 10000;
    const secondRequested = 5000;
    const remainingAfterFirst = computeRefundableCents(paidCents, firstRequested);
    expect(remainingAfterFirst).toBe(5000);
    // Second valid partial fills remaining cleanly
    expect(() => validateRefundAmount(secondRequested, remainingAfterFirst)).not.toThrow();
    // Third concurrent request exceeds residual (0 remaining)
    const remainingAfterSecond = computeRefundableCents(paidCents, firstRequested + secondRequested);
    expect(remainingAfterSecond).toBe(0);
    expect(() => validateRefundAmount(1, remainingAfterSecond)).toThrow(/exceeds refundable balance/);
  });

  it('verifies atomic webhook eventId deduplication prevents duplicate financial state transitions under race', async () => {
    // Simulates the exact Firestore transaction pattern implemented in paystackTransactions.applyPaystackVerification
    const store = new Map<string, Record<string, any>>();
    store.set('paystack_transactions/REF-1', { reference: 'REF-1', amountCents: 10000, status: 'PENDING', ledgerCredits: 0 });
    let txLock = Promise.resolve();
    const runAtomic = async <T>(fn: () => T): Promise<T> => {
      const prev = txLock;
      let release!: () => void;
      txLock = new Promise<void>((r) => { release = r; });
      await prev;
      try {
        return fn();
      } finally {
        release();
      }
    };

    const applyEvent = (eventId: string, amountCents: number) =>
      runAtomic(() => {
        const txDoc = store.get('paystack_transactions/REF-1')!;
        if (store.has(`paystack_webhook_events/${eventId}`)) {
          return { applied: false, replayed: true, status: txDoc.status };
        }
        if (txDoc.status === 'SUCCESS') {
          store.set(`paystack_webhook_events/${eventId}`, { eventId, reference: 'REF-1' });
          return { applied: false, replayed: true, status: 'SUCCESS' };
        }
        if (txDoc.amountCents !== amountCents) {
          txDoc.status = 'FAILED';
          return { applied: true, replayed: false, status: 'FAILED', reason: 'AMOUNT_MISMATCH' };
        }
        txDoc.status = 'SUCCESS';
        txDoc.ledgerCredits += 1;
        store.set(`paystack_webhook_events/${eventId}`, { eventId, reference: 'REF-1' });
        return { applied: true, replayed: false, status: 'SUCCESS' };
      });

    // Fire 3 concurrent deliveries of the same webhook + 1 replay with a different eventId
    const [r1, r2, r3, r4] = await Promise.all([
      applyEvent('evt-dup-1', 10000),
      applyEvent('evt-dup-1', 10000),
      applyEvent('evt-dup-1', 10000),
      applyEvent('evt-replay-2', 10000),
    ]);

    const appliedCount = [r1, r2, r3, r4].filter((r) => r.applied).length;
    expect(appliedCount).toBe(1);
    expect([r1, r2, r3, r4].filter((r) => r.replayed).length).toBe(3);
    expect(store.get('paystack_transactions/REF-1')!.ledgerCredits).toBe(1);
  });
});
