import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  DEFAULT_REMINDER_INTERVALS_DAYS,
  planDocumentAlert,
  type DocumentSnapshot,
} from '../src/services/documentExpiryPolicy';
import {
  loadDriverDocumentStatus,
  markRenewalSubmitted,
  runDocumentExpiryTick,
} from '../src/services/documentExpiryService';
import { adminReviewDriverDocument } from '../src/services/driverPortalIntegrity';
import { drainPendingNotifications } from '../src/services/notificationService';
import { DevConsoleEmailProvider } from '../src/services/emailService';
import { completeTripTrusted } from '../src/services/tripLifecycle';

function uid(tag: string) {
  return `doc-life-${tag}-${crypto.randomBytes(4).toString('hex')}`;
}

function addDaysYmd(baseYmd: string, deltaDays: number): string {
  const ms = Date.parse(`${baseYmd}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

describe('Document Expiry Policy, Restriction, Renewal Review & Active-Trip Lifecycle', () => {
  const createdUsers: string[] = [];
  const createdTrips: string[] = [];
  const TODAY = '2026-12-06';
  const NOW_MS = Date.parse('2026-12-06T10:00:00.000Z'); // 12:00 SAST

  afterAll(async () => {
    await drainPendingNotifications();
    await Promise.all([
      ...createdUsers.map((id) => db.collection('users').doc(id).delete().catch(() => {})),
      ...createdTrips.map((id) => db.collection('trips').doc(id).delete().catch(() => {})),
    ]);
  });

  it.each([
    [30, 'EARLY'],
    [14, 'IMPORTANT'],
    [7, 'URGENT'],
    [3, 'CRITICAL'],
    [1, 'FINAL'],
    [0, 'EXPIRY'],
  ] as const)('plans %d-day reminder as %s', (days, level) => {
    const snap: DocumentSnapshot = {
      kind: 'DRIVING_LICENCE',
      expiryDate: addDaysYmd(TODAY, days),
      mandatoryForService: true,
      verified: true,
      renewalInProgress: false,
    };
    expect(planDocumentAlert(snap, TODAY, DEFAULT_REMINDER_INTERVALS_DAYS)).toEqual({
      action: 'REMIND',
      level,
      intervalDays: days,
      daysUntil: days,
    });
  });

  it('never treats an expired mandatory document as valid when renewal is pending (Section 10.3)', async () => {
    const snap: DocumentSnapshot = {
      kind: 'DRIVING_LICENCE',
      expiryDate: '2026-12-01',
      mandatoryForService: true,
      verified: true,
      renewalInProgress: true,
    };
    // Must STILL return RESTRICT even while renewalInProgress is true!
    expect(planDocumentAlert(snap, TODAY)).toEqual({ action: 'RESTRICT', daysSinceExpiry: 5 });

    // Optional expired document never restricts
    expect(
      planDocumentAlert({ ...snap, kind: 'VEHICLE_INSURANCE', mandatoryForService: false }, TODAY)
    ).toEqual({ action: 'NONE', reason: 'EXPIRED_NOT_MANDATORY' });
  });

  it('protects active trip during restriction, takes offline on trip completion, and handles renewal rejection & approval', async () => {
    const drv = uid('active');
    const pax = uid('pax');
    const admin = uid('admin');
    const tripId = uid('trip');
    createdUsers.push(drv, pax, admin);
    createdTrips.push(tripId);

    const yesterday = addDaysYmd(TODAY, -1);
    const futureYear = '2028-06-01';

    await db.collection('users').doc(pax).set({ role: 'PASSENGER', accountStatus: 'ACTIVE', fullName: 'Doc Pax' });
    await db.collection('users').doc(drv).set({
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      isOnline: true,
      email: `${drv}@test.elitego.co.za`,
      identityVerificationStatus: 'APPROVED',
      vehicleInfo: {
        make: 'Toyota',
        model: 'Corolla',
        year: '2022',
        registrationNumber: 'ELITE 99 GP',
        vehicleApprovalStatus: 'APPROVED',
        eliteScanStatus: 'APPROVED',
        licenceDiscExpiryDate: futureYear,
        licenceDiscReviewStatus: 'APPROVED',
      },
      licenceInfo: {
        licenceNumber: 'L-DOC-1',
        expiryDate: yesterday,
        licenceReviewStatus: 'APPROVED',
        prdpNumber: 'P-DOC-1',
        prdpExpiryDate: futureYear,
        prdpReviewStatus: 'APPROVED',
      },
      documentReview: {
        identity: { status: 'APPROVED' },
        licence: { status: 'APPROVED' },
        prdp: { status: 'APPROVED' },
        vehicle: { status: 'APPROVED' },
      },
    });
    await db.collection('operatingDiscs').add({
      driverUid: drv,
      status: 'ACTIVE',
      expiresAt: NOW_MS + 180 * 86_400_000,
    });
    await db.collection('trips').doc(tripId).set({
      passengerUid: pax,
      driverUid: drv,
      status: 'IN_PROGRESS',
      bookingType: 'RIDE_NOW',
      rideProduct: 'STANDARD',
      fareEstimate: 100,
      fareEstimateCents: 10000,
      paymentMethod: 'CASH',
      pickupLocation: { address: 'A', latitude: -26.1, longitude: 28.0 },
      destination: { address: 'B', latitude: -26.15, longitude: 28.05 },
      createdAt: NOW_MS - 300_000,
      startedAt: NOW_MS - 120_000,
    });

    // 1. Run expiry tick while driver is mid-trip -> must NOT drop isOnline abruptly!
    const emailProvider = new DevConsoleEmailProvider();
    await runDocumentExpiryTick(NOW_MS, emailProvider, { driverUids: [drv] });

    let drvData = (await db.collection('users').doc(drv).get()).data()!;
    expect(drvData.isOnline).toBe(true);
    expect(drvData.assignmentBlocked).toBe(true);
    expect(drvData.documentRestriction?.pendingAfterTrip).toBe(true);

    // 2. Submit renewal while expired -> driver MUST stay restricted and status shows EXPIRED
    const sub = await markRenewalSubmitted(drv, 'DRIVING_LICENCE', NOW_MS + 1000);
    expect(sub.submissionId).toBeTruthy();
    const docStatus = await loadDriverDocumentStatus(drv, NOW_MS + 1000);
    expect(docStatus.restricted).toBe(true);

    // 3. Re-running tick must NOT send duplicate reminders or delete restriction while expired
    const tick2 = await runDocumentExpiryTick(NOW_MS + 2000, emailProvider, { driverUids: [drv] });
    expect(tick2.alreadySent).toBeGreaterThanOrEqual(1);
    drvData = (await db.collection('users').doc(drv).get()).data()!;
    expect(drvData.documentRestriction).toBeTruthy();

    // 4. Complete the active trip -> post-trip hook takes the restricted driver offline safely!
    await completeTripTrusted(tripId, drv);
    drvData = (await db.collection('users').doc(drv).get()).data()!;
    expect(drvData.isOnline).toBe(false);
    expect(drvData.documentRestriction?.pendingAfterTrip).toBe(false);

    // 5. Staff rejects renewal -> renewalStatus becomes REJECTED, audit recorded, still restricted
    await adminReviewDriverDocument({
      adminUid: admin,
      driverUid: drv,
      documentType: 'LICENCE',
      decision: 'REJECTED',
      notes: 'Renewal document photo was blurry',
    });
    drvData = (await db.collection('users').doc(drv).get()).data()!;
    expect(drvData.documentReview?.licence?.renewalStatus).toBe('REJECTED');
    expect(drvData.documentRestriction).toBeTruthy();

    // 6. Staff approves renewed licence with valid future expiryDate -> restriction cleared!
    await adminReviewDriverDocument({
      adminUid: admin,
      driverUid: drv,
      documentType: 'LICENCE',
      decision: 'APPROVED',
      notes: 'Verified new licence card',
      expiryDate: futureYear,
    });
    drvData = (await db.collection('users').doc(drv).get()).data()!;
    expect(drvData.documentReview?.licence?.renewalStatus).toBe('APPROVED');
    expect(drvData.licenceInfo?.expiryDate).toBe(futureYear);
    expect(drvData.documentRestriction).toBeUndefined();
    expect(drvData.assignmentBlocked).toBe(false);
  });
});
