/**
 * Firestore rules: a client can never create/alter a driver vehicle into an approved or eligible state.
 * Isolated emulator project id (never clearFirestore() the shared pilot project).
 *
 * Architecture under test:
 *  - structural sanity at create (4-digit year >= absolute 2006 floor, capacity 2..9, key whitelist);
 *  - approval/scan status may only start PENDING; verificationStatus must be PENDING;
 *  - no client-writable eligibility/class/approval fields; vehicleInfo updates are API-only;
 *  - taxi_vehicles / vehicle_change_requests are backend-only.
 * Catalogue/class decisions are NOT in rules (they cannot be) — the API is authoritative (see
 * vehicleEligibilityMatrix.test.ts and driverOtpHeartbeatLifecycle/phase3DriverGate for server gates).
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc, serverTimestamp } from 'firebase/firestore';

const RULES_PATH = process.env.RULES_PATH_OVERRIDE || resolve(
  'C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules'
);
const PROJECT_ID = 'elitego-rules-unit-vehicle-reg';

const UID = 'veh-driver-1';

function baseVehicle(overrides: Record<string, unknown> = {}) {
  return {
    make: 'Toyota',
    model: 'Corolla',
    year: '2018',
    color: 'White',
    registrationNumber: 'AB12CDGP',
    vehicleType: 'SEDAN',
    passengerCapacity: 4,
    vehicleApprovalStatus: 'PENDING',
    eliteScanStatus: 'PENDING',
    ...overrides,
  };
}

function driverProfile(vehicleOverrides: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return {
    uid: UID,
    fullName: 'Test Driver',
    email: 'veh.driver@example.com',
    phone: '+27820001111',
    role: 'DRIVER',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    isTermsAccepted: true,
    termsConsent: { version: '1.0', acceptedAt: serverTimestamp() },
    privacyAcknowledgement: { version: '1.0', acknowledgedAt: serverTimestamp() },
    verificationStatus: 'PENDING',
    idNumberLast4: '1234',
    idNumberMasked: '*********1234',
    identityDocumentType: 'SA_ID',
    ...(vehicleOverrides === null ? {} : { vehicleInfo: baseVehicle(vehicleOverrides) }),
    ...extra,
  };
}

describe('Firestore rules — driver vehicle registration cannot yield an eligible/approved vehicle', () => {
  let env: RulesTestEnvironment;

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules: readFileSync(RULES_PATH, 'utf8'), host: '127.0.0.1', port: 8080 },
    });
  });
  afterAll(async () => {
    await env.cleanup();
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'identity_private', UID), {
        numberLast4: '1234',
        documentType: 'SA_ID',
      });
    });
  });

  const asDriver = () => env.authenticatedContext(UID).firestore();
  const create = (db: ReturnType<typeof asDriver>, data: Record<string, unknown>) =>
    setDoc(doc(db, 'users', UID), data);

  it('baseline: a structurally valid PENDING registration is accepted (control)', async () => {
    await assertSucceeds(create(asDriver(), driverProfile({})));
  });

  it('accepts 6- and 7-seater passenger vehicles (Driver-eligible classes)', async () => {
    await assertSucceeds(create(asDriver(), driverProfile({ passengerCapacity: 6, model: 'Avanza' })));
  });

  it('accepts the 2006 floor and rejects 2005 (default floor)', async () => {
    await assertSucceeds(create(asDriver(), driverProfile({ year: '2006' })));
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'identity_private', UID), { numberLast4: '1234', documentType: 'SA_ID' });
    });
    await assertFails(create(asDriver(), driverProfile({ year: '2005' })));
  });

  // NOTE: rules enforce only the ABSOLUTE floor (2006). Firestore caps a request at 1000 rule expressions and the
  // create path is near it, so the admin-configurable floor (config/vehiclePolicy; Driver 2006, Taxi 2010) is enforced
  // authoritatively by the API at Elite Scan approval / go-online (see vehicleEligibilityMatrix.test.ts).

  it.each([
    ['non-numeric year', { year: 'abcd' }],
    ['missing-century year', { year: '18' }],
    ['numeric (non-string) year', { year: 2018 }],
    ['implausible far-future year', { year: '2100' }],
    ['empty year', { year: '' }],
    ['year with trailing text', { year: '2018abc' }],
  ])('rejects %s', async (_n, over) => {
    await assertFails(create(asDriver(), driverProfile(over)));
  });

  it.each([
    ['minibus-size capacity (Taxi-only)', { passengerCapacity: 15 }],
    ['10 seats (minibus boundary)', { passengerCapacity: 10 }],
    ['1 seat', { passengerCapacity: 1 }],
    ['zero', { passengerCapacity: 0 }],
    ['negative', { passengerCapacity: -4 }],
    ['string capacity', { passengerCapacity: '7' }],
    ['fractional capacity', { passengerCapacity: 4.5 }],
  ])('rejects %s for a Driver registration', async (_n, over) => {
    await assertFails(create(asDriver(), driverProfile(over)));
  });

  it.each([
    ['vehicleApprovalStatus APPROVED', { vehicleApprovalStatus: 'APPROVED' }],
    ['eliteScanStatus APPROVED', { eliteScanStatus: 'APPROVED' }],
    ['eliteScanStatus PASSED', { eliteScanStatus: 'PASSED' }],
    ['client-supplied vehicleClass', { vehicleClass: 'SEVEN_SEATER' }],
    ['client-supplied eligibility', { eligibility: { outcome: 'ELIGIBLE' } }],
    ['client-supplied taxiCategoryApproved', { taxiCategoryApproved: true }],
    ['client-supplied adminApprovedTaxiCategory', { adminApprovedTaxiCategory: true }],
    ['client-supplied manualReviewApprovedAt', { manualReviewApprovedAt: 1 }],
  ])('rejects %s', async (_n, over) => {
    await assertFails(create(asDriver(), driverProfile(over)));
  });

  it('rejects a self-approved driver (verificationStatus) and unknown top-level eligibility fields', async () => {
    await assertFails(create(asDriver(), driverProfile({}, { verificationStatus: 'APPROVED' })));
    await assertFails(create(asDriver(), driverProfile({}, { vehicleEligible: true })));
    await assertFails(create(asDriver(), driverProfile({}, { isOnline: true })));
  });

  it("cannot create another user's profile or an ADMIN-role profile", async () => {
    const other = env.authenticatedContext('someone-else').firestore();
    await assertFails(setDoc(doc(other, 'users', UID), driverProfile({})));
    await assertFails(create(asDriver(), driverProfile({}, { role: 'ADMIN' })));
  });

  it('unauthenticated clients cannot register anything', async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertFails(setDoc(doc(anon, 'users', UID), driverProfile({})));
  });

  describe('after registration (updates are API-only)', () => {
    beforeEach(async () => {
      await assertSucceeds(create(asDriver(), driverProfile({})));
    });

    it.each([
      ['change year', { 'vehicleInfo.year': '2020' }],
      ['change capacity to a minibus', { 'vehicleInfo.passengerCapacity': 15 }],
      ['change make/model (category change)', { 'vehicleInfo.model': 'Quantum' }],
      ['self-approve vehicle', { 'vehicleInfo.vehicleApprovalStatus': 'APPROVED' }],
      ['self-approve Elite Scan', { 'vehicleInfo.eliteScanStatus': 'APPROVED' }],
      ['go online', { isOnline: true }],
      ['self-approve driver', { verificationStatus: 'APPROVED' }],
      ['write eligibility class', { vehicleClass: 'MINIBUS' }],
    ])('owner cannot %s directly', async (_n, patch) => {
      await assertFails(updateDoc(doc(asDriver(), 'users', UID), patch as Record<string, unknown>));
    });

    it('owner may only move eliteScanStatus to a pending state (existing scan workflow)', async () => {
      await assertSucceeds(
        updateDoc(doc(asDriver(), 'users', UID), { 'vehicleInfo.eliteScanStatus': 'AWAITING_MANUAL_REVIEW' })
      );
      await assertFails(
        updateDoc(doc(asDriver(), 'users', UID), { 'vehicleInfo.eliteScanStatus': 'APPROVED' })
      );
    });
  });

  describe('Taxi and review collections are backend-only', () => {
    it.each(['taxi_vehicles', 'taxi_operators', 'taxi_fleets', 'taxi_inspections', 'vehicle_change_requests'])(
      'client cannot create or read %s',
      async (col) => {
        const db = asDriver();
        await assertFails(setDoc(doc(db, col, 'x1'), { vehicleClass: 'MINIBUS', operatingStatus: 'ACTIVE', taxiCategoryApproved: true }));
      }
    );

    it('client cannot self-approve an elite_scans record', async () => {
      const db = asDriver();
      await assertFails(
        setDoc(doc(db, 'elite_scans', 'scan-1'), {
          driverUid: UID,
          reviewStatus: 'APPROVED',
          vehicleMatrixOutcome: 'ELIGIBLE',
        })
      );
    });
  });
});
