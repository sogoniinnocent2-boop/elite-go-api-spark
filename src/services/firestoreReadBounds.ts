/**
 * Shared constants / pure helpers for PHASE 2.8 bounded Firestore reads.
 * Prefer status-filtered + limited queries over full user-history scans.
 */

/** Active Elite Send delivery statuses a driver can hold concurrently. */
export const ELITE_SEND_ACTIVE_STATUSES = [
  'DRIVER_ASSIGNED',
  'DRIVER_ARRIVING',
  'COLLECTED',
  'IN_TRANSIT',
  'ARRIVED_AT_DESTINATION',
] as const;

/** Hard cap on concurrent active deliveries returned for matching / UI. */
export const ELITE_SEND_ACTIVE_DOCS_MAX = 40;

/** Live passenger-trip statuses that block courier offer acceptance. */
export const DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'] as const;
export const DRIVER_ACTIVE_PASSENGER_TRIP_QUERY_LIMIT = 10;

/**
 * Journey bookings per journey: seats max is 14, but cancelled history may remain.
 * Bound well above seat capacity; callers that require completeness must refuse truncation.
 */
export const JOURNEY_BOOKINGS_PER_JOURNEY_MAX = 100;

export const IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE = 200;
export const IDENTITY_MIGRATION_PAGE_SIZE_MAX = 500;

export function clampIdentityMigrationPageSize(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE;
  const i = Math.trunc(n);
  if (i < 1) return IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE;
  return Math.min(i, IDENTITY_MIGRATION_PAGE_SIZE_MAX);
}

/** True when a page is the last page of a complete ordered scan. */
export function isLastMigrationPage(pageSize: number, pageDocCount: number): boolean {
  return pageDocCount < pageSize;
}

export function filterActiveEliteSendDocs<T extends { status?: unknown }>(
  docs: Array<{ id: string; data: () => T }>,
  activeStatuses: readonly string[] = ELITE_SEND_ACTIVE_STATUSES
): Array<{ id: string; data: () => T }> {
  const set = new Set(activeStatuses);
  return docs.filter((d) => set.has(String(d.data().status || '')));
}

export function hasActivePassengerTripStatus(
  statuses: unknown[],
  active: readonly string[] = DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES
): boolean {
  const set = new Set(active);
  return statuses.some((s) => set.has(String(s || '')));
}
