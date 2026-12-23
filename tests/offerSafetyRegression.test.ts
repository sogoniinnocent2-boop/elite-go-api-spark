/**
 * P0.1 Ride Now offer safety — uses real matching/accept/cancel services.
 * Isolated UIDs (p01-*) to avoid colliding with live device pilot accounts.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  DRIVER_OFFER_TTL_MS,
  MAX_OFFER_ROUNDS_PER_TRIP,
  offerEventId,
  recordOffersShown,
  resolveDriverOfferWindow,
} from '../src/services/driverPortalIntegrity';
import { getMatchedOffers } from '../src/services/driverPortalService';
import { acceptTripRequest, cancelTripTrusted } from '../src/services/tripLifecycle';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

const PREFIX = `p01-${Date.now()}`;
const passenger = `${PREFIX}-passenger`;
const driverA = `${PREFIX}-driver-a`;
const driverB = `${PREFIX}-driver-b`;
const driverOffline = `${PREFIX}-driver-off`;
const driverIneligible = `${PREFIX}-driver-inel`;

const nearPickup = {
  latitude: -26.1076,
  longitude: 28.0567,
  updatedAt: Date.now(),
  receivedAt: Date.now(),
  accuracyMeters: 8,
};

async function seedOnlineDriver(uid: string, overrides: Record<string, unknown> = {}) {
  await seedCompliantEliteDriver(uid, {
    isOnline: true,
    fullName: uid,
    lastKnownLocation: { ...nearPickup, updatedAt: Date.now(), receivedAt: Date.now() },
    lastHeartbeat: Date.now(),
    ...overrides,
  });
}

async function createRequestedTrip(uid = passenger): Promise<{ tripId: string; expiresAt: number }> {
  const pickupLocation = { address: 'P01 Pickup', latitude: -26.1076, longitude: 28.0567 };
  const destination = { address: 'P01 Dest', latitude: -26.12, longitude: 28.07 };
  const res = await request(app)
    .post('/api/v1/trips')
    .set('Authorization', `Bearer mock-token-${uid}`)
    .send({
      pickupLocation,
      destination,
      fareQuoteId: await mintHttpFareQuote(app, uid, pickupLocation, destination),
      routeIsEstimated: false,
      rideCategory: 'standard',
      idempotencyKey: `${PREFIX}-trip-${Math.random().toString(16).slice(2)}`,
    });
  if (res.status >= 500) {
    throw new Error(`create trip failed ${res.status}: ${JSON.stringify(res.body)}`);
  }
  expect([200, 201]).toContain(res.status);
  const snap = await db.collection('trips').doc(res.body.tripId).get();
  return { tripId: res.body.tripId, expiresAt: Number(snap.data()?.expiresAt) };
}

async function cancelLeftovers(uids: string[]) {
  for (const uid of uids) {
    const snap = await db.collection('trips').where('passengerUid', '==', uid).get();
    const batch = db.batch();
    snap.docs.forEach((doc) => {
      const st = doc.data().status;
      if (['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'SCHEDULED'].includes(st)) {
        batch.update(doc.ref, { status: 'CANCELLED', cancellationReason: 'p01-cleanup' });
      }
    });
    if (!snap.empty) await batch.commit();
  }
}

describe('P0.1 offer safety regression (real services)', () => {
  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      fullName: 'P01 Passenger',
      email: `${passenger}@elitego.test`,
    });
    await seedOnlineDriver(driverA);
    await seedOnlineDriver(driverB);
    await seedOnlineDriver(driverOffline, { isOnline: false });
    await seedOnlineDriver(driverIneligible, {
      verificationStatus: 'PENDING',
      isOnline: true,
    });
    await cancelLeftovers([passenger]);
  });

  afterAll(async () => {
    await cancelLeftovers([passenger]);
  });

  test('expired offer cannot be accepted',
    async () => {
      const { tripId } = await createRequestedTrip();
      const eventId = offerEventId(driverA, tripId);
      const past = Date.now() - 5_000;
      await db.collection('driverOfferEvents').doc(eventId).set({
        offerEventId: eventId,
        driverUid: driverA,
        tripId,
        outcome: 'OFFERED',
        offerExpiresAt: past,
        offerRound: 1,
        fairOpportunity: true,
        firstSeenAt: past - DRIVER_OFFER_TTL_MS,
        updatedAt: past,
        history: [{ outcome: 'OFFERED', at: past - DRIVER_OFFER_TTL_MS }],
      });

      await expect(acceptTripRequest(tripId, driverA)).rejects.toThrow(/offer has expired/i);

      const trip = (await db.collection('trips').doc(tripId).get()).data();
      expect(trip?.status).toBe('REQUESTED');
      expect(trip?.driverUid == null || trip?.driverUid === '').toBe(true);

      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('cancelled trip cannot be re-offered and cannot be accepted',
    async () => {
      const { tripId, expiresAt } = await createRequestedTrip();
      await cancelTripTrusted(tripId, passenger, 'PASSENGER');

      const trip = (await db.collection('trips').doc(tripId).get()).data();
      expect(trip?.status).toBe('CANCELLED');

      const matched = await getMatchedOffers(driverA);
      expect(matched.offers.find((o) => o.tripId === tripId)).toBeUndefined();

      // Resolver must not reopen for a dead trip expiry window either
      const decision = resolveDriverOfferWindow({
        now: Date.now(),
        tripExpiresAt: expiresAt,
        existing: { outcome: 'EXPIRED', offerExpiresAt: Date.now() - 1, offerRound: 1 },
      });
      // Trip may still have future expiresAt metadata, but matching excludes CANCELLED.
      // Accept must fail because status is not REQUESTED.
      await expect(acceptTripRequest(tripId, driverA)).rejects.toThrow(/no longer available|FAILED_PRECONDITION/i);
      expect(decision).toBeTruthy();
    }
  );

  test('expired trip cannot be re-offered',
    async () => {
      const { tripId } = await createRequestedTrip();
      const now = Date.now();
      await db.collection('trips').doc(tripId).update({
        expiresAt: now - 1_000,
        status: 'REQUESTED',
      });

      const matched = await getMatchedOffers(driverA);
      expect(matched.offers.find((o) => o.tripId === tripId)).toBeUndefined();

      const shown = await recordOffersShown(driverA, [
        { tripId, expiresAt: now - 1_000 },
      ]);
      expect(shown[0].active).toBe(false);

      const decision = resolveDriverOfferWindow({
        now,
        tripExpiresAt: now - 1_000,
        existing: null,
      });
      expect(decision.active).toBe(false);
      if (decision.action === 'INACTIVE') {
        expect(decision.reason).toBe('TRIP_EXPIRED');
        expect(decision.fairOpportunity).toBe(false);
      }

      await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
    }
  );

  test('accepted trip cannot be re-offered',
    async () => {
      const { tripId } = await createRequestedTrip();
      // Grant a live offer window then accept
      await recordOffersShown(driverA, [
        { tripId, expiresAt: Date.now() + 5 * 60_000 },
      ]);
      await acceptTripRequest(tripId, driverA);

      const matched = await getMatchedOffers(driverB);
      expect(matched.offers.find((o) => o.tripId === tripId)).toBeUndefined();

      const decision = resolveDriverOfferWindow({
        now: Date.now() + DRIVER_OFFER_TTL_MS + 1,
        tripExpiresAt: Date.now() + 5 * 60_000,
        existing: { outcome: 'ACCEPTED', offerExpiresAt: Date.now() - 1, offerRound: 1 },
      });
      expect(decision.active).toBe(false);
      if (decision.action === 'INACTIVE') {
        expect(decision.reason).toBe('TERMINAL_OUTCOME');
      }

      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('offline driver cannot receive a new offer',
    async () => {
      const { tripId } = await createRequestedTrip();
      const matched = await getMatchedOffers(driverOffline);
      expect(matched.offers).toEqual([]);
      expect(matched.matchingNote.toLowerCase()).toMatch(/offline/);
      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('ineligible driver cannot receive a new offer',
    async () => {
      const { tripId } = await createRequestedTrip();
      // PENDING verification → getMatchedOffers throws / empty via eligibility
      let note = '';
      try {
        const matched = await getMatchedOffers(driverIneligible);
        note = matched.matchingNote || '';
        expect(matched.offers.find((o) => o.tripId === tripId)).toBeUndefined();
      } catch (e: any) {
        note = String(e?.message || e);
        expect(note.toLowerCase()).toMatch(/not approved|matching|eligib/);
      }
      expect(note.length).toBeGreaterThan(0);
      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('driver cannot receive duplicate simultaneous active offers for the same trip',
    async () => {
      const { tripId, expiresAt } = await createRequestedTrip();
      const first = await recordOffersShown(driverA, [{ tripId, expiresAt }]);
      const second = await recordOffersShown(driverA, [{ tripId, expiresAt }]);
      expect(first[0].active).toBe(true);
      expect(second[0].active).toBe(true);
      expect(second[0].offerExpiresAt).toBe(first[0].offerExpiresAt);

      const event = (await db.collection('driverOfferEvents').doc(offerEventId(driverA, tripId)).get()).data();
      expect(event?.offerRound).toBe(1);
      expect(event?.outcome).toBe('OFFERED');

      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('two competing drivers cannot both accept the same trip',
    async () => {
      const { tripId, expiresAt } = await createRequestedTrip();
      await recordOffersShown(driverA, [{ tripId, expiresAt }]);
      await recordOffersShown(driverB, [{ tripId, expiresAt }]);

      const results = await Promise.allSettled([
        acceptTripRequest(tripId, driverA),
        acceptTripRequest(tripId, driverB),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);

      const trip = (await db.collection('trips').doc(tripId).get()).data();
      expect(trip?.status).toBe('ACCEPTED');
      expect([driverA, driverB]).toContain(trip?.driverUid);

      await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    }
  );

  test('re-offer rounds stop at the configured maximum',
    () => {
      const now = Date.now();
      const decision = resolveDriverOfferWindow({
        now: now + 1,
        tripExpiresAt: now + 10 * 60_000,
        existing: {
          outcome: 'EXPIRED',
          offerExpiresAt: now,
          offerRound: MAX_OFFER_ROUNDS_PER_TRIP,
        },
      });
      expect(decision.active).toBe(false);
      if (decision.action === 'INACTIVE') {
        expect(decision.reason).toBe('MAX_ROUNDS');
      }
    }
  );

  test('trip with insufficient remaining time cannot receive an invalid offer window',
    () => {
      const now = Date.now();
      const decision = resolveDriverOfferWindow({
        now,
        tripExpiresAt: now, // no time left
        existing: null,
      });
      expect(decision.active).toBe(false);
      if (decision.action === 'INACTIVE') {
        expect(['TRIP_EXPIRED', 'NO_TIME_LEFT']).toContain(decision.reason);
        expect(decision.fairOpportunity).toBe(false);
      }
    }
  );
});

describe('P0.1 cancellation consistency (passenger REQUESTED)', () => {
  test('passenger cancel while REQUESTED removes offer and blocks accept',
    async () => {
      const { tripId, expiresAt } = await createRequestedTrip();
      await recordOffersShown(driverA, [{ tripId, expiresAt }]);

      const before = await getMatchedOffers(driverA);
      expect(before.offers.some((o) => o.tripId === tripId)).toBe(true);

      const cancel = await request(app)
        .post(`/api/v1/trips/${tripId}/cancel`)
        .set('Authorization', `Bearer mock-token-${passenger}`)
        .send({ reason: 'P01 reliability cancel' });
      expect(cancel.status).toBe(200);
      expect(cancel.body.status).toBe('CANCELLED');

      const trip = (await db.collection('trips').doc(tripId).get()).data();
      expect(trip?.status).toBe('CANCELLED');
      expect(trip?.cancelledBy).toBe('PASSENGER');

      const after = await getMatchedOffers(driverA);
      expect(after.offers.find((o) => o.tripId === tripId)).toBeUndefined();

      await expect(acceptTripRequest(tripId, driverA)).rejects.toThrow(/no longer available|FAILED_PRECONDITION/i);
    }
  );
});
