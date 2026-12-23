/**
 * Authoritative driver live-location updates for active Ride Now trips.
 * Android must POST here; Admin SDK writes trips/{id}.driverLocation.
 * Passenger continues to consume via secured Firestore listeners.
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { recordGpsIntegrityEvent } from './fraudSignalService';

const ACTIVE = new Set(['ACCEPTED', 'ARRIVED', 'IN_PROGRESS']);
const MAX_ACCURACY_M = 75;
const MAX_FIX_AGE_MS = 20_000;
const MAX_JUMP_METERS = 2_500;
const JUMP_CAP_WINDOW_MS = 60_000;
const MAX_IMPLIED_SPEED_MPS = 55; // ~198 km/h hard cap against teleport spoofing
/** Reject samples whose client clock is older than the last accepted sample (clock skew tolerance). */
const OUTDATED_TOLERANCE_MS = 250;
/** A publisher process restart (launch + location registration + first fix) takes longer than this. */
const PUBLISHER_RESTART_MIN_GAP_MS = 2_000;

export class DriverTripLocationError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type DriverLocationPing = {
  latitude: number;
  longitude: number;
  heading?: number;
  speed?: number;
  accuracy?: number;
  clientTimestampMs?: number;
  /** Optional monotonic sequence from the publishing device. */
  sequence?: number;
};

function haversineMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function assertFiniteCoord(lat: number, lng: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new DriverTripLocationError(400, 'INVALID_COORDINATES', 'Latitude and longitude must be finite numbers.');
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new DriverTripLocationError(400, 'INVALID_COORDINATES', 'Coordinates out of range.');
  }
  if (lat === 0 && lng === 0) {
    throw new DriverTripLocationError(400, 'INVALID_COORDINATES', 'Null-island coordinates rejected.');
  }
}

/** Pure validation helpers exported for unit tests. */
export function validateLocationPing(ping: DriverLocationPing, now = Date.now()): {
  latitude: number;
  longitude: number;
  heading: number;
  speed: number;
  accuracy: number;
  clientTimestampMs: number;
  sequence?: number;
  updatedAt: number;
} {
  assertFiniteCoord(ping.latitude, ping.longitude);
  const accuracy = typeof ping.accuracy === 'number' && Number.isFinite(ping.accuracy) ? ping.accuracy : 999;
  if (accuracy > MAX_ACCURACY_M) {
    throw new DriverTripLocationError(
      400,
      'GPS_ACCURACY_TOO_LOW',
      `GPS accuracy ${accuracy.toFixed(0)}m exceeds ${MAX_ACCURACY_M}m limit.`
    );
  }
  const clientTs =
    typeof ping.clientTimestampMs === 'number' && Number.isFinite(ping.clientTimestampMs)
      ? ping.clientTimestampMs
      : now;
  if (clientTs > now + 5_000) {
    throw new DriverTripLocationError(400, 'GPS_TIMESTAMP_FUTURE', 'Client GPS timestamp is in the future.');
  }
  if (now - clientTs > MAX_FIX_AGE_MS) {
    throw new DriverTripLocationError(400, 'GPS_FIX_STALE', 'GPS fix is too old to publish.');
  }
  const sequence =
    typeof ping.sequence === 'number' && Number.isFinite(ping.sequence) ? Math.floor(ping.sequence) : undefined;
  return {
    latitude: ping.latitude,
    longitude: ping.longitude,
    heading: typeof ping.heading === 'number' && Number.isFinite(ping.heading) ? ping.heading : 0,
    speed: typeof ping.speed === 'number' && Number.isFinite(ping.speed) ? Math.max(0, ping.speed) : 0,
    accuracy,
    clientTimestampMs: clientTs,
    sequence,
    updatedAt: now
  };
}

export function assertNoTeleportJump(
  previous: { latitude: number; longitude: number; updatedAt?: number } | null | undefined,
  next: { latitude: number; longitude: number; updatedAt: number }
) {
  if (!previous || !Number.isFinite(previous.latitude) || !Number.isFinite(previous.longitude)) return;
  const dist = haversineMeters(previous, next);
  const prevAt = typeof previous.updatedAt === 'number' ? previous.updatedAt : 0;
  // The distance cap only applies against a recent fix. After a signal gap the driver has
  // genuinely moved; rejecting that forever would freeze tracking and arrival verification.
  const previousIsRecent = prevAt > 0 && next.updatedAt - prevAt <= JUMP_CAP_WINDOW_MS;
  if (previousIsRecent && dist > MAX_JUMP_METERS) {
    throw new DriverTripLocationError(
      400,
      'GPS_JUMP_REJECTED',
      `Implausible GPS jump of ${Math.round(dist)}m rejected.`
    );
  }
  const dtSec = Math.max(0.001, (next.updatedAt - prevAt) / 1000);
  const speed = dist / dtSec;
  if (dist > 200 && speed > MAX_IMPLIED_SPEED_MPS) {
    throw new DriverTripLocationError(
      400,
      'GPS_SPEED_REJECTED',
      `Implausible GPS speed ${speed.toFixed(1)} m/s rejected.`
    );
  }
}

/**
 * Prevents a delayed/out-of-order sample from overwriting a newer accepted fix.
 * Prefer monotonic sequence when both sides provide it; else compare clientTimestampMs.
 * The sequence counter restarts with the publishing process, so a lower sequence carrying a
 * newer device timestamp is a restarted publisher, not a delayed sample.
 */
export function assertNotOutdatedSample(
  previous:
    | {
        clientTimestampMs?: number;
        sequence?: number;
        updatedAt?: number;
      }
    | null
    | undefined,
  next: { clientTimestampMs: number; sequence?: number }
) {
  if (!previous) return;

  const prevClient =
    typeof previous.clientTimestampMs === 'number' && Number.isFinite(previous.clientTimestampMs)
      ? previous.clientTimestampMs
      : typeof previous.updatedAt === 'number'
        ? previous.updatedAt
        : undefined;
  const prevSeq = typeof previous.sequence === 'number' ? previous.sequence : undefined;
  const nextSeq = typeof next.sequence === 'number' ? next.sequence : undefined;
  if (prevSeq !== undefined && nextSeq !== undefined) {
    const restartedPublisher =
      nextSeq <= prevSeq &&
      prevClient !== undefined &&
      next.clientTimestampMs >= prevClient + PUBLISHER_RESTART_MIN_GAP_MS;
    if (restartedPublisher) return;
    if (nextSeq < prevSeq) {
      throw new DriverTripLocationError(
        409,
        'LOCATION_OUTDATED',
        `Outdated GPS sequence ${nextSeq} < ${prevSeq}; newer location retained.`
      );
    }
    if (nextSeq === prevSeq) {
      throw new DriverTripLocationError(
        409,
        'LOCATION_DUPLICATE',
        `Duplicate GPS sequence ${nextSeq} rejected.`
      );
    }
    return;
  }

  if (prevClient === undefined) return;

  if (next.clientTimestampMs + OUTDATED_TOLERANCE_MS < prevClient) {
    throw new DriverTripLocationError(
      409,
      'LOCATION_OUTDATED',
      'Outdated GPS sample rejected; a newer location is already stored.'
    );
  }
}

/**
 * Publishes a location update. Behaviour is unchanged; a rejection that looks like spoofing is also
 * recorded (best effort) as an Elite Shield signal. Recording never alters the response.
 */
export async function publishDriverTripLocation(
  driverUid: string,
  tripId: string,
  ping: DriverLocationPing
) {
  try {
    return await publishDriverTripLocationInner(driverUid, tripId, ping);
  } catch (error) {
    if (error instanceof DriverTripLocationError) {
      void recordGpsIntegrityEvent({ driverUid, tripId, code: error.code });
    }
    throw error;
  }
}

async function publishDriverTripLocationInner(
  driverUid: string,
  tripId: string,
  ping: DriverLocationPing
) {
  const validated = validateLocationPing(ping);
  const tripRef = db.collection('trips').doc(tripId);

  // Transactional write — concurrent pings serialize; outdated samples rejected against latest.
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(tripRef);
    if (!snap.exists) {
      throw new DriverTripLocationError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
    }
    const data = snap.data() || {};
    if (data.driverUid !== driverUid) {
      throw new DriverTripLocationError(403, 'NOT_ASSIGNED', 'You are not the assigned driver for this trip.');
    }
    if (!ACTIVE.has(String(data.status || ''))) {
      throw new DriverTripLocationError(
        409,
        'TRIP_NOT_ACTIVE',
        'Live location is only accepted for ACCEPTED, ARRIVED or IN_PROGRESS trips.'
      );
    }
    assertNotOutdatedSample(data.driverLocation, validated);
    const server = data.driverLocationServer;
    assertNoTeleportJump(
      server && typeof server.receivedAt === 'number'
        ? { latitude: server.latitude, longitude: server.longitude, updatedAt: server.receivedAt }
        : data.driverLocation,
      validated
    );

    const driverLocation: Record<string, number> = {
      latitude: validated.latitude,
      longitude: validated.longitude,
      heading: validated.heading,
      speed: validated.speed,
      accuracy: validated.accuracy,
      clientTimestampMs: validated.clientTimestampMs,
      updatedAt: validated.updatedAt
    };
    if (validated.sequence !== undefined) {
      driverLocation.sequence = validated.sequence;
    }

    tx.update(tripRef, {
      driverLocation,
      // Do not bump trip.updatedAt for GPS — preserves stuck-trip status timestamps.
      driverLocationUpdatedAt: validated.updatedAt,
      // Client rules cannot write this field; arrival verification reads only this copy.
      driverLocationServer: {
        latitude: validated.latitude,
        longitude: validated.longitude,
        accuracy: validated.accuracy,
        clientTimestampMs: validated.clientTimestampMs,
        receivedAt: validated.updatedAt,
      },
    });

    return {
      ok: true,
      tripId,
      status: data.status,
      driverLocation,
      locationStatus: 'LOCATION_FRESH' as const,
    };
  });
}

export async function clearDriverTripLocation(tripId: string) {
  await db.collection('trips').doc(tripId).update({
    driverLocation: FieldValue.delete(),
    updatedAt: Date.now()
  });
}
