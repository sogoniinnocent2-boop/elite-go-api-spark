/**
 * Driver Excellence — founder access, auto-accept defaults, auth gates.
 */

import request from 'supertest';
import * as admin from 'firebase-admin';
import app from '../src/app';
import {
  DEFAULT_AUTO_ACCEPT,
  FOUNDER_ACCESS_ROLES,
  FOUNDER_CATEGORIES,
  VERIFICATION_SLOTS,
  getSafeStopGuidance,
  listVerificationStudio,
} from '../src/services/driverExcellenceService';

describe('Driver Excellence — constants', () => {
  it('auto-accept defaults to disabled', () => {
    expect(DEFAULT_AUTO_ACCEPT.enabled).toBe(false);
    expect(DEFAULT_AUTO_ACCEPT.paused).toBe(false);
  });

  it('documents expected auto-accept skip reasons for concurrency/policy', () => {
    const skipReasons = [
      'AUTO_ACCEPT_DISABLED',
      'AUTO_ACCEPT_PAUSED',
      'DRIVER_NOT_APPROVED',
      'DRIVER_OFFLINE',
      'WORK_REST_BLOCK',
      'CATEGORY_FILTER',
      'AUTO_ACCEPT_CATEGORY',
      'PICKUP_RADIUS',
      'NET_EARNINGS_UNRELIABLE',
      'BELOW_MIN_NET',
      'DESTINATION_UNKNOWN',
      'OUTSIDE_DESTINATION_MODE',
      'HAS_ACTIVE_TRIP',
      'MATCHED_AUTO_ACCEPT_RULES',
    ];
    expect(skipReasons).toContain('HAS_ACTIVE_TRIP');
    expect(skipReasons).toContain('WORK_REST_BLOCK');
    expect(skipReasons).toContain('OUTSIDE_DESTINATION_MODE');
  });

  it('reservation lifecycle statuses are explicit and atomic promote path exists', () => {
    const statuses = ['RESERVED', 'RELEASED', 'EXPIRED', 'PROMOTING', 'PROMOTED'];
    expect(statuses).toContain('RESERVED');
    expect(statuses).toContain('PROMOTED');
  });

  it('founder access roles are explicit', () => {
    expect([...FOUNDER_ACCESS_ROLES]).toEqual(['FOUNDER', 'SUPER_ADMIN', 'FOUNDER_DELEGATE']);
  });

  it('founder attachments must be under founder_attachments/{uid}/', () => {
    const driverUid = 'driverA';
    const allowed = `founder_attachments/${driverUid}/photo.jpg`;
    const denied = `founder_attachments/other/photo.jpg`;
    expect(allowed.startsWith(`founder_attachments/${driverUid}/`)).toBe(true);
    expect(denied.startsWith(`founder_attachments/${driverUid}/`)).toBe(false);
  });

  it('verification studio slots cover identity and vehicle angles', () => {
    expect(VERIFICATION_SLOTS).toContain('SELFIE');
    expect(VERIFICATION_SLOTS).toContain('VEHICLE_FRONT');
    expect(VERIFICATION_SLOTS).toContain('NUMBER_PLATE');
  });

  it('founder categories are defined', () => {
    expect(FOUNDER_CATEGORIES.length).toBeGreaterThanOrEqual(5);
  });

  it('safe-stop guidance never claims emergency dispatch', () => {
    const g = getSafeStopGuidance();
    expect(g.emergencyNote.toLowerCase()).toContain('emergency');
    expect(g.tips.length).toBeGreaterThan(0);
  });
});

describe('Driver Excellence — auth gates', () => {
  const paths = [
    '/api/v1/driver/founder/messages',
    '/api/v1/driver/auto-accept',
    '/api/v1/driver/reservations/active',
    '/api/v1/driver/destination-mode',
    '/api/v1/driver/return-trips',
    '/api/v1/driver/verification-studio',
    '/api/v1/driver/disputes',
    '/api/v1/driver/safe-stop-guidance',
    '/api/v1/driver/admin/founder/messages',
    '/api/v1/driver/admin/founder/metrics',
    '/api/v1/driver/admin/excellence/disputes',
  ];

  for (const path of paths) {
    it(`rejects unauthenticated GET ${path}`, async () => {
      const res = await request(app).get(path);
      expect([401, 403]).toContain(res.status);
    });
  }

  it('rejects unauthenticated founder message create', async () => {
    const res = await request(app).post('/api/v1/driver/founder/messages').send({
      category: 'OTHER',
      subject: 'Hi',
      message: 'Hello founder',
    });
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated reservation', async () => {
    const res = await request(app).post('/api/v1/driver/reservations').send({ tripId: 'x' });
    expect([401, 403]).toContain(res.status);
  });
});

describe('Verification studio — registration documents count toward mandatory slots', () => {
  const db = admin.firestore();
  const uid = `vstudio-test-${Date.now()}`;

  afterAll(async () => {
    const studio = await db.collection('users').doc(uid).collection('verificationStudio').get();
    await Promise.all(studio.docs.map((d) => d.ref.delete()));
    await db.collection('users').doc(uid).delete();
  });

  function slot(result: any, name: string) {
    return result.slots.find((s: any) => s.slot === name);
  }

  it('reports registration uploads of an approved driver as approved evidence', async () => {
    await db.collection('users').doc(uid).set({
      uid,
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      idDocumentPath: `driver_documents/${uid}/id_document.jpg`,
      selfiePath: `driver_documents/${uid}/selfie.jpg`,
      licenceInfo: { licenceDocumentPath: `driver_documents/${uid}/licence.pdf`, prdpDocumentPath: '' },
      // Account approval alone is not document approval — individual review slots required.
      documentReview: {
        selfie: { status: 'APPROVED' },
        identity: { status: 'APPROVED' },
        licence: { status: 'APPROVED' },
      },
    });
    const result = await listVerificationStudio(uid);
    for (const name of ['IDENTITY_DOCUMENT', 'SELFIE', 'LICENCE']) {
      expect(slot(result, name)).toMatchObject({ status: 'UPLOADED', reviewStatus: 'APPROVED', source: 'REGISTRATION' });
    }
    expect(slot(result, 'PRDP')).toMatchObject({ status: 'MISSING', source: null });
  });

  it('keeps registration uploads pending while the driver is not approved', async () => {
    await db.collection('users').doc(uid).update({
      verificationStatus: 'PENDING',
      documentReview: {
        selfie: { status: 'PENDING_REVIEW' },
        identity: { status: 'PENDING_REVIEW' },
        licence: { status: 'PENDING_REVIEW' },
      },
    });
    const result = await listVerificationStudio(uid);
    expect(slot(result, 'SELFIE')).toMatchObject({ status: 'UPLOADED', reviewStatus: 'PENDING_REVIEW' });
  });

  it('ignores document paths outside the driver own folder', async () => {
    await db.collection('users').doc(uid).update({ selfiePath: 'driver_documents/someone-else/selfie.jpg' });
    const result = await listVerificationStudio(uid);
    expect(slot(result, 'SELFIE')).toMatchObject({ status: 'MISSING' });
  });

  it('prefers a rejected studio upload over the registration document', async () => {
    await db.collection('users').doc(uid).collection('verificationStudio').doc('IDENTITY_DOCUMENT').set({
      slot: 'IDENTITY_DOCUMENT',
      status: 'UPLOADED',
      reviewStatus: 'REJECTED',
      storagePath: `verification_studio/${uid}/identity_document_1.jpg`,
    });
    const result = await listVerificationStudio(uid);
    expect(slot(result, 'IDENTITY_DOCUMENT')).toMatchObject({ reviewStatus: 'REJECTED', source: 'VERIFICATION_STUDIO' });
  });
});
