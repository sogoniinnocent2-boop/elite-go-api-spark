/**
 * M14 — Independent Firestore security tests for trips/{tripId} and trip_shares.
 * Rules source: EliteGo/firestore.rules (production).
 * Runs against Firestore emulator at 127.0.0.1:8080; seeds data via Admin SDK (bypasses rules).
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';

const RULES_PATH = resolve(
  'C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules'
);
/**
 * M15: never clear the pilot project. Isolated rules project only.
 * (Previously used szengo-3c533 + clearFirestore and wiped replacement pilot users.)
 */
const PROJECT_ID = 'elitego-rules-unit-m14';

const PASSENGER_A = 'm14-passenger-a';
const PASSENGER_B = 'm14-passenger-b';
const DRIVER_ASSIGNED = 'm14-driver-assigned';
const DRIVER_OTHER = 'm14-driver-other';

const TRIP_REQUESTED = 'm14-trip-requested';
const TRIP_ASSIGNED = 'm14-trip-assigned';
const TRIP_SHARE_ID = 'm14-trip-share-1';

function basePickup() {
  return { address: '123 Main St, Johannesburg', latitude: -26.2041, longitude: 28.0473 };
}

function baseDestination() {
  return { address: '456 Oak Ave, Sandton', latitude: -26.1076, longitude: 28.0567 };
}

function minimalTrip(overrides: Record<string, unknown> = {}) {
  return {
    passengerUid: PASSENGER_A,
    status: 'REQUESTED',
    pickupLocation: basePickup(),
    destination: baseDestination(),
    fareEstimate: 150,
    paymentStatus: 'UNPAID',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function validDriverLocation() {
  const now = Date.now();
  return {
    latitude: -26.2041,
    longitude: 28.0473,
    heading: 180,
    speed: 35,
    accuracy: 12,
    updatedAt: now,
  };
}

describe('M14 Firestore trip security rules', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: readFileSync(RULES_PATH, 'utf8'),
        host: '127.0.0.1',
        port: 8080,
      },
    });
  });

  afterAll(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    // Seed via rules-disabled context on the ISOLATED project — do not use Admin `db`
    // against szengo-3c533 (that wrote fixtures into the live pilot emulator namespace).
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const driverProfile = {
        fullName: 'M14 Driver',
        email: 'driver@test.elitego',
        phone: '+27821234567',
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        createdAt: Date.now(),
      };
      const passengerProfile = {
        fullName: 'M14 Passenger',
        email: 'passenger@test.elitego',
        phone: '+27821111111',
        role: 'PASSENGER',
        createdAt: Date.now(),
      };
      await Promise.all([
        fs.doc(`users/${PASSENGER_A}`).set({ ...passengerProfile, uid: PASSENGER_A, email: 'm14a@test.elitego' }),
        fs.doc(`users/${PASSENGER_B}`).set({ ...passengerProfile, uid: PASSENGER_B, email: 'm14b@test.elitego' }),
        fs.doc(`users/${DRIVER_ASSIGNED}`).set({
          ...driverProfile,
          uid: DRIVER_ASSIGNED,
          email: 'm14assigned@test.elitego',
        }),
        fs.doc(`users/${DRIVER_OTHER}`).set({
          ...driverProfile,
          uid: DRIVER_OTHER,
          email: 'm14other@test.elitego',
        }),
        fs.doc(`trips/${TRIP_REQUESTED}`).set(minimalTrip({ status: 'REQUESTED', driverUid: null })),
        fs.doc(`trips/${TRIP_ASSIGNED}`).set(
          minimalTrip({
            status: 'ACCEPTED',
            driverUid: DRIVER_ASSIGNED,
          })
        ),
        fs.doc(`trip_shares/${TRIP_SHARE_ID}`).set({
          tripId: TRIP_ASSIGNED,
          shareToken: 'm14-share-token',
          createdAt: Date.now(),
        }),
      ]);
    });
  });

  it('passenger A can read own trip', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertSucceeds(ref.get());
  });

  it('passenger B CANNOT read passenger A trip', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_B);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertFails(ref.get());
  });

  it('unassigned driver CANNOT read REQUESTED trip via Firestore get', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_OTHER);
    const ref = ctx.firestore().doc(`trips/${TRIP_REQUESTED}`);
    await assertFails(ref.get());
  });

  it('assigned driver CAN read assigned trip', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertSucceeds(ref.get());
  });

  it('client create trip DENIED', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    const ref = ctx.firestore().doc('trips/m14-client-created-trip');
    await assertFails(
      ref.set(
        minimalTrip({
          status: 'REQUESTED',
        })
      )
    );
  });

  it('client update status to COMPLETED DENIED', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertFails(ref.update({ status: 'COMPLETED', updatedAt: Date.now() }));
  });

  it('client update fareEstimate DENIED', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertFails(ref.update({ fareEstimate: 9999, updatedAt: Date.now() }));
  });

  it('assigned driver CAN update only driverLocation+updatedAt when ACCEPTED', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    const ref = ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`);
    await assertSucceeds(
      ref.update({
        driverLocation: validDriverLocation(),
        updatedAt: Date.now(),
      })
    );
  });

  it('unauthenticated cannot read trip_shares', async () => {
    const ctx = testEnv.unauthenticatedContext();
    const ref = ctx.firestore().doc(`trip_shares/${TRIP_SHARE_ID}`);
    await assertFails(ref.get());
  });
});