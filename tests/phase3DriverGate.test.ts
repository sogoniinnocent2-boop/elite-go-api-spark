import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { evaluateEliteDriverEligibility, DiscSnapshot } from '../src/services/driverOnlineEligibility';
import { categoryEligibility, parseEligibilityPatch } from '../src/services/dispatchEligibility';
import { getMatchedOffers } from '../src/services/driverPortalService';
import { drainPendingNotifications, notifyTripRequested, tripRequestBody } from '../src/services/notificationService';
import { parseVehicleChanges, requiresRecertification } from '../src/services/vehicleChangeService';
import { compliantEliteDriver, seedActiveDisc, seedCompliantEliteDriver } from './fixtures/eliteDriver';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-09T10:00:00Z');
const activeDisc: DiscSnapshot[] = [{ status: 'ACTIVE', expiresAt: NOW + 30 * DAY }];
const codes = (user: Record<string, any>, discs: DiscSnapshot[] = activeDisc) =>
  evaluateEliteDriverEligibility(user, discs, NOW).reasons.map((r) => r.code);

describe('Elite Driver online eligibility (pure)', () => {
  it('passes a fully compliant driver', () => {
    expect(evaluateEliteDriverEligibility(compliantEliteDriver(), activeDisc, NOW)).toMatchObject({ eligible: true, reasons: [] });
  });

  it('blocks an expired Operating Disc', () => {
    expect(codes(compliantEliteDriver(), [{ status: 'ACTIVE', expiresAt: NOW - 1 }])).toEqual(['DISC_EXPIRED']);
    expect(codes(compliantEliteDriver(), [{ status: 'EXPIRED', expiresAt: NOW - DAY }])).toEqual(['DISC_EXPIRED']);
  });

  it('blocks a missing, suspended or revoked disc', () => {
    expect(codes(compliantEliteDriver(), [])).toEqual(['DISC_MISSING']);
    expect(codes(compliantEliteDriver(), [{ status: 'SUSPENDED', expiresAt: NOW + DAY }])).toEqual(['DISC_SUSPENDED']);
    expect(codes(compliantEliteDriver(), [{ status: 'REVOKED', expiresAt: NOW + DAY }])).toEqual(['DISC_REVOKED']);
  });

  it('blocks Elite Scan pending, rejected, corrections, missing and overdue renewal', () => {
    const scan = (eliteScanStatus: string) =>
      codes(compliantEliteDriver({ vehicleInfo: { ...compliantEliteDriver().vehicleInfo, eliteScanStatus } }));
    expect(scan('AWAITING_MANUAL_REVIEW')).toEqual(['ELITE_SCAN_PENDING']);
    expect(scan('SUBMITTED')).toEqual(['ELITE_SCAN_PENDING']);
    expect(scan('REJECTED')).toEqual(['ELITE_SCAN_REJECTED']);
    expect(scan('CORRECTIONS_REQUESTED')).toEqual(['ELITE_SCAN_CORRECTIONS_REQUESTED']);
    expect(scan('INCOMPLETE_UPLOAD')).toEqual(['ELITE_SCAN_MISSING']);
    expect(codes(compliantEliteDriver({ eliteScanLedger: { renewalDueAtMs: NOW - 1 } }))).toEqual(['ELITE_SCAN_EXPIRED']);
  });

  it('blocks identity, licence and PrDP problems with precise codes', () => {
    expect(
      codes(
        compliantEliteDriver({
          documentReview: { selfie: { status: 'APPROVED' }, identity: { status: 'PENDING_REVIEW' }, licence: { status: 'APPROVED' }, prdp: { status: 'APPROVED' } },
          identityVerificationStatus: 'PENDING_REVIEW',
        })
      )
    ).toEqual(['DOCUMENTS_NOT_APPROVED']);
    expect(
      codes(
        compliantEliteDriver({
          documentReview: { selfie: { status: 'APPROVED' }, licence: { status: 'APPROVED' }, prdp: { status: 'APPROVED' } },
          identityVerificationStatus: undefined,
        })
      )
    ).toEqual(['IDENTITY_MISSING']);
    expect(
      codes(compliantEliteDriver({ identityDocumentType: 'PASSPORT', identityExpiryDate: '2026-11-08' }))
    ).toEqual(['IDENTITY_DOCUMENT_EXPIRED']);
    const lic = compliantEliteDriver().licenceInfo;
    expect(codes(compliantEliteDriver({ licenceInfo: { ...lic, expiryDate: '2026-01-01' } }))).toEqual(['LICENCE_EXPIRED']);
    expect(codes(compliantEliteDriver({ licenceInfo: { ...lic, prdpReviewStatus: 'REJECTED' }, documentReview: { ...compliantEliteDriver().documentReview, prdp: { status: 'REJECTED' } } }))).toEqual(['PRDP_REJECTED']);
    expect(codes(compliantEliteDriver({ licenceInfo: { ...lic, prdpNumber: '' } }))).toEqual(['PRDP_MISSING']);
  });

  it('prefers the admin documentReview over the profile field', () => {
    expect(
      codes(
        compliantEliteDriver({
          documentReview: {
            selfie: { status: 'APPROVED' },
            identity: { status: 'APPROVED' },
            licence: { status: 'REJECTED' },
            prdp: { status: 'APPROVED' },
          },
        })
      )
    ).toEqual(['LICENCE_REJECTED']);
  });

  it('blocks when selfie / identity / licence are uploaded but not approved', () => {
    const { evaluateMandatoryDocumentSlots } = require('../src/services/driverOnlineEligibility');
    expect(
      evaluateMandatoryDocumentSlots([
        { slot: 'SELFIE', status: 'UPLOADED', reviewStatus: 'PENDING_REVIEW' },
        { slot: 'IDENTITY_DOCUMENT', status: 'UPLOADED', reviewStatus: 'APPROVED' },
        { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'APPROVED' },
      ]).map((r: any) => r.code)
    ).toEqual(['DOCUMENTS_NOT_APPROVED']);
    expect(
      evaluateEliteDriverEligibility(
        compliantEliteDriver({ documentReview: { selfie: { status: 'PENDING_REVIEW' }, identity: { status: 'APPROVED' }, licence: { status: 'APPROVED' }, prdp: { status: 'APPROVED' } } }),
        activeDisc,
        NOW
      ).eligible
    ).toBe(false);
  });

  it('blocks missing mandatory studio slots even when account is approved', () => {
    const slots = [
      { slot: 'SELFIE', status: 'MISSING', reviewStatus: null },
      { slot: 'IDENTITY_DOCUMENT', status: 'UPLOADED', reviewStatus: 'APPROVED' },
      { slot: 'LICENCE', status: 'UPLOADED', reviewStatus: 'APPROVED' },
    ];
    const result = evaluateEliteDriverEligibility(compliantEliteDriver(), activeDisc, NOW, slots);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.code === 'DOCUMENTS_SELFIE_MISSING' || r.requirement === 'SELFIE')).toBe(true);
  });

  it('account approval alone never unlocks go-online without approved documents', () => {
    const result = evaluateEliteDriverEligibility(
      compliantEliteDriver({
        verificationStatus: 'APPROVED',
        selfiePath: 'driver_documents/x/selfie.jpg',
        documentReview: {},
        identityVerificationStatus: 'APPROVED',
      }),
      activeDisc,
      NOW
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.requirement === 'SELFIE' || r.code === 'DOCUMENTS_NOT_APPROVED')).toBe(true);
  });

  it('blocks unapproved or too-old vehicles and suspended accounts', () => {
    const v = compliantEliteDriver().vehicleInfo;
    expect(codes(compliantEliteDriver({ vehicleInfo: { ...v, vehicleApprovalStatus: 'PENDING_REVIEW' } }))).toEqual(['VEHICLE_PENDING']);
    expect(codes(compliantEliteDriver({ vehicleInfo: { ...v, year: '1995' } }))).toEqual(['VEHICLE_TOO_OLD']);
    expect(codes(compliantEliteDriver({ status: 'SUSPENDED' }))).toEqual(['ACCOUNT_SUSPENDED']);
  });

  it('M18 blocks RESTRICTED / DISABLED / UNDER_REVIEW account standing', () => {
    expect(codes(compliantEliteDriver({ accountStatus: 'RESTRICTED' }))).toEqual(['ACCOUNT_RESTRICTED']);
    expect(codes(compliantEliteDriver({ accountStatus: 'DISABLED' }))).toEqual(['ACCOUNT_DISABLED']);
    expect(codes(compliantEliteDriver({ accountStatus: 'UNDER_REVIEW' }))).toEqual(['ACCOUNT_UNDER_REVIEW']);
  });

  it('never applies to taxi drivers or fleet owners', () => {
    expect(codes({ role: 'TAXI_DRIVER' })).toEqual(['NOT_AN_ELITE_DRIVER']);
    expect(codes({ role: 'FLEET_OWNER' })).toEqual(['NOT_AN_ELITE_DRIVER']);
  });
});

describe('Female Only and XL category rules (pure)', () => {
  it('fails closed for Female Only unless the admin flag is true', () => {
    expect(categoryEligibility({}, 'female_only')).toMatchObject({ eligible: false, reason: 'FEMALE_ONLY_NOT_ELIGIBLE' });
    expect(categoryEligibility({ femaleOnlyEligible: 'true' }, 'female_only').eligible).toBe(false);
    expect(categoryEligibility({ femaleOnlyEligible: true }, 'female_only').eligible).toBe(true);
  });

  it('needs a verified seat capacity of at least 7 for XL and Van', () => {
    expect(categoryEligibility({}, 'xl')).toMatchObject({ eligible: false, reason: 'SEAT_CAPACITY_NOT_VERIFIED' });
    expect(categoryEligibility({ vehicleSeatCapacity: 4 }, 'xl')).toMatchObject({ eligible: false, reason: 'SEAT_CAPACITY_TOO_SMALL' });
    expect(categoryEligibility({ vehicleSeatCapacity: 7 }, 'van').eligible).toBe(true);
    expect(categoryEligibility({}, 'standard').eligible).toBe(true);
  });

  it('validates admin eligibility patches', () => {
    expect(() => parseEligibilityPatch({ femaleOnlyEligible: 'yes', reason: 'checked' })).toThrow();
    expect(() => parseEligibilityPatch({ vehicleSeatCapacity: 40, reason: 'checked' })).toThrow();
    expect(() => parseEligibilityPatch({ femaleOnlyEligible: true })).toThrow(/reason/);
    expect(parseEligibilityPatch({ vehicleSeatCapacity: 7, reason: 'Verified licence disc' }).patch).toEqual({ vehicleSeatCapacity: 7 });
  });
});

describe('Trip request notification text', () => {
  it('never includes an address', () => {
    expect(tripRequestBody('xl', 3.4)).toBe('New XL request about 3 km away');
    expect(tripRequestBody(undefined, Number.POSITIVE_INFINITY)).toBe('New trip request nearby');
    expect(tripRequestBody('female_only', 0.2)).toBe('New Female Only request about 1 km away');
  });
});

describe('Vehicle change parsing (pure)', () => {
  it('drops unchanged fields and flags recertification', () => {
    const current = { make: 'Toyota', model: 'Corolla', year: '2020', color: 'White', registrationNumber: 'ABC 123 GP' };
    expect(() => parseVehicleChanges({ make: 'Toyota' }, current)).toThrow(/No vehicle details differ/);
    const colourOnly = parseVehicleChanges({ color: 'Black' }, current);
    expect(requiresRecertification(colourOnly)).toBe(false);
    const reg = parseVehicleChanges({ registrationNumber: 'xyz 999 gp' }, current);
    expect(reg).toEqual({ registrationNumber: 'XYZ 999 GP' });
    expect(requiresRecertification(reg)).toBe(true);
    expect(() => parseVehicleChanges({ year: '2005' }, current)).toThrow(/2006/);
    expect(parseVehicleChanges({ year: '2006' }, current)).toEqual({ year: '2006' });
  });
});

describe('Phase 3 server gates over the API (emulator)', () => {
  const run = `p3g${Date.now().toString(36)}`;
  const passenger = `${run}-pax`;
  const admin = `${run}-admin`;
  const finance = `${run}-finance`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

  async function seedTrip(id: string, rideCategory: string) {
    await db.collection('trips').doc(id).set({
      passengerUid: passenger,
      status: 'REQUESTED',
      rideCategory,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1000,
      fareEstimate: 100,
    });
  }

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({ role: 'PASSENGER', fullName: 'Gate Passenger' });
    await db.collection('admin_users').doc(admin).set({ uid: admin, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(finance).set({ uid: finance, role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' });
  });

  it('reports eligibility and refuses to go online with an expired disc (forced offline)', async () => {
    const uid = `${run}-expired`;
    await seedCompliantEliteDriver(uid, { isOnline: true });
    await seedActiveDisc(uid, { status: 'EXPIRED', expiresAt: Date.now() - DAY });

    const check = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(check.status).toBe(200);
    expect(check.body.eligible).toBe(false);
    // One disc problem is reported by the legacy disc gate (DISC_*) and by the document-expiry layer
    // (OPERATING_DISC_*). Both are about the same disc; nothing unrelated may appear.
    const checkCodes = check.body.reasons.map((r: any) => r.code);
    expect(checkCodes).toContain('DISC_EXPIRED');
    expect(checkCodes.every((c: string) => ['DISC_EXPIRED', 'OPERATING_DISC_EXPIRED'].includes(c))).toBe(true);

    const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
    expect(hb.status).toBe(403);
    expect(hb.body.code).toBe('ONLINE_NOT_ELIGIBLE');
    expect(hb.body.reasons[0].code).toBe('DISC_EXPIRED');
    const after = (await db.collection('users').doc(uid).get()).data()!;
    expect(after.isOnline).toBe(false);
    expect(after.onlineBlockedReasons).toContain('DISC_EXPIRED');
    expect(after.onlineBlockedReasons.every((c: string) => ['DISC_EXPIRED', 'OPERATING_DISC_EXPIRED'].includes(c))).toBe(true);
  });

  it('refuses online when Elite Scan is pending or rejected', async () => {
    for (const [status, code] of [['AWAITING_MANUAL_REVIEW', 'ELITE_SCAN_PENDING'], ['REJECTED', 'ELITE_SCAN_REJECTED']]) {
      const uid = `${run}-scan-${status.toLowerCase()}`;
      await seedCompliantEliteDriver(uid, { vehicleInfo: { ...compliantEliteDriver().vehicleInfo, eliteScanStatus: status } });
      const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
      expect(hb.status).toBe(403);
      expect(hb.body.reasons.map((r: any) => r.code)).toEqual([code]);
    }
  });

  it('lets a compliant driver go online', async () => {
    const uid = `${run}-ok`;
    await seedCompliantEliteDriver(uid);
    // Identity Shield issues a liveness challenge (and withholds dispatch) on the first online heartbeat
    // when a driver has no recent verification. A compliant, recently verified driver must stay online.
    await db.collection('identity_challenges').doc(`${uid}-verified`).set({
      challengeId: `${uid}-verified`,
      driverUid: uid,
      status: 'VERIFIED',
      trigger: 'INTERVAL',
      createdAt: Date.now() - 120_000,
      updatedAt: Date.now() - 60_000,
      completedAt: Date.now() - 60_000,
    });
    const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
    expect(hb.status).toBe(200);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(true);
  });

  it('blocks accept for a driver whose isOnline flag was set without passing the gate', async () => {
    const uid = `${run}-bypass`;
    await seedCompliantEliteDriver(uid, { isOnline: true });
    await db.collection('operatingDiscs').doc(`disc-${uid}`).delete();
    const tripId = `${run}-trip-bypass`;
    await seedTrip(tripId, 'standard');
    const res = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(uid)).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ONLINE_NOT_ELIGIBLE');
    const missingCodes = res.body.reasons.map((r: any) => r.code);
    expect(missingCodes).toContain('DISC_MISSING');
    expect(missingCodes.every((c: string) => ['DISC_MISSING', 'OPERATING_DISC_MISSING'].includes(c))).toBe(true);
    expect((await db.collection('users').doc(uid).get()).data()!.isOnline).toBe(false);
    expect((await db.collection('trips').doc(tripId).get()).data()!.status).toBe('REQUESTED');
  });

  it('blocks online when mandatory documents are only uploaded, not approved', async () => {
    const uid = `${run}-docs-pending`;
    await seedCompliantEliteDriver(uid);
    for (const slot of ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE']) {
      await db.collection('users').doc(uid).collection('verificationStudio').doc(slot).set({
        slot,
        status: 'UPLOADED',
        reviewStatus: 'PENDING_REVIEW',
        uploadedAt: Date.now(),
      });
    }
    const check = await request(app).get('/api/v1/driver/online-eligibility').set(auth(uid));
    expect(check.status).toBe(200);
    expect(check.body.eligible).toBe(false);
    expect(check.body.reasons.every((r: any) => r.code === 'DOCUMENTS_NOT_APPROVED')).toBe(true);
    const hb = await request(app).post('/api/v1/driver/heartbeat').set(auth(uid)).send({ isOnline: true });
    expect(hb.status).toBe(403);
    expect(hb.body.code).toBe('ONLINE_NOT_ELIGIBLE');
  });

  it('rechecks Female Only at accept', async () => {
    const uid = `${run}-fo-no`;
    await seedCompliantEliteDriver(uid, { isOnline: true });
    const tripId = `${run}-trip-fo`;
    await seedTrip(tripId, 'female_only');
    const denied = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(uid)).send({});
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('CATEGORY_NOT_ELIGIBLE');
    expect(denied.body.reasons[0].code).toBe('FEMALE_ONLY_NOT_ELIGIBLE');

    const okUid = `${run}-fo-yes`;
    await seedCompliantEliteDriver(okUid, { isOnline: true, femaleOnlyEligible: true });
    const ok = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(okUid)).send({});
    expect(ok.status).toBe(200);
    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  it('rechecks XL seat capacity at accept', async () => {
    const uid = `${run}-xl-small`;
    await seedCompliantEliteDriver(uid, { isOnline: true, vehicleSeatCapacity: 4 });
    const tripId = `${run}-trip-xl`;
    await seedTrip(tripId, 'xl');
    const denied = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(uid)).send({});
    expect(denied.status).toBe(403);
    expect(denied.body.reasons[0].code).toBe('SEAT_CAPACITY_TOO_SMALL');
    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });

  it('only operations admins can set dispatch eligibility, with a reason, audited', async () => {
    const uid = `${run}-elig`;
    await seedCompliantEliteDriver(uid);
    const path = `/api/v1/driver/admin/drivers/${uid}/dispatch-eligibility`;
    expect((await request(app).patch(path).set(auth(uid)).send({ femaleOnlyEligible: true, reason: 'self-grant' })).status).toBe(403);
    expect((await request(app).patch(path).set(auth(finance)).send({ femaleOnlyEligible: true, reason: 'finance' })).status).toBe(403);
    expect((await request(app).patch(path).set(auth(admin)).send({ femaleOnlyEligible: true })).status).toBe(400);
    const ok = await request(app).patch(path).set(auth(admin)).send({ vehicleSeatCapacity: 7, reason: 'Verified licence disc' });
    expect(ok.status).toBe(200);
    expect((await db.collection('users').doc(uid).get()).data()!.vehicleSeatCapacity).toBe(7);
    const audit = await db.collection('admin_audit_logs').where('driverUid', '==', uid).where('action', '==', 'DRIVER_DISPATCH_ELIGIBILITY_UPDATED').get();
    expect(audit.size).toBe(1);
  });

  it('per-document review needs a reviewer role, a rejection reason and a real identity record', async () => {
    const uid = `${run}-docs`;
    await seedCompliantEliteDriver(uid, {
      identityVerificationStatus: 'PENDING_REVIEW',
      licenceInfo: { ...compliantEliteDriver().licenceInfo, licenceReviewStatus: 'PENDING_REVIEW' },
    });
    const path = `/api/v1/driver/admin/document-reviews/${uid}`;
    expect((await request(app).post(path).set(auth(finance)).send({ documentType: 'LICENCE', decision: 'APPROVED' })).status).toBe(403);
    const noReason = await request(app).post(path).set(auth(admin)).send({ documentType: 'LICENCE', decision: 'REJECTED' });
    expect(noReason.status).toBe(400);
    const noDecision = await request(app).post(path).set(auth(admin)).send({ documentType: 'LICENCE' });
    expect(noDecision.status).toBe(400);
    const identity = await request(app).post(path).set(auth(admin)).send({ documentType: 'IDENTITY', decision: 'APPROVED' });
    expect(identity.status).toBe(409);
    expect((await db.collection('users').doc(uid).get()).data()!.identityVerificationStatus).toBe('PENDING_REVIEW');

    const reject = await request(app).post(path).set(auth(admin)).send({ documentType: 'LICENCE', decision: 'REJECTED', notes: 'Photo is blurred' });
    expect(reject.status).toBe(200);
    const approve = await request(app).post(path).set(auth(admin)).send({ documentType: 'LICENCE', decision: 'APPROVED' });
    expect(approve.status).toBe(200);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.licenceInfo.licenceReviewStatus).toBe('APPROVED');
    expect(user.licenceInfo.licenceNumber).toBe('LIC-TEST-001');
    expect(user.documentReview.history.map((h: any) => [h.documentType, h.decision, h.reason])).toEqual([
      ['LICENCE', 'REJECTED', 'Photo is blurred'],
      ['LICENCE', 'APPROVED', null],
    ]);
  });

  it('routes vehicle changes through admin review and recertification', async () => {
    const uid = `${run}-veh`;
    await seedCompliantEliteDriver(uid, { isOnline: true });
    const submit = await request(app).post('/api/v1/driver/vehicle-change-requests').set(auth(uid)).send({ registrationNumber: 'new 777 gp' });
    expect(submit.status).toBe(201);
    expect(submit.body.requiresRecertification).toBe(true);
    const dup = await request(app).post('/api/v1/driver/vehicle-change-requests').set(auth(uid)).send({ color: 'Red' });
    expect(dup.status).toBe(409);
    expect((await db.collection('users').doc(uid).get()).data()!.vehicleInfo.registrationNumber).toBe('TEST 001 GP');

    const decidePath = `/api/v1/driver/admin/vehicle-change-requests/${submit.body.id}/decide`;
    expect((await request(app).post(decidePath).set(auth(uid)).send({ decision: 'APPROVED' })).status).toBe(403);
    const decide = await request(app).post(decidePath).set(auth(admin)).send({ decision: 'APPROVED' });
    expect(decide.status).toBe(200);
    const user = (await db.collection('users').doc(uid).get()).data()!;
    expect(user.vehicleInfo.registrationNumber).toBe('NEW 777 GP');
    expect(user.vehicleInfo.make).toBe('Toyota');
    expect(user.vehicleInfo.vehicleApprovalStatus).toBe('PENDING_REVIEW');
    expect(user.vehicleInfo.eliteScanStatus).toBe('INCOMPLETE_UPLOAD');
    expect(user.isOnline).toBe(false);
    expect((await request(app).post(decidePath).set(auth(admin)).send({ decision: 'APPROVED' })).status).toBe(409);
  });

  it('keeps Female Only out of the feed and the notification fan-out until the flag is true', async () => {
    const lat = -70.5123;
    const lng = 40.2567;
    const loc = () => ({ latitude: lat, longitude: lng, updatedAt: Date.now() });
    const deniedUid = `${run}-fo-feed-no`;
    const allowedUid = `${run}-fo-feed-yes`;
    await seedCompliantEliteDriver(deniedUid, { isOnline: true, lastKnownLocation: loc() });

    async function broadcastCount(tripId: string, address: string) {
      await notifyTripRequested(tripId, passenger, address, {
        rideCategory: 'female_only',
        pickupLatitude: lat,
        pickupLongitude: lng,
      });
      await drainPendingNotifications();
      const logId = crypto.createHash('sha256').update(`TRIP_REQUESTED-${tripId}-broadcast`).digest('hex').slice(0, 20);
      const snap = await db.collection('notificationLogs').doc(logId).get();
      expect(snap.exists).toBe(true);
      expect(String(snap.data()!.body)).not.toContain(address);
      return snap.data()!.tokenCount as number;
    }

    const hiddenTrip = `${run}-trip-fo-hidden`;
    await db.collection('trips').doc(hiddenTrip).set({
      passengerUid: passenger,
      status: 'REQUESTED',
      rideCategory: 'female_only',
      tripCategory: 'LOCAL',
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1000,
      fareEstimate: 80,
      distanceKm: 3,
      pickupLocation: { latitude: lat, longitude: lng, address: 'Remote pickup hidden' },
      destination: { latitude: lat + 0.02, longitude: lng, address: 'Remote dropoff' },
    });
    const withoutFlag = await broadcastCount(hiddenTrip, 'Remote pickup hidden');

    await seedCompliantEliteDriver(allowedUid, { isOnline: true, lastKnownLocation: loc(), femaleOnlyEligible: true });
    const shownTrip = `${run}-trip-fo-shown`;
    await db.collection('trips').doc(shownTrip).set({
      passengerUid: passenger,
      status: 'REQUESTED',
      rideCategory: 'female_only',
      tripCategory: 'LOCAL',
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1000,
      fareEstimate: 80,
      distanceKm: 3,
      pickupLocation: { latitude: lat, longitude: lng, address: 'Remote pickup shown' },
      destination: { latitude: lat + 0.02, longitude: lng, address: 'Remote dropoff' },
    });
    await db.collection('users').doc(deniedUid).set({ lastKnownLocation: loc() }, { merge: true });
    await db.collection('users').doc(allowedUid).set({ lastKnownLocation: loc() }, { merge: true });

    const withFlag = await broadcastCount(shownTrip, 'Remote pickup shown');
    expect(withFlag).toBe(withoutFlag + 1);

    const hidden = await getMatchedOffers(deniedUid);
    const shown = await getMatchedOffers(allowedUid);
    expect(hidden.offers.map((o) => o.tripId)).not.toContain(shownTrip);
    expect(hidden.offers.map((o) => o.tripId)).not.toContain(hiddenTrip);
    const offer = shown.offers.find((o) => o.tripId === shownTrip);
    expect(offer).toBeTruthy();
    expect(offer).not.toHaveProperty('gender');
    expect(offer).not.toHaveProperty('femaleOnlyEligible');

    await db.collection('trips').doc(hiddenTrip).update({ status: 'CANCELLED' });
    await db.collection('trips').doc(shownTrip).update({ status: 'CANCELLED' });
  });
});
