/**
 * Pure journey-insights aggregation helpers.
 * Keeps Firestore I/O out of unit tests and never invents trip totals.
 *
 * Pagination contract:
 * - Primary order: createdAt DESC
 * - Secondary order: tripId DESC (stable across duplicate timestamps)
 * - Cursor is exclusive: next page starts AFTER (createdAt, tripId)
 */

export const JOURNEY_INSIGHTS_DEFAULT_LIMIT = 100;
export const JOURNEY_INSIGHTS_MAX_LIMIT = 200;

export type JourneyTripLike = {
  id?: unknown;
  tripId?: unknown;
  status?: unknown;
  finalFareCents?: unknown;
  fareEstimateCents?: unknown;
  fareEstimate?: unknown;
  createdAt?: unknown;
  passengerUid?: unknown;
};

export type JourneyInsightsCursor = {
  createdAt: number;
  tripId: string;
};

export type JourneyInsightsQueryOptions = {
  limit?: number;
  /** Inclusive lower bound on createdAt (ms). */
  sinceCreatedAt?: number | null;
  /**
   * Legacy exclusive upper bound on createdAt only.
   * Unsafe across duplicate timestamps — prefer beforeCursor.
   */
  beforeCreatedAt?: number | null;
  /** Exclusive compound cursor from a prior page. */
  beforeCursor?: JourneyInsightsCursor | null;
};

export type JourneyInsightsAggregate = {
  completedTrips: number;
  cancelledTrips: number;
  estimatedSpendCents: number;
  currency: 'ZAR';
  scope: 'RECENT_BOUNDED';
  bounded: true;
  tripsSampled: number;
  tripsLimit: number;
  truncated: boolean;
  /** @deprecated Prefer nextCursor for duplicate-timestamp safety. */
  nextCursorCreatedAt: number | null;
  nextCursor: JourneyInsightsCursor | null;
  sinceCreatedAt: number | null;
  beforeCreatedAt: number | null;
  beforeTripId: string | null;
  note: string;
};

export function clampJourneyInsightsLimit(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return JOURNEY_INSIGHTS_DEFAULT_LIMIT;
  const n = Math.floor(raw);
  if (n < 1) return JOURNEY_INSIGHTS_DEFAULT_LIMIT;
  return Math.min(n, JOURNEY_INSIGHTS_MAX_LIMIT);
}

export function fareEstimateCentsFromTrip(t: JourneyTripLike): number {
  if (typeof t.finalFareCents === 'number' && Number.isFinite(t.finalFareCents)) {
    return Math.max(0, Math.floor(t.finalFareCents));
  }
  if (typeof t.fareEstimateCents === 'number' && Number.isFinite(t.fareEstimateCents)) {
    return Math.max(0, Math.floor(t.fareEstimateCents));
  }
  if (typeof t.fareEstimate === 'number' && Number.isFinite(t.fareEstimate)) {
    return Math.max(0, Math.round(t.fareEstimate * 100));
  }
  return 0;
}

export function tripCreatedAtMs(t: JourneyTripLike): number | null {
  const v = t.createdAt;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

export function tripStableId(t: JourneyTripLike): string {
  const id = t.id ?? t.tripId;
  return id == null ? '' : String(id);
}

/** Deterministic DESC sort: createdAt, then tripId. */
export function compareTripsDesc(a: JourneyTripLike, b: JourneyTripLike): number {
  const ac = tripCreatedAtMs(a) ?? Number.NEGATIVE_INFINITY;
  const bc = tripCreatedAtMs(b) ?? Number.NEGATIVE_INFINITY;
  if (ac !== bc) return bc - ac;
  const aid = tripStableId(a);
  const bid = tripStableId(b);
  if (aid === bid) return 0;
  return aid < bid ? 1 : -1;
}

export function sortTripsDeterministicallyDesc(trips: JourneyTripLike[]): JourneyTripLike[] {
  return [...trips].sort(compareTripsDesc);
}

/**
 * Exclusive page filter matching Firestore startAfter(createdAt, tripId) semantics
 * when ordered by createdAt DESC, tripId DESC.
 */
export function isStrictlyBeforeCursor(t: JourneyTripLike, cursor: JourneyInsightsCursor): boolean {
  const createdAt = tripCreatedAtMs(t);
  if (createdAt == null) return false;
  if (createdAt < cursor.createdAt) return true;
  if (createdAt > cursor.createdAt) return false;
  const id = tripStableId(t);
  return id !== '' && id < cursor.tripId;
}

export function filterTripsForPage(
  trips: JourneyTripLike[],
  options: {
    sinceCreatedAt?: number | null;
    beforeCreatedAt?: number | null;
    beforeCursor?: JourneyInsightsCursor | null;
    limit: number;
  }
): JourneyTripLike[] {
  const since =
    typeof options.sinceCreatedAt === 'number' && Number.isFinite(options.sinceCreatedAt)
      ? options.sinceCreatedAt
      : null;
  const beforeCreatedAt =
    typeof options.beforeCreatedAt === 'number' && Number.isFinite(options.beforeCreatedAt)
      ? options.beforeCreatedAt
      : null;
  const cursor = options.beforeCursor || null;

  let rows = sortTripsDeterministicallyDesc(trips).filter((t) => {
    const createdAt = tripCreatedAtMs(t);
    if (createdAt == null) return false;
    if (since != null && createdAt < since) return false;
    if (cursor) return isStrictlyBeforeCursor(t, cursor);
    if (beforeCreatedAt != null && createdAt >= beforeCreatedAt) return false;
    return true;
  });

  return rows.slice(0, options.limit);
}

export function buildNextCursor(trips: JourneyTripLike[]): JourneyInsightsCursor | null {
  if (!trips.length) return null;
  const last = trips[trips.length - 1];
  const createdAt = tripCreatedAtMs(last);
  const tripId = tripStableId(last);
  if (createdAt == null || !tripId) return null;
  return { createdAt, tripId };
}

/**
 * Aggregate insights from an already-fetched, ownership-filtered trip sample.
 * Does not invent rows or inflate totals beyond the provided sample.
 */
export function aggregateJourneyInsightsFromTrips(
  trips: JourneyTripLike[],
  options: JourneyInsightsQueryOptions & { tripsLimit: number } = {
    tripsLimit: JOURNEY_INSIGHTS_DEFAULT_LIMIT,
  }
): JourneyInsightsAggregate {
  const tripsLimit = clampJourneyInsightsLimit(options.tripsLimit);
  const sinceCreatedAt =
    typeof options.sinceCreatedAt === 'number' && Number.isFinite(options.sinceCreatedAt)
      ? options.sinceCreatedAt
      : null;
  const beforeCreatedAt =
    typeof options.beforeCreatedAt === 'number' && Number.isFinite(options.beforeCreatedAt)
      ? options.beforeCreatedAt
      : null;
  const beforeCursor = options.beforeCursor || null;

  const ordered = sortTripsDeterministicallyDesc(trips);

  let completedTrips = 0;
  let cancelledTrips = 0;
  let estimatedSpendCents = 0;

  for (const t of ordered) {
    const status = String(t.status || '');
    if (status === 'COMPLETED') {
      completedTrips += 1;
      estimatedSpendCents += fareEstimateCentsFromTrip(t);
    } else if (status === 'CANCELLED') {
      cancelledTrips += 1;
    }
  }

  const tripsSampled = ordered.length;
  const truncated = tripsSampled >= tripsLimit;
  const nextCursor = truncated ? buildNextCursor(ordered) : null;
  const note = truncated
    ? `Insights are derived from your ${tripsSampled} most recent matching trips (bounded). These totals are not a lifetime inventory.`
    : tripsSampled === 0
      ? 'No trips were found in this bounded sample for your account.'
      : 'Insights are derived from a bounded sample of your trip history on this account.';

  return {
    completedTrips,
    cancelledTrips,
    estimatedSpendCents,
    currency: 'ZAR',
    scope: 'RECENT_BOUNDED',
    bounded: true,
    tripsSampled,
    tripsLimit,
    truncated,
    nextCursorCreatedAt: nextCursor?.createdAt ?? null,
    nextCursor,
    sinceCreatedAt,
    beforeCreatedAt,
    beforeTripId: beforeCursor?.tripId ?? null,
    note,
  };
}

/** Reject trip docs that do not belong to the requesting passenger. */
export function filterTripsOwnedByPassenger(
  trips: JourneyTripLike[],
  passengerUid: string
): JourneyTripLike[] {
  return trips.filter((t) => {
    const owner = t.passengerUid;
    return owner == null || owner === '' || String(owner) === passengerUid;
  });
}
