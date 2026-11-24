import request from 'supertest';
import app from '../src/app';
import {
  computeTrustOutcomes,
  identityFingerprint,
} from '../src/services/eliteShieldService';

describe('Elite Shield trust outcomes (pure)', () => {
  it('keeps identity, documents and vehicle as separate outcomes',
    () => {
      const outcomes = computeTrustOutcomes({
        uid: 'driver-1',
        role: 'DRIVER',
        identityVerificationStatus: 'APPROVED',
        documentReview: {
          identity: { status: 'APPROVED' },
          licence: { status: 'APPROVED' },
          prdp: { status: 'PENDING' },
        },
        licenceInfo: {
          licenceNumber: 'ABC',
          expiryDate: '2030-01-01',
          prdpNumber: 'P1',
          prdpExpiryDate: '2030-01-01',
          licenceReviewStatus: 'APPROVED',
          prdpReviewStatus: 'PENDING',
        },
        vehicleInfo: {
          registrationNumber: 'CA123',
          eliteScanStatus: 'AWAITING_MANUAL_REVIEW',
          vehicleApprovalStatus: 'PENDING',
        },
      });

      expect(outcomes.identityVerified.status).toBe('VERIFIED');
      expect(outcomes.documentsVerified.status).toBe('PENDING_REVIEW');
      expect(outcomes.vehicleCertified.status).toBe('INSPECTION_REQUIRED');
      expect(outcomes.overallGate.status).not.toBe('CLEAR');
      expect(outcomes.overallGate.notice).toMatch(/not a guarantee/i);
    }
  );

  it('does not treat Elite Scan approval alone as mechanical roadworthiness',
    () => {
      const outcomes = computeTrustOutcomes({
        uid: 'driver-2',
        role: 'DRIVER',
        identityVerificationStatus: 'APPROVED',
        documentReview: {
          identity: { status: 'APPROVED' },
          licence: { status: 'APPROVED' },
          prdp: { status: 'APPROVED' },
        },
        licenceInfo: {
          licenceNumber: 'ABC',
          expiryDate: '2030-01-01',
          prdpNumber: 'P1',
          prdpExpiryDate: '2030-01-01',
        },
        vehicleInfo: {
          registrationNumber: 'CA999',
          eliteScanStatus: 'APPROVED',
          vehicleApprovalStatus: 'APPROVED',
        },
      });

      expect(outcomes.vehicleCertified.status).toBe('CERTIFIED');
      expect(outcomes.vehicleCertified.detail).toMatch(/not a government roadworthy/i);
      expect(outcomes.overallGate.status).toBe('CLEAR');
    }
  );

  it('flags expired licence separately from identity',
    () => {
      const outcomes = computeTrustOutcomes({
        uid: 'driver-3',
        role: 'DRIVER',
        identityVerificationStatus: 'APPROVED',
        identityDocumentType: 'SA_ID',
        documentReview: {
          identity: { status: 'APPROVED' },
          licence: { status: 'APPROVED' },
          prdp: { status: 'APPROVED' },
        },
        licenceInfo: {
          licenceNumber: 'X',
          expiryDate: '2020-01-01',
          prdpNumber: 'P',
          prdpExpiryDate: '2030-01-01',
        },
        vehicleInfo: {
          registrationNumber: 'CA1',
          eliteScanStatus: 'APPROVED',
          vehicleApprovalStatus: 'APPROVED',
        },
      });

      expect(outcomes.identityVerified.status).toBe('VERIFIED');
      expect(outcomes.documentsVerified.status).toBe('EXPIRED');
      expect(outcomes.overallGate.status).not.toBe('CLEAR');
    }
  );

  it('hashes identity fingerprints without exposing the number',
    () => {
      const a = identityFingerprint('SA_ID', '8001015009087');
      const b = identityFingerprint('SA_ID', '800101 5009 087');
      const c = identityFingerprint('SA_ID', '8001015009088');
      expect(a).toBe(b);
      expect(a).not.toBe(c);
      expect(a).toHaveLength(64);
      expect(a).not.toMatch(/800101/);
    }
  );
});

describe('Elite Shield API RBAC', () => {
  it('rejects unauthenticated overview',
    async () => {
      const res = await request(app).get('/api/v1/admin/elite-shield/overview');
      expect(res.status).toBe(401);
    }
  );

  it('rejects non-admin mock token from overview',
    async () => {
      const res = await request(app)
        .get('/api/v1/admin/elite-shield/overview')
        .set('Authorization', 'Bearer mock-token-passenger-1');
      // 403 admin profile missing, or 500 if emulator not up — never 200.
      expect(res.status).not.toBe(200);
      expect([401, 403, 500]).toContain(res.status);
    }
  );

  it('requires auth for risk scan',
    async () => {
      const res = await request(app).post('/api/v1/admin/elite-shield/risk-scan').send({ limit: 1 });
      expect(res.status).toBe(401);
    }
  );
});
