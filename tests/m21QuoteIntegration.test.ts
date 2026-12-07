/**
 * M21 Stage 2 — fare quotes priced by the central engine (Firestore emulator).
 * Each test uses its own random passenger and a random pickup zone far from pilot data.
 */
import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { db } from '../src/config/firebase';
import { consumeFareQuote, createFareQuote } from '../src/services/fareQuoteService';
import { createTripRequest } from '../src/services/tripLifecycle';
import { invalidatePricingConfigCache, PRICING_CONFIG_DOC } from '../src/services/pricing/pricingRuntime';
import { DEFAULT_PRICING_CONFIG } from '../src/services/pricing/pricingConfig';

const passengerUid = `m21-pax-${crypto.randomBytes(4).toString('hex')}`;
const seededTripIds: string[] = [];

function randomZone() {
  const latitude = -34.2 + Math.random() * 0.3;
  const longitude = 18.3 + Math.random() * 0.3;
  return {
    pickup: { latitude, longitude, address: 'M21 pickup' },
    destination: { latitude: latitude - 0.08, longitude: longitude + 0.05, address: 'M21 destination' },
  };
}

/** Next Tuesday at the given Johannesburg wall-clock time, always > 1 day ahead. */
function nextTuesdaySast(hh: number, mm: number): number {
  const now = new Date(Date.now() + 2 * 3600_000);
  const daysAhead = ((2 - now.getUTCDay() + 7) % 7) + 7;
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysAhead, hh, mm) - 2 * 3600_000;
}

beforeAll(async () => {
  await db.collection('users').doc(passengerUid).set({
    role: 'PASSENGER',
    fullName: 'M21 Passenger',
    email: `${passengerUid}@test.elitego`,
    accountStatus: 'ACTIVE',
  });
});

afterAll(async () => {
  await Promise.all(seededTripIds.map((id) => db.collection('trips').doc(id).delete().catch(() => undefined)));
  await db.doc(PRICING_CONFIG_DOC).delete().catch(() => undefined);
  invalidatePricingConfigCache();
});

describe('M21 quote integration', () => {
  it('stores rule version, dynamic factor, duration and per-component breakdown', async () => {
    const { pickup, destination } = randomZone();
    const q = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false });
    expect(q.pricingRuleVersion).toBe(DEFAULT_PRICING_CONFIG.ruleVersion);
    expect(typeof q.dynamicFactorBp).toBe('number');
    expect(q.durationSeconds).toBeGreaterThan(0);
    expect(q.currency).toBe('ZAR');
    expect(q.expiresAt - q.createdAt).toBe(10 * 60 * 1000);
    const std = q.categories.find((c) => c.id === 'standard')!;
    expect(std.breakdown.baseFareCents).toBe(std.breakdown.bookingFeeCents + std.breakdown.distanceCents + std.breakdown.timeCents + std.breakdown.approachCents + std.breakdown.stopsCents);
    expect(Number.isInteger(std.fareCents)).toBe(true);
  });

  it('a client cannot under-quote by reporting a shorter distance', async () => {
    const { pickup, destination } = randomZone();
    const honest = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 0, routeIsEstimated: true });
    const cheat = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 0.1, routeIsEstimated: true });
    expect(cheat.routeSource).toBe('SERVER_STRAIGHT_LINE_FLOOR');
    expect(cheat.distanceKm).toBeGreaterThan(9);
    expect(cheat.selectedFareCents).toBe(honest.selectedFareCents);
  });

  it('same journey: future rush-hour estimate is higher than off-peak, and labelled scheduled', async () => {
    const { pickup, destination } = randomZone();
    const rush = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false, scheduledAt: nextTuesdaySast(7, 30) });
    const offPeak = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false, scheduledAt: nextTuesdaySast(11, 0) });
    expect(rush.isScheduled).toBe(true);
    expect(rush.passengerReasons).toContain('Busy morning commute');
    expect(rush.selectedFareCents).toBeGreaterThan(offPeak.selectedFareCents);
  });

  it('high local demand raises the fare and locks 15% commission on the booked trip', async () => {
    const { pickup, destination } = randomZone();
    for (let i = 0; i < 6; i++) {
      const ref = db.collection('trips').doc();
      seededTripIds.push(ref.id);
      await ref.set({ status: 'REQUESTED', passengerUid: `m21-seed-${i}`, pickupLocation: pickup, createdAt: Date.now() });
    }
    const q = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false });
    expect(q.demandLevel).toBe('HIGH');
    expect(q.commissionRateType).toBe('HIGH_DEMAND');
    expect(q.commissionRatePercent).toBe(15);
    expect(q.passengerReasons).toContain('Limited nearby drivers');

    const trip = await createTripRequest({
      passengerUid,
      pickupLocation: pickup,
      destination,
      fareQuoteId: q.quoteId,
      rideCategory: 'standard',
    });
    seededTripIds.push(trip.tripId);
    const fin = await db.collection('company_trip_financials').doc(trip.tripId).get();
    expect(fin.data()?.commissionRateType).toBe('HIGH_DEMAND');
    const tripDoc = (await db.collection('trips').doc(trip.tripId).get()).data()!;
    expect(tripDoc.fareProtected).toBe(true);
    expect(tripDoc.fareEstimateCents).toBe(q.categories.find((c) => c.id === 'standard')!.fareCents);
    expect(tripDoc.pricingSnapshot.ruleVersion).toBe(DEFAULT_PRICING_CONFIG.ruleVersion);
    expect(tripDoc.pricingSnapshot.demandLevel).toBe('HIGH');
    expect(tripDoc.pricingSnapshot).not.toHaveProperty('commissionRateType');
    await db.collection('trips').doc(trip.tripId).update({ status: 'CANCELLED', cancellationReason: 'm21-test-cleanup' });
  });

  it('a quote can be consumed by only one of two simultaneous bookings', async () => {
    const { pickup, destination } = randomZone();
    const q = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false });
    const results = await Promise.allSettled([
      consumeFareQuote({ quoteId: q.quoteId, passengerUid, tripId: 'trip-a', rideCategory: 'standard' }),
      consumeFareQuote({ quoteId: q.quoteId, passengerUid, tripId: 'trip-b', rideCategory: 'standard' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(rejected.reason?.message)).toMatch(/already used/);
  });

  it('emergency switch removes dynamic adjustments; a confirmed quote keeps its price after rule changes', async () => {
    const { pickup, destination } = randomZone();
    const at = nextTuesdaySast(7, 30);
    const dynamicQuote = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false, scheduledAt: at });
    try {
      await db.doc(PRICING_CONFIG_DOC).set({ dynamicPricingEnabled: false });
      invalidatePricingConfigCache();
      const plain = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false, scheduledAt: at });
      expect(plain.dynamicPricingEnabled).toBe(false);
      expect(plain.dynamicFactorBp).toBe(10_000);
      expect(plain.selectedFareCents).toBeLessThan(dynamicQuote.selectedFareCents);

      const consumed = await consumeFareQuote({ quoteId: dynamicQuote.quoteId, passengerUid, tripId: 'trip-locked', rideCategory: 'standard' });
      expect(consumed.fareCents).toBe(dynamicQuote.selectedFareCents);
    } finally {
      await db.doc(PRICING_CONFIG_DOC).delete();
      invalidatePricingConfigCache();
    }
  });

  it('legacy bookings without a quote cannot lock a fare below the server ordinary fare', async () => {
    const { pickup, destination } = randomZone();
    const trip = await createTripRequest({ passengerUid, pickupLocation: pickup, destination, fareEstimate: 1 });
    seededTripIds.push(trip.tripId);
    const doc = (await db.collection('trips').doc(trip.tripId).get()).data()!;
    expect(doc.fareProtected).toBe(false);
    expect(doc.fareEstimateCents).toBeGreaterThan(10_000);
    await db.collection('trips').doc(trip.tripId).update({ status: 'CANCELLED', cancellationReason: 'm21-test-cleanup' });
  });

  it('an expired quote cannot be booked', async () => {
    const { pickup, destination } = randomZone();
    const q = await createFareQuote({ passengerUid, pickup, destination, distanceKm: 12, routeIsEstimated: false });
    await db.collection('fareQuotes').doc(q.quoteId).update({ expiresAt: Date.now() - 1 });
    await expect(consumeFareQuote({ quoteId: q.quoteId, passengerUid, tripId: 'trip-x' })).rejects.toThrow(/expired/);
  });
});
