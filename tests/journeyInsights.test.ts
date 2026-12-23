/**
 * Isolated pure unit tests — no Firestore, no staging, no network.
 */
import {
  JOURNEY_INSIGHTS_DEFAULT_LIMIT,
  JOURNEY_INSIGHTS_MAX_LIMIT,
  aggregateJourneyInsightsFromTrips,
  buildNextCursor,
  clampJourneyInsightsLimit,
  fareEstimateCentsFromTrip,
  filterTripsForPage,
  filterTripsOwnedByPassenger,
  isStrictlyBeforeCursor,
  sortTripsDeterministicallyDesc,
} from '../src/services/journeyInsights';

describe('journeyInsights bounds and aggregation', () => {
  test('clamps limit to default and max', () => {
    expect(clampJourneyInsightsLimit(undefined)).toBe(JOURNEY_INSIGHTS_DEFAULT_LIMIT);
    expect(clampJourneyInsightsLimit(0)).toBe(JOURNEY_INSIGHTS_DEFAULT_LIMIT);
    expect(clampJourneyInsightsLimit(-5)).toBe(JOURNEY_INSIGHTS_DEFAULT_LIMIT);
    expect(clampJourneyInsightsLimit(50)).toBe(50);
    expect(clampJourneyInsightsLimit(10_000)).toBe(JOURNEY_INSIGHTS_MAX_LIMIT);
  });

  test('empty history yields zeros without fabricating spend', () => {
    const result = aggregateJourneyInsightsFromTrips([], { tripsLimit: 100 });
    expect(result.completedTrips).toBe(0);
    expect(result.cancelledTrips).toBe(0);
    expect(result.estimatedSpendCents).toBe(0);
    expect(result.tripsSampled).toBe(0);
    expect(result.truncated).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.nextCursorCreatedAt).toBeNull();
    expect(result.bounded).toBe(true);
    expect(result.note).toMatch(/No trips/i);
  });

  test('large histories stay within the provided sample bound', () => {
    const trips = Array.from({ length: 100 }, (_, i) => ({
      id: `t${i}`,
      status: i % 3 === 0 ? 'CANCELLED' : 'COMPLETED',
      finalFareCents: 1000,
      createdAt: 1_000_000 - i,
      passengerUid: 'p1',
    }));
    const result = aggregateJourneyInsightsFromTrips(trips, { tripsLimit: 100 });
    expect(result.tripsSampled).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toEqual({ createdAt: 1_000_000 - 99, tripId: 't99' });
    expect(result.completedTrips + result.cancelledTrips).toBe(100);
    expect(result.estimatedSpendCents).toBe(result.completedTrips * 1000);
  });

  test('date-range metadata is echoed without inventing trips outside the sample', () => {
    const trips = [
      { id: 'a', status: 'COMPLETED', finalFareCents: 2500, createdAt: 500 },
      { id: 'b', status: 'COMPLETED', fareEstimateCents: 1500, createdAt: 400 },
    ];
    const result = aggregateJourneyInsightsFromTrips(trips, {
      tripsLimit: 10,
      sinceCreatedAt: 100,
      beforeCreatedAt: 600,
    });
    expect(result.sinceCreatedAt).toBe(100);
    expect(result.beforeCreatedAt).toBe(600);
    expect(result.completedTrips).toBe(2);
    expect(result.estimatedSpendCents).toBe(4000);
    expect(result.truncated).toBe(false);
  });

  test('passenger isolation drops foreign trip docs if present in a buggy sample', () => {
    const filtered = filterTripsOwnedByPassenger(
      [
        { passengerUid: 'alice', status: 'COMPLETED', finalFareCents: 100 },
        { passengerUid: 'bob', status: 'COMPLETED', finalFareCents: 99999 },
        { status: 'COMPLETED', finalFareCents: 50 },
      ],
      'alice'
    );
    expect(filtered).toHaveLength(2);
    const agg = aggregateJourneyInsightsFromTrips(filtered, { tripsLimit: 10 });
    expect(agg.estimatedSpendCents).toBe(150);
  });

  test('fare helpers never invent amounts', () => {
    expect(fareEstimateCentsFromTrip({})).toBe(0);
    expect(fareEstimateCentsFromTrip({ fareEstimate: 12.34 })).toBe(1234);
    expect(fareEstimateCentsFromTrip({ finalFareCents: 500, fareEstimateCents: 1 })).toBe(500);
  });

  test('correct calculations across mixed statuses', () => {
    const result = aggregateJourneyInsightsFromTrips(
      [
        { id: '1', status: 'COMPLETED', finalFareCents: 1200, createdAt: 3 },
        { id: '2', status: 'REQUESTED', finalFareCents: 9999, createdAt: 2 },
        { id: '3', status: 'CANCELLED', createdAt: 1 },
      ],
      { tripsLimit: 50 }
    );
    expect(result.completedTrips).toBe(1);
    expect(result.cancelledTrips).toBe(1);
    expect(result.estimatedSpendCents).toBe(1200);
  });
});

describe('journeyInsights deterministic pagination', () => {
  const universe = [
    { id: 'c', status: 'COMPLETED', finalFareCents: 100, createdAt: 100, passengerUid: 'p1' },
    { id: 'b', status: 'COMPLETED', finalFareCents: 200, createdAt: 100, passengerUid: 'p1' },
    { id: 'a', status: 'CANCELLED', createdAt: 100, passengerUid: 'p1' },
    { id: 'z', status: 'COMPLETED', finalFareCents: 300, createdAt: 90, passengerUid: 'p1' },
    { id: 'y', status: 'COMPLETED', finalFareCents: 400, createdAt: 80, passengerUid: 'p1' },
  ];

  test('sorts duplicate timestamps by tripId DESC', () => {
    const sorted = sortTripsDeterministicallyDesc(universe);
    expect(sorted.map((t) => t.id)).toEqual(['c', 'b', 'a', 'z', 'y']);
  });

  test('compound cursor does not skip or duplicate equal-timestamp siblings', () => {
    const page1 = filterTripsForPage(universe, { limit: 2 });
    expect(page1.map((t) => t.id)).toEqual(['c', 'b']);
    const cursor = buildNextCursor(page1)!;
    expect(cursor).toEqual({ createdAt: 100, tripId: 'b' });

    const page2 = filterTripsForPage(universe, { limit: 2, beforeCursor: cursor });
    expect(page2.map((t) => t.id)).toEqual(['a', 'z']);

    const page3 = filterTripsForPage(universe, {
      limit: 2,
      beforeCursor: buildNextCursor(page2)!,
    });
    expect(page3.map((t) => t.id)).toEqual(['y']);

    const allIds = [...page1, ...page2, ...page3].map((t) => t.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds.sort()).toEqual(['a', 'b', 'c', 'y', 'z']);
  });

  test('isStrictlyBeforeCursor matches startAfter semantics', () => {
    const cursor = { createdAt: 100, tripId: 'b' };
    expect(isStrictlyBeforeCursor({ id: 'c', createdAt: 100 }, cursor)).toBe(false);
    expect(isStrictlyBeforeCursor({ id: 'b', createdAt: 100 }, cursor)).toBe(false);
    expect(isStrictlyBeforeCursor({ id: 'a', createdAt: 100 }, cursor)).toBe(true);
    expect(isStrictlyBeforeCursor({ id: 'z', createdAt: 90 }, cursor)).toBe(true);
  });

  test('legacy beforeCreatedAt alone can drop equal-timestamp siblings (documented)', () => {
    const page = filterTripsForPage(universe, { limit: 10, beforeCreatedAt: 100 });
    // Timestamp-only cursor excludes ALL createdAt=100 rows.
    expect(page.map((t) => t.id)).toEqual(['z', 'y']);
  });
});
