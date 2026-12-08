/**
 * Server-authoritative pickup arrival verification (Batch A, owner-approved 2026-12-06).
 *
 * A driver is only treated as ARRIVED when the API's own copy of their last accepted
 * GPS sample (trips/{id}.driverLocationServer, written exclusively by
 * publishDriverTripLocation) is fresh, accurate and inside the pickup radius.
 *
 * trips/{id}.driverLocation is NOT used here: Firestore rules still allow the assigned
 * driver client to write that field (and its timestamp) directly.
 */

export const ARRIVAL_RADIUS_M = 100;
export const ARRIVAL_GPS_MAX_AGE_MS = 30_000;
export const ARRIVAL_GPS_MAX_ACCURACY_M = 35;
/** Manual "GPS can't confirm" claims are refused when the driver is farther than this. */
export const MANUAL_ARRIVAL_MAX_DISTANCE_M = 2_000;

/** Arrival sub-state stored on trips/{id}.arrivalState. Trip `status` names are unchanged. */
export type ArrivalState =
  | 'ARRIVED_GPS_UNVERIFIED'
  | 'GPS_VERIFIED'
  | 'PASSENGER_CONFIRMED'
  | 'PIN_VERIFIED';

export type ArrivalVerificationReason =
  | 'VERIFIED'
  | 'PICKUP_COORDINATES_MISSING'
  | 'NO_SERVER_LOCATION'
  | 'GPS_STALE'
  | 'GPS_ACCURACY_TOO_LOW'
  | 'OUTSIDE_PICKUP_RADIUS';

export interface ArrivalEvaluation {
  verified: boolean;
  reason: ArrivalVerificationReason;
  /** Whether the API holds any usable server-side GPS sample for this trip. */
  gpsAvailable: boolean;
  distanceMeters: number | null;
  accuracyMeters: number | null;
  locationAgeMs: number | null;
  radiusMeters: number;
  maxAgeMs: number;
  maxAccuracyMeters: number;
  message: string;
}

export interface ServerDriverLocation {
  latitude: number;
  longitude: number;
  accuracy: number;
  /** Server clock when the API accepted the sample. */
  receivedAt: number;
  /** Device clock of the GPS fix (already bounded by the publish validator). */
  clientTimestampMs?: number;
}

export function haversineMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function readPickup(trip: FirebaseFirestore.DocumentData): { latitude: number; longitude: number } | null {
  const p = trip?.pickupLocation;
  const lat = Number(p?.latitude);
  const lng = Number(p?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { latitude: lat, longitude: lng };
}

function readServerLocation(trip: FirebaseFirestore.DocumentData): ServerDriverLocation | null {
  const s = trip?.driverLocationServer;
  if (!s || typeof s !== 'object') return null;
  if (!finite(s.latitude) || !finite(s.longitude) || !finite(s.receivedAt)) return null;
  return {
    latitude: s.latitude,
    longitude: s.longitude,
    accuracy: finite(s.accuracy) ? s.accuracy : Number.POSITIVE_INFINITY,
    receivedAt: s.receivedAt,
    clientTimestampMs: finite(s.clientTimestampMs) ? s.clientTimestampMs : undefined,
  };
}

function formatMeters(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

export function evaluateArrival(trip: FirebaseFirestore.DocumentData, now: number): ArrivalEvaluation {
  const base = {
    radiusMeters: ARRIVAL_RADIUS_M,
    maxAgeMs: ARRIVAL_GPS_MAX_AGE_MS,
    maxAccuracyMeters: ARRIVAL_GPS_MAX_ACCURACY_M,
  };
  const pickup = readPickup(trip);
  if (!pickup) {
    return {
      ...base,
      verified: false,
      reason: 'PICKUP_COORDINATES_MISSING',
      gpsAvailable: false,
      distanceMeters: null,
      accuracyMeters: null,
      locationAgeMs: null,
      message: 'This trip has no pickup coordinates, so arrival cannot be verified by GPS.',
    };
  }
  const loc = readServerLocation(trip);
  if (!loc) {
    return {
      ...base,
      verified: false,
      reason: 'NO_SERVER_LOCATION',
      gpsAvailable: false,
      distanceMeters: null,
      accuracyMeters: null,
      locationAgeMs: null,
      message: 'No live GPS position has been received for this trip yet.',
    };
  }
  // Freshness uses the older of the server receipt time and the device fix time.
  const fixAt = loc.clientTimestampMs !== undefined ? Math.min(loc.receivedAt, loc.clientTimestampMs) : loc.receivedAt;
  const ageMs = Math.max(0, now - fixAt);
  const distanceMeters = haversineMeters(loc, pickup);
  const accuracyMeters = Number.isFinite(loc.accuracy) ? loc.accuracy : null;
  const measured = {
    ...base,
    gpsAvailable: true,
    distanceMeters: Math.round(distanceMeters),
    accuracyMeters: accuracyMeters === null ? null : Math.round(accuracyMeters),
    locationAgeMs: ageMs,
  };
  if (ageMs > ARRIVAL_GPS_MAX_AGE_MS) {
    return {
      ...measured,
      verified: false,
      reason: 'GPS_STALE',
      message: `Last GPS position is ${Math.round(ageMs / 1000)} s old (maximum ${ARRIVAL_GPS_MAX_AGE_MS / 1000} s).`,
    };
  }
  if (accuracyMeters === null || accuracyMeters > ARRIVAL_GPS_MAX_ACCURACY_M) {
    return {
      ...measured,
      verified: false,
      reason: 'GPS_ACCURACY_TOO_LOW',
      message:
        accuracyMeters === null
          ? 'GPS accuracy is unknown.'
          : `GPS accuracy is ${Math.round(accuracyMeters)} m (needs ${ARRIVAL_GPS_MAX_ACCURACY_M} m or better).`,
    };
  }
  if (distanceMeters > ARRIVAL_RADIUS_M) {
    return {
      ...measured,
      verified: false,
      reason: 'OUTSIDE_PICKUP_RADIUS',
      message: `You are ${formatMeters(distanceMeters)} from the pickup point (must be within ${ARRIVAL_RADIUS_M} m).`,
    };
  }
  return { ...measured, verified: true, reason: 'VERIFIED', message: 'Arrival verified by GPS.' };
}

export function arrivalNotVerifiedError(evaluation: ArrivalEvaluation): Error {
  return Object.assign(new Error(`FAILED_PRECONDITION: ${evaluation.message}`), {
    status: 409,
    code: 'ARRIVAL_NOT_VERIFIED',
    details: { verification: evaluation },
  });
}

/**
 * M18 — a driver 106 km away must not use the unverified-arrival fallback.
 * Only short GPS/accuracy failures near pickup may open an audit claim.
 */
export function canReportUnverifiedArrival(evaluation: ArrivalEvaluation): {
  ok: boolean;
  code?: string;
  message?: string;
} {
  if (
    evaluation.reason === 'OUTSIDE_PICKUP_RADIUS' &&
    typeof evaluation.distanceMeters === 'number' &&
    evaluation.distanceMeters > MANUAL_ARRIVAL_MAX_DISTANCE_M
  ) {
    return {
      ok: false,
      code: 'TOO_FAR_FOR_MANUAL_ARRIVAL',
      message: `You are ${(evaluation.distanceMeters / 1000).toFixed(1)} km from pickup. Move closer before confirming arrival.`,
    };
  }
  return { ok: true };
}
