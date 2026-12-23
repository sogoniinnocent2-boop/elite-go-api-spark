import crypto from 'crypto';
import { db } from '../config/firebase';
import { scanAll } from './firestoreScan';
import { isCategoryEligible } from './dispatchEligibility';
import {
  checkEliteDriverOnlineEligibility,
  forceOfflineIfIneligible,
} from './driverOnlineEligibility';
import {
  isFreshLocationUpdatedAt,
  isValidLatLng,
  resolveMatchingGps,
} from './driverPortalService';
import { TRIP_REQUEST_NOTIFY_RADIUS_KM } from './notificationService';
import { dispatchRadiusKm } from './dispatchRadius';

/**
 * Privacy-preserving nearby eligible driver supply for passenger Ride Now maps.
 * Never returns uid, name, phone, plate, photo or exact personal address.
 * Coordinates come only from authentic heartbeat GPS — never invented.
 */

export const NEARBY_DRIVERS_DEFAULT_RADIUS_KM = TRIP_REQUEST_NOTIFY_RADIUS_KM;
export const NEARBY_DRIVERS_MAX_RADIUS_KM = 120;
export const NEARBY_DRIVERS_MAX_RESULTS = 25;
export const NEARBY_DRIVERS_CACHE_HINT_MS = 12_000;

export interface NearbyDriverPoint {
  /** Stable anonymous id for marker identity — not a Firebase uid. */
  idHash: string;
  latitude: number;
  longitude: number;
  headingDegrees: number | null;
  updatedAt: number;
  distanceKm: number;
  accuracyMeters: number | null;
}

export interface NearbyDriversResult {
  drivers: NearbyDriverPoint[];
  count: number;
  radiusKm: number;
  searchedAt: number;
  note: string;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function anonymizeDriverId(uid: string): string {
  return crypto.createHash('sha256').update(`nearby-v1:${uid}`).digest('hex').slice(0, 16);
}

/** Real device GPS only — never pilot `matchingLocation` / hub coords. */
export function resolveDriverCoords(data: Record<string, any>): {
  latitude: number;
  longitude: number;
  updatedAt: number;
  headingDegrees: number | null;
  accuracyMeters: number | null;
} | null {
  const gps = resolveMatchingGps(
    data.lastKnownLocation as { latitude?: number; longitude?: number; updatedAt?: number } | undefined,
    undefined
  );
  if (!gps.ok) {
    // Fall back to legacy location fields only when they carry a fresh updatedAt.
    const loc = (data.location || data.currentLocation || data.workSession?.location) as
      | { latitude?: number; longitude?: number; updatedAt?: number; heading?: number; headingDegrees?: number; accuracyMeters?: number }
      | undefined;
    const lat = Number(loc?.latitude);
    const lng = Number(loc?.longitude);
    if (!isValidLatLng(lat, lng) || !isFreshLocationUpdatedAt(loc?.updatedAt)) return null;
    const headingRaw = loc?.headingDegrees ?? loc?.heading;
    const heading =
      typeof headingRaw === 'number' && Number.isFinite(headingRaw) ? ((headingRaw % 360) + 360) % 360 : null;
    return {
      latitude: lat,
      longitude: lng,
      updatedAt: Number(loc!.updatedAt),
      headingDegrees: heading,
      accuracyMeters:
        typeof loc?.accuracyMeters === 'number' && Number.isFinite(loc.accuracyMeters)
          ? loc.accuracyMeters
          : null,
    };
  }
  const last = data.lastKnownLocation as {
    updatedAt?: number;
    headingDegrees?: number;
    heading?: number;
    accuracyMeters?: number;
  };
  const headingRaw = last?.headingDegrees ?? last?.heading;
  const heading =
    typeof headingRaw === 'number' && Number.isFinite(headingRaw) ? ((headingRaw % 360) + 360) % 360 : null;
  return {
    latitude: gps.latitude,
    longitude: gps.longitude,
    updatedAt: Number(last?.updatedAt) || Date.now(),
    headingDegrees: heading,
    accuracyMeters:
      typeof last?.accuracyMeters === 'number' && Number.isFinite(last.accuracyMeters)
        ? last.accuracyMeters
        : null,
  };
}

/**
 * Server-authoritative nearby eligible drivers near a passenger pickup.
 * Offline, busy (active trip), suspended, unapproved or stale-GPS drivers are excluded.
 */
export async function listNearbyEligibleDrivers(input: {
  latitude: number;
  longitude: number;
  radiusKm?: number;
  category?: string | null;
  now?: number;
}): Promise<NearbyDriversResult> {
  const now = input.now ?? Date.now();
  if (!isValidLatLng(input.latitude, input.longitude)) {
    throw Object.assign(new Error('Valid latitude and longitude are required.'), { status: 400 });
  }

  const requestedRadius = Number(input.radiusKm);
  const baseRadius = Number.isFinite(requestedRadius) && requestedRadius > 0
    ? requestedRadius
    : NEARBY_DRIVERS_DEFAULT_RADIUS_KM;
  const radiusKm = dispatchRadiusKm({
    pickupRadiusKm: Math.min(baseRadius, NEARBY_DRIVERS_MAX_RADIUS_KM),
    categoryId: input.category ?? undefined,
  });

  const driversSnap = await db
    .collection('users')
    .where('role', '==', 'DRIVER')
    .where('isOnline', '==', true)
    .where('verificationStatus', '==', 'APPROVED')
    .get();

  // Drivers already on an active trip must not appear as available supply.
  const activeStatuses = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'];
  const busyUids = new Set<string>();
  for (const status of activeStatuses) {
    await scanAll(
      db.collection('trips').where('status', '==', status).select('driverUid'),
      (doc) => {
        const uid = String(doc.data().driverUid || '');
        if (uid) busyUids.add(uid);
      },
      { label: 'nearby-busy-drivers' }
    );
  }

  const points: NearbyDriverPoint[] = [];
  for (const doc of driversSnap.docs) {
    if (busyUids.has(doc.id)) continue;
    const data = doc.data() || {};
    {
      const standing = String(data.accountStatus || data.status || 'ACTIVE').toUpperCase();
      if (['SUSPENDED', 'RESTRICTED', 'DISABLED', 'UNDER_REVIEW'].includes(standing)) {
        await forceOfflineIfIneligible(
          doc.id,
          {
            eligible: false,
            reasons: [
              {
                requirement: 'ACCOUNT',
                code: `ACCOUNT_${standing}`,
                status: standing,
                message: 'Account standing blocks dispatch.',
              },
            ],
            checkedAt: now,
          },
          data
        );
        continue;
      }
    }
    if (!isCategoryEligible(data, input.category)) continue;

    const coords = resolveDriverCoords(data);
    if (!coords) continue;

    const distanceKm = haversineKm(input.latitude, input.longitude, coords.latitude, coords.longitude);
    if (distanceKm > radiusKm) continue;

    // Full check includes Identity Shield PENDING — soft evaluateEliteDriverEligibility missed it.
    const eligibility = await checkEliteDriverOnlineEligibility(doc.id, data);
    if (!eligibility.eligible) {
      await forceOfflineIfIneligible(doc.id, eligibility, data);
      continue;
    }

    points.push({
      idHash: anonymizeDriverId(doc.id),
      latitude: coords.latitude,
      longitude: coords.longitude,
      headingDegrees: coords.headingDegrees,
      updatedAt: coords.updatedAt,
      distanceKm: Math.round(distanceKm * 100) / 100,
      accuracyMeters: coords.accuracyMeters,
    });
  }

  points.sort((a, b) => a.distanceKm - b.distanceKm);
  const drivers = points.slice(0, NEARBY_DRIVERS_MAX_RESULTS);

  return {
    drivers,
    count: drivers.length,
    radiusKm,
    searchedAt: now,
    note:
      drivers.length === 0
        ? 'No eligible online drivers with a fresh GPS fix were found in range. Markers never invent vehicles.'
        : 'Eligible online drivers with fresh GPS only. Presence does not guarantee acceptance.',
  };
}

export interface NearbyCategorySupply {
  availableDrivers: number;
  nearestKm: number | null;
}

/**
 * One online-driver scan, then per-category eligibility counts for Ride Now pickup estimates.
 * Does not return driver identities or exact coordinates.
 */
export async function nearbySupplyByCategory(input: {
  latitude: number;
  longitude: number;
  categoryIds: string[];
  radiusKm?: number;
  now?: number;
}): Promise<Record<string, NearbyCategorySupply>> {
  const now = input.now ?? Date.now();
  const empty: NearbyCategorySupply = { availableDrivers: 0, nearestKm: null };
  const out: Record<string, NearbyCategorySupply> = {};
  for (const id of input.categoryIds) out[id] = { ...empty };

  if (!isValidLatLng(input.latitude, input.longitude) || !input.categoryIds.length) return out;

  const requestedRadius = Number(input.radiusKm);
  const baseRadius =
    Number.isFinite(requestedRadius) && requestedRadius > 0
      ? requestedRadius
      : NEARBY_DRIVERS_DEFAULT_RADIUS_KM;
  const maxRadius = Math.min(baseRadius, NEARBY_DRIVERS_MAX_RADIUS_KM);

  const driversSnap = await db
    .collection('users')
    .where('role', '==', 'DRIVER')
    .where('isOnline', '==', true)
    .where('verificationStatus', '==', 'APPROVED')
    .get();

  const activeStatuses = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'];
  const busyUids = new Set<string>();
  for (const status of activeStatuses) {
    const snap = await db.collection('trips').where('status', '==', status).limit(200).get();
    for (const doc of snap.docs) {
      const uid = String(doc.data().driverUid || '');
      if (uid) busyUids.add(uid);
    }
  }

  type Candidate = { data: Record<string, any>; distanceKm: number; uid: string };
  const candidates: Candidate[] = [];
  for (const doc of driversSnap.docs) {
    if (busyUids.has(doc.id)) continue;
    const data = doc.data() || {};
    {
      const standing = String(data.accountStatus || data.status || 'ACTIVE').toUpperCase();
      if (['SUSPENDED', 'RESTRICTED', 'DISABLED', 'UNDER_REVIEW'].includes(standing)) {
        await forceOfflineIfIneligible(
          doc.id,
          {
            eligible: false,
            reasons: [
              {
                requirement: 'ACCOUNT',
                code: `ACCOUNT_${standing}`,
                status: standing,
                message: 'Account standing blocks dispatch.',
              },
            ],
            checkedAt: now,
          },
          data
        );
        continue;
      }
    }
    const coords = resolveDriverCoords(data);
    if (!coords) continue;
    const distanceKm = haversineKm(input.latitude, input.longitude, coords.latitude, coords.longitude);
    if (distanceKm > maxRadius) continue;
    const eligibility = await checkEliteDriverOnlineEligibility(doc.id, data);
    if (!eligibility.eligible) {
      await forceOfflineIfIneligible(doc.id, eligibility, data);
      continue;
    }
    candidates.push({ data, distanceKm, uid: doc.id });
  }

  for (const categoryId of input.categoryIds) {
    const radiusKm = dispatchRadiusKm({
      pickupRadiusKm: maxRadius,
      categoryId,
    });
    let availableDrivers = 0;
    let nearestKm: number | null = null;
    for (const c of candidates) {
      if (c.distanceKm > radiusKm) continue;
      if (!isCategoryEligible(c.data, categoryId)) continue;
      availableDrivers += 1;
      if (nearestKm == null || c.distanceKm < nearestKm) nearestKm = Math.round(c.distanceKm * 100) / 100;
    }
    out[categoryId] = { availableDrivers, nearestKm };
  }
  return out;
}
