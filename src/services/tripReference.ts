/**
 * Display reference for a trip ("EG-" + first 8 characters of the trip id, upper case).
 * Display only: the Firestore document id stays the authoritative identifier.
 * Android mirrors this in `util/TripReference.kt`; keep the two identical.
 */
export function tripBookingReference(tripId: string): string {
  return `EG-${tripId.slice(0, 8).toUpperCase()}`;
}

/** Stored reference when present (trips created before references existed have none). */
export function tripDisplayReference(stored: unknown, tripId: string): string {
  if (typeof stored === 'string' && stored.trim()) return stored.trim().toUpperCase();
  return tripBookingReference(tripId);
}
