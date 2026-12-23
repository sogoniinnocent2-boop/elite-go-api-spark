/**
 * M15 — Firestore trip security rules on an ISOLATED emulator project id.
 * Never clearFirestore() against szengo-3c533 (pilot) — that wipe caused M14 eligibility loss.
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
/** Isolated from EMULATOR_PILOT project — clearFirestore only affects this id. */
const PROJECT_ID = 'elitego-rules-unit-m15';

const PASSENGER_A = 'm15-passenger-a';
const PASSENGER_B = 'm15-passenger-b';
const DRIVER_ASSIGNED = 'm15-driver-assigned';
const DRIVER_OTHER = 'm15-driver-other';
const TRIP_REQUESTED = 'm15-trip-requested';
const TRIP_ASSIGNED = 'm15-trip-assigned';
const TRIP_SHARE_ID = 'm15-trip-share-1';

function minimalTrip(overrides: Record<string, unknown> = {}) {
  return {
    passengerUid: PASSENGER_A,
    status: 'REQUESTED',
    pickupLocation: { address: '123 Main St, Johannesburg', latitude: -26.2041, longitude: 28.0473 },
    destination: { address: '456 Oak Ave, Sandton', latitude: -26.1076, longitude: 28.0567 },
    fareEstimate: 150,
    paymentStatus: 'UNPAID',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('M15 Firestore trip security rules (isolated project)', () => {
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
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const passengerProfile = {
        fullName: 'M15 Passenger',
        email: 'passenger@test.elitego',
        role: 'PASSENGER',
        createdAt: Date.now(),
      };
      const driverProfile = {
        fullName: 'M15 Driver',
        email: 'driver@test.elitego',
        role: 'DRIVER',
        verificationStatus: 'APPROVED',
        createdAt: Date.now(),
      };
      await Promise.all([
        fs.doc(`users/${PASSENGER_A}`).set({ ...passengerProfile, uid: PASSENGER_A }),
        fs.doc(`users/${PASSENGER_B}`).set({ ...passengerProfile, uid: PASSENGER_B }),
        fs.doc(`users/${DRIVER_ASSIGNED}`).set({ ...driverProfile, uid: DRIVER_ASSIGNED }),
        fs.doc(`users/${DRIVER_OTHER}`).set({ ...driverProfile, uid: DRIVER_OTHER }),
        fs.doc(`trips/${TRIP_REQUESTED}`).set(minimalTrip({ status: 'REQUESTED', driverUid: null })),
        fs.doc(`trips/${TRIP_ASSIGNED}`).set(
          minimalTrip({ status: 'ACCEPTED', driverUid: DRIVER_ASSIGNED })
        ),
        fs.doc(`trip_shares/${TRIP_SHARE_ID}`).set({
          tripId: TRIP_ASSIGNED,
          shareToken: 'm15-share-token',
          createdAt: Date.now(),
        }),
      ]);
    });
  });

  it('passenger A can read own trip', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    await assertSucceeds(ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).get());
  });

  it('passenger B CANNOT read passenger A trip', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_B);
    await assertFails(ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).get());
  });

  it('unassigned driver CANNOT read REQUESTED trip via Firestore get', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_OTHER);
    await assertFails(ctx.firestore().doc(`trips/${TRIP_REQUESTED}`).get());
  });

  it('assigned driver CAN read assigned trip', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    await assertSucceeds(ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).get());
  });

  it('client create trip DENIED', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    await assertFails(
      ctx.firestore().doc('trips/m15-client-created-trip').set(minimalTrip({ status: 'REQUESTED' }))
    );
  });

  it('client update status to COMPLETED DENIED', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    await assertFails(
      ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).update({ status: 'COMPLETED', updatedAt: Date.now() })
    );
  });

  it('client update fareEstimate DENIED', async () => {
    const ctx = testEnv.authenticatedContext(PASSENGER_A);
    await assertFails(
      ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).update({ fareEstimate: 9999, updatedAt: Date.now() })
    );
  });

  it('assigned driver CAN update only driverLocation+updatedAt when ACCEPTED', async () => {
    const ctx = testEnv.authenticatedContext(DRIVER_ASSIGNED);
    const now = Date.now();
    await assertSucceeds(
      ctx.firestore().doc(`trips/${TRIP_ASSIGNED}`).update({
        driverLocation: {
          latitude: -26.2041,
          longitude: 28.0473,
          heading: 180,
          speed: 35,
          accuracy: 12,
          updatedAt: now,
        },
        updatedAt: now,
      })
    );
  });

  it('unauthenticated cannot read trip_shares', async () => {
    const ctx = testEnv.unauthenticatedContext();
    await assertFails(ctx.firestore().doc(`trip_shares/${TRIP_SHARE_ID}`).get());
  });
});
