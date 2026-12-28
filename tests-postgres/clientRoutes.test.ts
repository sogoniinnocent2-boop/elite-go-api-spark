import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { identityAdmin } from '../src/auth/authService';
import { account, passenger, saId } from './helpers';

function ok(res: request.Response, ...codes: number[]) {
  const allowed = codes.length ? codes : [200];
  if (!allowed.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 1500)}`);
  return res.body;
}

async function admin(role = 'SUPER_ADMIN') {
  const a = await account('ops');
  await db.collection('admin_users').doc(a.uid).set({ uid: a.uid, email: a.email, role, status: 'ACTIVE', isActive: true, assignedAt: Date.now() });
  await identityAdmin.setCustomUserClaims(a.uid, { admin: true, role });
  return a;
}

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('document-bytes')]);
async function upload(auth: Record<string, string>, path: string) {
  ok(await request(app).put(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(auth).set('Content-Type', 'image/jpeg').send(jpeg), 201);
  return path;
}

describe('Client-facing endpoints on PostgreSQL', () => {
  it('stores and previews taxi documents and resolves eligibility reviews', async () => {
    const ops = await admin();
    const t = await account('taxidoc');
    const body = { accountKind: 'INDEPENDENT_DRIVER', fullName: 'Doc Driver', phone: '0831234567', email: t.email, servicesRequested: ['LOCAL'], saIdNumber: saId(3000 + t.seed), isTermsAccepted: true, isPrivacyAcknowledged: true };
    ok(await request(app).post('/api/v1/taxi/operators').set(t.auth).send(body), 201);

    const missing = await request(app).post('/api/v1/taxi/operators/documents').set(t.auth).send({ documentStoragePaths: { identity: `taxi_documents/${t.uid}/none.jpg` } });
    expect(missing.status).toBe(404);
    const path = await upload(t.auth, `taxi_documents/${t.uid}/identity.jpg`);
    const saved = ok(await request(app).post('/api/v1/taxi/operators/documents').set(t.auth).send({ documentStoragePaths: { identity: path }, clientRequestId: 'r1' }), 201);
    expect(saved.documents.identity).toBe('SUBMITTED');
    expect((await request(app).get('/api/v1/taxi/operators/me/documents/identity/file').set(t.auth)).status).toBe(200);
    expect((await request(app).get(`/api/v1/taxi/admin/operators/${t.uid}/documents/identity/file`).set(t.auth)).status).toBe(403);
    expect((await request(app).get(`/api/v1/taxi/admin/operators/${t.uid}/documents/identity/file`).set(ops.auth)).status).toBe(200);

    ok(await request(app).post('/api/v1/taxi/operators').set(t.auth).send(body), 201);
    const list = ok(await request(app).get('/api/v1/taxi/admin/operators').set(ops.auth));
    const row = list.operators.find((o: any) => o.operatorId === t.uid);
    expect(row.documentFiles.identity).toBe(true);
    expect(row.documentStoragePaths).toBeUndefined();
    expect(row.consentSummary.isTermsAccepted).toBe(true);

    const v = ok(await request(app).post('/api/v1/taxi/vehicles').set(t.auth).send({ registration: 'RV100GP', makeModel: 'Toyota Quantum', year: '2018', capacity: 4 }), 201);
    expect(v.manualReviewRequired).toBe(true);
    const vp = await upload(t.auth, `fleet_vehicles/${t.uid}/${v.vehicleId}/disc.jpg`);
    ok(await request(app).post(`/api/v1/taxi/vehicles/${v.vehicleId}/documents`).set(t.auth).send({ documentStoragePaths: { licenceDisc: vp }, clientRequestId: 'v1' }), 200, 201);
    expect(ok(await request(app).get(`/api/v1/taxi/admin/vehicles/${v.vehicleId}`).set(ops.auth)).documentFiles.licenceDisc).toBe(true);
    expect((await request(app).get(`/api/v1/taxi/admin/vehicles/${v.vehicleId}/documents/licenceDisc/file`).set(ops.auth)).status).toBe(200);
    expect((await request(app).post('/api/v1/taxi/admin/inspections').set(ops.auth).send({ vehicleId: v.vehicleId, outcome: 'PASS' })).status).toBe(409);
    const review = `/api/v1/taxi/admin/vehicles/${v.vehicleId}/eligibility-review`;
    expect((await request(app).post(review).set(ops.auth).send({ decision: 'APPROVE', reason: 'Checked the licence disc' })).status).toBe(422);
    const approved = ok(await request(app).post(review).set(ops.auth).send({ decision: 'APPROVE', reason: 'Checked the licence disc', corrections: { capacity: 14 } }));
    expect(approved.operatingStatus).toBe('INSPECTION_REQUIRED');
    const audit = ok(await request(app).get(`/api/v1/taxi/admin/audit?vehicleId=${v.vehicleId}`).set(ops.auth));
    expect(audit.audit.some((a: any) => a.action === 'VEHICLE_ELIGIBILITY_APPROVED')).toBe(true);

    ok(await request(app).get('/api/v1/renewals/centre').set(t.auth));
    ok(await request(app).get('/api/v1/admin/renewals/operating-licence/queue').set(ops.auth));

    ok(await request(app).post(`/api/v1/taxi/admin/operators/${t.uid}/review`).set(ops.auth).send({ decision: 'SUSPENDED', reason: 'Suspended for test' }));
    expect((await request(app).post('/api/v1/taxi/operators').set(t.auth).send(body)).status).toBe(403);
  });

  it('supports follow-ups, referral administration, benefits and OTP logout', async () => {
    const ops = await admin();
    const p = await passenger('support');
    const created = ok(await request(app).post('/api/v1/passenger/support/cases').set(p.auth).send({ subject: 'Lost bag', category: 'GENERAL', message: 'I left my bag in the car.' }), 200, 201);
    const caseId = created.caseId || created.id || created.case?.caseId;
    const follow = ok(await request(app).post(`/api/v1/passenger/support/cases/${caseId}/follow-up`).set(p.auth).send({ message: 'Any update?', idempotencyKey: 'f1' }));
    expect(follow.followUps).toHaveLength(1);
    expect(ok(await request(app).post(`/api/v1/passenger/support/cases/${caseId}/follow-up`).set(p.auth).send({ message: 'Any update?', idempotencyKey: 'f1' })).followUps).toHaveLength(1);
    const other = await passenger('other');
    expect((await request(app).post(`/api/v1/passenger/support/cases/${caseId}/follow-up`).set(other.auth).send({ message: 'Not mine' })).status).toBe(404);
    expect(ok(await request(app).get('/api/v1/passenger/support/cases').set(p.auth)).cases[0].auditHistory).toBeUndefined();

    const code = ok(await request(app).post('/api/v1/growth/admin/referral-codes').set(ops.auth).send({ code: 'LAUNCH26', label: 'Launch', allowedTypes: ['PASSENGER'], reason: 'Launch campaign' }), 201);
    expect(code.attributionOnly).toBe(true);
    ok(await request(app).post('/api/v1/growth/referrals/claim').set(p.auth).send({ referralCode: 'LAUNCH26', role: 'PASSENGER' }), 201);
    const detail = ok(await request(app).get('/api/v1/growth/admin/referral-codes/LAUNCH26').set(ops.auth));
    expect(detail.code.usageCount).toBe(1);
    ok(await request(app).post('/api/v1/growth/admin/referral-codes/LAUNCH26/change').set(ops.auth).send({ action: 'DISABLE', reason: 'Campaign ended' }));
    expect((await request(app).post('/api/v1/growth/referrals/claim').set(other.auth).send({ referralCode: 'LAUNCH26', role: 'PASSENGER' })).status).toBe(410);
    expect(ok(await request(app).get('/api/v1/growth/admin/referral-codes?state=DISABLED').set(ops.auth)).rows).toHaveLength(1);
    expect((await request(app).get('/api/v1/growth/admin/referral-codes/export.csv').set(ops.auth)).text).toContain('LAUNCH26');

    await db.collection('driverBenefitsProviders').doc('b1').set({ id: 'b1', name: 'Tyres' });
    expect(ok(await request(app).patch('/api/v1/driver/admin/benefits/providers/b1').set(ops.auth).send({ verified: true })).verified).toBe(true);

    await db.collection('auth_otp_sessions').doc(p.uid).set({ verified: true });
    expect(ok(await request(app).post('/api/v1/auth/otp/logout').set(p.auth).send({})).ended).toBe(true);
    expect((await db.collection('auth_otp_sessions').doc(p.uid).get()).data()?.verified).toBe(false);

    ok(await request(app).get('/api/v1/admin/pickup-catalogue').set(ops.auth));
    ok(await request(app).get('/api/v1/admin/pickup-verification').set(ops.auth));
    ok(await request(app).get('/api/v1/admin/elite-shield/fraud-alerts').set(ops.auth));
    ok(await request(app).get('/api/v1/maps/places/verified-pickup-points?lat=-25.6&lng=27.2').set(p.auth));
  });

  it('reviews driver vehicle eligibility', async () => {
    const ops = await admin();
    const d = await account('drv');
    await db.collection('users').doc(d.uid).set({ uid: d.uid, role: 'DRIVER', fullName: 'Driver', vehicleInfo: { make: 'Toyota', model: 'Corolla', year: '2001', passengerCapacity: 4 } });
    const queue = ok(await request(app).get('/api/v1/admin/vehicle-eligibility/queue').set(ops.auth));
    expect(queue.items.some((i: any) => i.driverUid === d.uid)).toBe(true);
    const url = `/api/v1/admin/vehicle-eligibility/driver/${d.uid}/decide`;
    expect((await request(app).post(url).set(ops.auth).send({ decision: 'APPROVE', reason: 'Checked documents' })).status).toBe(422);
    ok(await request(app).post(url).set(ops.auth).send({ decision: 'APPROVE', reason: 'Checked documents', corrections: { year: '2015' } }));
    expect((await db.collection('users').doc(d.uid).get()).data()?.vehicleInfo.year).toBe('2015');
    expect(ok(await request(app).get(`/api/v1/admin/vehicle-eligibility/driver/${d.uid}/history`).set(ops.auth)).count).toBe(2);
  });
});
