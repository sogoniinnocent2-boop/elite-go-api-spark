/**
 * Pure helpers for rejectedTrips offer filtering.
 * Prefer getAll on candidate trip IDs under the authenticated driver's subcollection —
 * never scan another driver's rejectedTrips, never full-history when candidates are known.
 * Missing docs ⇒ not rejected for this offer cycle.
 */

export const REJECTED_TRIPS_CANDIDATE_LOOKUP_MAX = 250;

export function candidateTripIdsForRejectionLookup(
  tripIds: string[],
  max = REJECTED_TRIPS_CANDIDATE_LOOKUP_MAX
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of tripIds) {
    if (ids.length >= max) break;
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** Only existing rejectedTrips docs under the caller's uid count. */
export function rejectedIdSetFromSnapshots(
  snaps: Array<{ id: string; exists: boolean }>
): Set<string> {
  const set = new Set<string>();
  for (const s of snaps) {
    if (s.exists) set.add(s.id);
  }
  return set;
}
