/**
 * Admin document-review safeguards: authorised roles only, explicit decision, reason on rejection, no self-review,
 * nothing approved that was never uploaded or has already expired, no routine route out of suspension,
 * audit records, and an immediate go-offline when a mandatory document is rejected.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { adminReviewVehicleDocuments } from '../src/taxi/adminFleetDesk';
import { checkEliteDriverOnlineEligibility } from '../src/services/driverOnlineEligibility';
import { seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

jest.setTimeout(60_000);

describe('driver document review (Verification Studio) safeguards', () => {
  const run = `ars${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const finance = `${run}-fin`;
  const review = (adminUid: string, driverUid: string, slot: string, body: Record<string, unknown>) =>
    request(app).post(`/api/v1/driver/admin/vault/${driverUid}/${slot}/review`).set(auth(adminUid)).send(body);

  async function seedSlot(uid: string, slot: string, patch: Record<string, unknown> = {}) {
    await db.collection('users').doc(uid).collection('verificationStudio').doc(slot).set({
      slot,
      status: 'UPLOADED',
      reviewStatus: 'PENDING_REVIEW',
      storagePath: `private/${uid}/${slot}.jpg`,
      uploadedAt: Date.now(),
      autoApprove: false,
      ...patch,
    });
  }

  beforeAll(async () => {
    await db.collection('admin_users').doc(ops).set({ uid: ops, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(finance).set({ uid: finance, role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' });
  });

  it('only authorised roles can review; a driver and an unauthenticated caller cannot', async () => {
    const d = `${run}-d1`;
    await seedCompliantEliteDriver(d);
    await seedSlot(d, 'LICENCE');
    expect((await review(finance, d, 'LICENCE', { decision: 'APPROVED' })).status).toBe(403);
    expect((await review(d, d, 'LICENCE', { decision: 'APPROVED' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/driver/admin/vault/${d}/LICENCE/review`).send({ decision: 'APPROVED' })).status).toBe(401);
    expect((await db.collection('users').doc(d).collection('verificationStudio').doc('LICENCE').get()).data()!.reviewStatus).toBe('PENDING_REVIEW');
  });

  it('requires an explicit decision, and a reason to reject', async () => {
    const d = `${run}-d2`;
    await seedCompliantEliteDriver(d);
    await seedSlot(d, 'SELFIE');
    expect((await review(ops, d, 'SELFIE', {})).status).toBe(400);
    expect((await review(ops, d, 'SELFIE', { decision: 'MAYBE' })).status).toBe(400);
    const noReason = await review(ops, d, 'SELFIE', { decision: 'REJECTED' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error).toMatch(/reason/i);
    expect((await review(ops, d, 'SELFIE', { decision: 'REJECTED', notes: 'Photo is blurry' })).status).toBe(200);
  });

  it('cannot approve a slot that was never uploaded, or an already-expired document', async () => {
    const d = `${run}-d3`;
    await seedCompliantEliteDriver(d);
    await seedSlot(d, 'IDENTITY_DOCUMENT', { status: 'NOT_UPLOADED', storagePath: null });
    expect((await review(ops, d, 'IDENTITY_DOCUMENT', { decision: 'APPROVED' })).status).toBe(400);
    await seedSlot(d, 'LICENCE');
    const expired = await review(ops, d, 'LICENCE', { decision: 'APPROVED', expiryAt: Date.now() - 86_400_000 });
    expect(expired.status).toBe(400);
    expect(expired.body.error).toMatch(/expired/i);
  });

  it('a file the inspection found unreadable cannot be approved; a stored-upload inspection that cannot run never blocks', async () => {
    const d = `${run}-d3b`;
    await seedCompliantEliteDriver(d);
    await seedSlot(d, 'SELFIE', { inspection: { verdict: 'UNUSABLE', issues: [{ code: 'CORRUPT', severity: 'BLOCKING', message: 'x' }] } });
    const r = await review(ops, d, 'SELFIE', { decision: 'APPROVED' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/upload it again/i);
    // rejecting it is still allowed, with a reason
    expect((await review(ops, d, 'SELFIE', { decision: 'REJECTED', notes: 'File could not be opened' })).status).toBe(200);
    const { inspectStoredUpload } = await import('../src/documents/storedUploadInspection');
    await expect(inspectStoredUpload(d, 'SELFIE', `verification_studio/${d}/does-not-exist.jpg`)).resolves.toBeNull();
  });
  it('an admin cannot review their own documents', async () => {
    await seedCompliantEliteDriver(ops); // the admin also holds a driver profile
    await seedSlot(ops, 'SELFIE');
    const r = await review(ops, ops, 'SELFIE', { decision: 'APPROVED' });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/own documents/i);
  });

  it('approval records the reviewer and never approves the driver account by itself', async () => {
    const d = `${run}-d4`;
    await seedCompliantEliteDriver(d, { verificationStatus: 'PENDING' });
    await seedSlot(d, 'SELFIE');
    const r = await review(ops, d, 'SELFIE', { decision: 'APPROVED', notes: 'Clear photo', expiryAt: Date.now() + 90 * 86_400_000 });
    expect(r.status).toBe(200);
    expect(r.body.slot).toMatchObject({ reviewStatus: 'APPROVED', reviewedByUid: ops });
    expect((await db.collection('users').doc(d).get()).data()!.verificationStatus).toBe('PENDING');
  });

  it('rejecting a mandatory document takes an ONLINE driver offline immediately and the reason is recorded', async () => {
    const d = `${run}-d5`;
    await seedCompliantEliteDriver(d, { isOnline: true });
    await seedActiveDisc(d);
    for (const slot of ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE']) {
      await seedSlot(d, slot, { status: 'UPLOADED', reviewStatus: 'APPROVED', expiryAt: Date.now() + 90 * 86_400_000 });
    }
    expect((await checkEliteDriverOnlineEligibility(d)).eligible).toBe(true);
    const r = await review(ops, d, 'LICENCE', { decision: 'REJECTED', notes: 'Licence number does not match the profile' });
    expect(r.status).toBe(200);
    const u = (await db.collection('users').doc(d).get()).data()!;
    expect(u.isOnline).toBe(false);
    expect(Array.isArray(u.onlineBlockedReasons) && u.onlineBlockedReasons.length > 0).toBe(true);
    const after = await checkEliteDriverOnlineEligibility(d);
    expect(after.eligible).toBe(false);
    expect(after.status).toBe('REJECTED');
  });
});

describe('Taxi operator and vehicle review safeguards', () => {
  async function applicant() {
    const mem = createMemoryDb();
    await taxi.registerOperator(mem, 'op-1', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Lerato Dlamini',
      phone: '0720000000',
      email: 'lerato@example.com',
      saIdNumber: '8001015009087',
      servicesRequested: ['LOCAL'],
      declarationAccepted: true,
      isTermsAccepted: true,
      isPrivacyAcknowledged: true,
      termsVersion: '1.0',
      privacyVersion: '1.0',
      licenceExpiry: '2099-12-31',
      prdpExpiry: '2099-12-31',
      documentMarks: { identity: true, drivingLicence: true, prdp: true, operatingLicence: true },
    });
    return mem;
  }
  const ALL = { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' };

  it('rejection, more-information and suspension all need a reason', async () => {
    const mem = await applicant();
    for (const decision of ['REJECTED', 'MORE_INFORMATION_REQUIRED', 'SUSPENDED']) {
      await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { decision })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
      await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { decision, reason: 'no' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    }
    const ok = await taxi.reviewOperator(mem, 'admin-1', 'op-1', { decision: 'REJECTED', reason: 'Operating licence not supplied.' });
    expect(ok.accountStatus).toBe('REJECTED');
  });

  it('a reviewer cannot review their own application', async () => {
    const mem = await applicant();
    await expect(taxi.reviewOperator(mem, 'op-1', 'op-1', { documents: ALL })).rejects.toMatchObject({ code: 'SELF_REVIEW_FORBIDDEN' });
    expect((await mem.get(taxi.COL.operators, 'op-1'))!.accountStatus).toBe('UNDER_REVIEW');
  });

  it('only known documents and known states may be set; rejecting a document needs a reason', async () => {
    const mem = await applicant();
    await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: { madeUp: 'VERIFIED' } })).rejects.toMatchObject({ code: 'UNKNOWN_DOCUMENT' });
    await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: { identity: 'APPROVED_BY_FRIEND' } })).rejects.toMatchObject({ code: 'INVALID_DOCUMENT_STATE' });
    await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: { prdp: 'REJECTED' } })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
  });

  it('approval needs EVERY mandatory document verified, and is "approved pending payment", never "active"', async () => {
    const mem = await applicant();
    const partial = await taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED' } });
    expect(partial.accountStatus).toBe('UNDER_REVIEW');
    const full = await taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: ALL });
    expect(full.accountStatus).toBe('APPROVED_PENDING_PAYMENT');
    expect(full.accountStatus).not.toBe('ACTIVE');
  });

  it('a suspended operator cannot be brought back by a routine review', async () => {
    const mem = await applicant();
    await taxi.reviewOperator(mem, 'admin-1', 'op-1', { decision: 'SUSPENDED', reason: 'Safety investigation' });
    await expect(taxi.reviewOperator(mem, 'admin-1', 'op-1', { documents: ALL })).rejects.toMatchObject({ code: 'USE_REINSTATEMENT' });
  });

  it('vehicle documents: no self-review, no unknown names, reason to reject, and an audit record', async () => {
    const mem = createMemoryDb();
    await mem.set(taxi.COL.vehicles, 'veh-1', { vehicleId: 'veh-1', ownerUid: 'owner-1', documents: {} });
    await expect(adminReviewVehicleDocuments(mem, 'owner-1', 'veh-1', { documents: { roadworthy: 'VERIFIED' } })).rejects.toMatchObject({ code: 'SELF_REVIEW_FORBIDDEN' });
    await expect(adminReviewVehicleDocuments(mem, 'admin-1', 'veh-1', { documents: { invented: 'VERIFIED' } })).rejects.toMatchObject({ code: 'UNKNOWN_DOCUMENT' });
    await expect(adminReviewVehicleDocuments(mem, 'admin-1', 'veh-1', { documents: { roadworthy: 'REJECTED' } })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    const ok = await adminReviewVehicleDocuments(mem, 'admin-1', 'veh-1', { documents: { roadworthy: 'REJECTED' }, reason: 'Certificate is expired' });
    expect(ok.documents.roadworthy).toBe('REJECTED');
    const audits = (await mem.list(taxi.COL.audit)).map((r: any) => r.data ?? r).filter((a: any) => a.action === 'VEHICLE_DOCUMENTS_REVIEWED');
    expect(audits.length).toBe(1);
    expect((audits[0] as any).actorUid).toBe('admin-1');
    // verification alone never certifies the vehicle
    expect((await mem.get(taxi.COL.vehicles, 'veh-1'))!.freshCertified).not.toBe(true);
  });
});
