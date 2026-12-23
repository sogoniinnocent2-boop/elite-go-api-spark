/**
 * Elite Go — Driver Portal Service
 * Preferences, matching radius, earnings summaries, referrals, campaigns,
 * performance, demand, goals, announcements, support tickets.
 * All money figures come from the Stage 6 ledger — never client-calculated rewards.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { Query } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { parsePageRequest, readPage, toPaged, type PageRequest, type Paged } from './adminPagination';
import { dispatchRadiusKm } from './dispatchRadius';
import { getDriverBalance, getDriverTransactions } from './ledgerService';
import { isExcludedFromBusinessReporting } from './ledgerReporting';
import { tripDisplayReference } from './tripReference';

// ─── Constants ────────────────────────────────────────────────────────────────

export const SUPPORTED_TRIP_CATEGORIES = ['LOCAL', 'CITY_TO_CITY'] as const;
export type TripCategory = (typeof SUPPORTED_TRIP_CATEGORIES)[number];
export const ALLOWED_PICKUP_RADII_KM = [5, 10, 15, 20, 30] as const;
export type PickupRadiusKm = (typeof ALLOWED_PICKUP_RADII_KM)[number];

export interface DriverWorkPreferences {
  tripCategories: TripCategory[];
  pickupRadiusKm: PickupRadiusKm;
  /** Clarifies UX: radius is pickup distance, not trip distance */
  radiusMeaning: 'PICKUP_DISTANCE_KM';
  updatedAt: number;
}

export const DEFAULT_PREFERENCES: DriverWorkPreferences = {
  tripCategories: ['LOCAL', 'CITY_TO_CITY'],
  pickupRadiusKm: 10,
  radiusMeaning: 'PICKUP_DISTANCE_KM',
  updatedAt: 0,
};

// ─── Geo ──────────────────────────────────────────────────────────────────────

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Trip length ≥ 40 km is treated as CITY_TO_CITY when rideCategory is absent. */
export function inferTripCategory(distanceKm: number | null | undefined): TripCategory {
  if (distanceKm != null && distanceKm >= 40) return 'CITY_TO_CITY';
  return 'LOCAL';
}

export function referralCodeFromUid(uid: string): string {
  const hash = crypto.createHash('sha256').update(`ref:${uid}`).digest('hex').slice(0, 8).toUpperCase();
  return `EG-${hash}`;
}

/** Minimum request count in a ~1.1 km grid cell before demand is shown. */
export const DEMAND_SUFFICIENT_MIN_REQUESTS = 2;

export interface DemandAreaBucket {
  label: string;
  requestCount: number;
  latitude: number;
  longitude: number;
}

/**
 * Keep only grid cells with enough recent requests, rank by volume, cap at 8.
 * Documents the sufficient-data threshold used by getDemandSummary.
 */
export function selectSufficientDemandAreas(
  areas: DemandAreaBucket[],
  minRequests = DEMAND_SUFFICIENT_MIN_REQUESTS,
  limit = 8
): DemandAreaBucket[] {
  return areas
    .filter((a) => a.requestCount >= minRequests)
    .sort((a, b) => b.requestCount - a.requestCount)
    .slice(0, limit);
}

/**
 * Validate / normalize preference updates without touching Firestore.
 * Throws when radius is invalid or no supported categories remain.
 */
export function normalizePreferenceUpdate(input: {
  tripCategories?: string[];
  pickupRadiusKm?: number;
}): DriverWorkPreferences {
  const nextCats = (input.tripCategories ?? DEFAULT_PREFERENCES.tripCategories).filter((c) =>
    (SUPPORTED_TRIP_CATEGORIES as readonly string[]).includes(c)
  ) as TripCategory[];
  if (!nextCats.length) throw new Error('At least one supported trip category is required.');
  if (input.pickupRadiusKm != null && !(ALLOWED_PICKUP_RADII_KM as readonly number[]).includes(input.pickupRadiusKm)) {
    throw new Error(`pickupRadiusKm must be one of: ${ALLOWED_PICKUP_RADII_KM.join(', ')}`);
  }
  return {
    tripCategories: nextCats,
    pickupRadiusKm: (input.pickupRadiusKm as PickupRadiusKm) ?? DEFAULT_PREFERENCES.pickupRadiusKm,
    radiusMeaning: 'PICKUP_DISTANCE_KM',
    updatedAt: Date.now(),
  };
}

// ─── Preferences ──────────────────────────────────────────────────────────────

export async function getDriverPreferences(driverUid: string): Promise<DriverWorkPreferences> {
  const snap = await db.collection('users').doc(driverUid).get();
  const prefs = snap.data()?.workPreferences as Partial<DriverWorkPreferences> | undefined;
  if (!prefs) return { ...DEFAULT_PREFERENCES, updatedAt: 0 };
  const cats = Array.isArray(prefs.tripCategories)
    ? prefs.tripCategories.filter((c): c is TripCategory =>
        (SUPPORTED_TRIP_CATEGORIES as readonly string[]).includes(c)
      )
    : DEFAULT_PREFERENCES.tripCategories;
  const radius = (ALLOWED_PICKUP_RADII_KM as readonly number[]).includes(prefs.pickupRadiusKm as number)
    ? (prefs.pickupRadiusKm as PickupRadiusKm)
    : DEFAULT_PREFERENCES.pickupRadiusKm;
  return {
    tripCategories: cats.length ? cats : [...DEFAULT_PREFERENCES.tripCategories],
    pickupRadiusKm: radius,
    radiusMeaning: 'PICKUP_DISTANCE_KM',
    updatedAt: prefs.updatedAt ?? 0,
  };
}

export async function updateDriverPreferences(
  driverUid: string,
  input: { tripCategories?: string[]; pickupRadiusKm?: number }
): Promise<DriverWorkPreferences> {
  const prefs = normalizePreferenceUpdate(input);
  await db.collection('users').doc(driverUid).set({ workPreferences: prefs }, { merge: true });
  return prefs;
}

/** Matching refuses heartbeats / locations older than this (ms). */
export const MAX_MATCHING_LOCATION_AGE_MS = 120_000;

/**
 * Phones and the API host routinely disagree by a few hundred ms to a few seconds.
 * Rejecting `age < 0` (client slightly ahead) caused false "Stale GPS fix rejected"
 * while live trip GPS was still publishing successfully.
 */
export const MAX_LOCATION_CLOCK_SKEW_MS = 15_000;

export function isValidLatLng(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

export function isFreshLocationUpdatedAt(
  updatedAt: number | null | undefined,
  now = Date.now(),
  maxAgeMs = MAX_MATCHING_LOCATION_AGE_MS,
  maxSkewMs = MAX_LOCATION_CLOCK_SKEW_MS
): boolean {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  const age = now - updatedAt;
  // Client ahead of server (negative age) is OK within skew; truly old fixes are not.
  if (age < -maxSkewMs) return false;
  if (age > maxAgeMs) return false;
  return true;
}

/**
 * Persist the exact field consumed by [getMatchedOffers]: users.lastKnownLocation.
 * Never falls back to seeded currentLat/currentLng.
 *
 * Authoritative freshness for matching is the server accept time (`updatedAt` /
 * `receivedAt` = now), not the device wall clock. The client timestamp is only used
 * to reject genuinely old samples.
 */
export async function updateDriverHeartbeatLocation(
  driverUid: string,
  lat: number,
  lng: number,
  options?: {
    locationUpdatedAt?: number;
    accuracyMeters?: number;
    headingDegrees?: number;
    speedMps?: number;
    now?: number;
    /** Pilot / corridor matching pin — stored separately from lastKnownLocation (real GPS). */
    matchingLatitude?: number | null;
    matchingLongitude?: number | null;
  }
): Promise<void> {
  if (!isValidLatLng(lat, lng)) throw new Error('Invalid coordinates.');
  const now = options?.now ?? Date.now();
  const clientUpdatedAt =
    typeof options?.locationUpdatedAt === 'number' && Number.isFinite(options.locationUpdatedAt)
      ? options.locationUpdatedAt
      : now;
  if (!isFreshLocationUpdatedAt(clientUpdatedAt, now)) {
    throw new Error('Stale GPS fix rejected.');
  }
  if (
    typeof options?.accuracyMeters === 'number' &&
    Number.isFinite(options.accuracyMeters) &&
    (options.accuracyMeters <= 0 || options.accuracyMeters > 100)
  ) {
    throw new Error('GPS accuracy too low for matching.');
  }
  const heading =
    typeof options?.headingDegrees === 'number' && Number.isFinite(options.headingDegrees)
      ? ((options.headingDegrees % 360) + 360) % 360
      : null;
  const speedMps =
    typeof options?.speedMps === 'number' && Number.isFinite(options.speedMps) && options.speedMps >= 0
      ? Math.min(options.speedMps, 70)
      : null;
  const payload: Record<string, unknown> = {
    lastKnownLocation: {
      latitude: lat,
      longitude: lng,
      // Server accept time — matching / stale detection must not depend on device clock.
      updatedAt: now,
      clientUpdatedAt,
      accuracyMeters:
        typeof options?.accuracyMeters === 'number' && Number.isFinite(options.accuracyMeters)
          ? options.accuracyMeters
          : null,
      headingDegrees: heading,
      speedMps,
      receivedAt: now,
    },
    lastHeartbeat: now,
  };

  const matchLat = options?.matchingLatitude;
  const matchLng = options?.matchingLongitude;
  if (matchLat === null && matchLng === null) {
    payload.matchingLocation = FieldValue.delete();
  } else if (typeof matchLat === 'number' && typeof matchLng === 'number' && isValidLatLng(matchLat, matchLng)) {
    // M18 — synthetic matching pins are EMULATOR_PILOT / explicit allowlist only.
    // Never let a production client fabricate a Sandton hub as the matching location.
    const { resolveEliteEnv, usingEmulatorHosts } = await import('../platform/eliteEnvironment');
    const eliteEnv = resolveEliteEnv();
    const pilotPinAllowed =
      eliteEnv === 'EMULATOR_PILOT' ||
      usingEmulatorHosts() ||
      String(process.env.ALLOW_PILOT_MATCHING_PIN || '').toLowerCase() === 'true';
    if (!pilotPinAllowed) {
      throw Object.assign(
        new Error('Matching pin coordinates are not permitted outside authorised pilot environments.'),
        { status: 403, code: 'MATCHING_PIN_FORBIDDEN' }
      );
    }
    payload.matchingLocation = {
      latitude: matchLat,
      longitude: matchLng,
      updatedAt: now,
      clientUpdatedAt,
      receivedAt: now,
      source: 'PILOT_MATCHING_PIN',
    };
  }

  await db.collection('users').doc(driverUid).set(payload, { merge: true });

  // One-shot "driver approaching" when within ~800m of pickup on an ACCEPTED trip.
  void maybeNotifyApproaching(driverUid, lat, lng).catch(() => {});
}

/** Avoid querying ACCEPTED trips on every GPS heartbeat (Spark read amplification). */
const approachingCheckAt = new Map<string, number>();
const APPROACHING_CHECK_MS = 45_000;

async function maybeNotifyApproaching(driverUid: string, lat: number, lng: number): Promise<void> {
  const last = approachingCheckAt.get(driverUid) ?? 0;
  if (Date.now() - last < APPROACHING_CHECK_MS) return;
  approachingCheckAt.set(driverUid, Date.now());
  const snap = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', '==', 'ACCEPTED')
    .limit(1)
    .get();
  if (snap.empty) return;
  const doc = snap.docs[0];
  const t = doc.data();
  if (t.approachingNotifiedAt) return;
  const plat = Number(t.pickupLocation?.latitude);
  const plng = Number(t.pickupLocation?.longitude);
  if (!Number.isFinite(plat) || !Number.isFinite(plng)) return;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(plat - lat);
  const dLon = toRad(plng - lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat)) * Math.cos(toRad(plat)) * Math.sin(dLon / 2) ** 2;
  const meters = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  if (meters > 800) return;
  await doc.ref.set({ approachingNotifiedAt: Date.now() }, { merge: true });
  const passengerUid = String(t.passengerUid || '');
  if (!passengerUid) return;
  const { notifyDriverApproaching } = await import('./notificationService');
  await notifyDriverApproaching(doc.id, passengerUid);
}

export type DriverLocationFix = {
  latitude?: number;
  longitude?: number;
  updatedAt?: number;
};

function resolveFreshGpsFromFix(
  fix: DriverLocationFix | undefined,
  now: number
): { ok: true; latitude: number; longitude: number } | { ok: false; matchingNote: string } {
  if (fix?.latitude == null || fix?.longitude == null) {
    return {
      ok: false,
      matchingNote:
        'Waiting for a recent GPS fix before matching. Pickup radius is measured from your location.',
    };
  }
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  if (!isValidLatLng(lat, lng)) {
    return {
      ok: false,
      matchingNote:
        'Waiting for a recent GPS fix before matching. Pickup radius is measured from your location.',
    };
  }
  if (!isFreshLocationUpdatedAt(fix.updatedAt, now)) {
    return {
      ok: false,
      matchingNote:
        'GPS fix is stale. Move outdoors or wait for a fresh location before matching resumes.',
    };
  }
  return { ok: true, latitude: lat, longitude: lng };
}

/**
 * Offer matching GPS — prefers fresh `matchingLocation` (pilot hub) when present, else real `lastKnownLocation`.
 * Nearby driver maps must not use this; they read `lastKnownLocation` only.
 */
export function resolveMatchingGps(
  lastKnownLocation: DriverLocationFix | undefined,
  matchingLocationOrNow?: DriverLocationFix | number,
  maybeNow?: number
): { ok: true; latitude: number; longitude: number } | { ok: false; matchingNote: string } {
  let matchingLocation: DriverLocationFix | undefined;
  let now: number;
  if (typeof matchingLocationOrNow === 'number') {
    matchingLocation = undefined;
    now = matchingLocationOrNow;
  } else {
    matchingLocation = matchingLocationOrNow;
    now = maybeNow ?? Date.now();
  }
  const fromMatching = resolveFreshGpsFromFix(matchingLocation, now);
  if (fromMatching.ok) return fromMatching;
  return resolveFreshGpsFromFix(lastKnownLocation, now);
}

// ─── Matching offers ──────────────────────────────────────────────────────────

export interface MatchedOffer {
  tripId: string;
  pickupAddress: string;
  destinationAddress: string;
  fareEstimate: number;
  fareEstimateCents: number | null;
  distanceKm: number | null;
  tripCategory: TripCategory;
  pickupDistanceKm: number;
  commissionRatePercent: number | null;
  createdAt: number;
  expiresAt: number | null;
  /** Per-driver offer window (DRIVER_OFFER_TTL_MS) — authoritative for countdown / accept. */
  offerExpiresAt: number | null;
  passengerCount: number;
  rideCategory: string | null;
  stopCount: number;
  destinationLatitude?: number | null;
  destinationLongitude?: number | null;
  bookingType?: string | null;
  rideProduct?: string | null;
  scheduledFor?: number | null;
  shareStatus?: string | null;
  seatsRequested?: number | null;
  seatsAllocated?: number | null;
  departureCity?: string | null;
  destinationCity?: string | null;
  luggageCount?: number | null;
  bookingReference?: string | null;
  serviceType?: string | null;
  assignmentStatus?: string | null;
  estimatedDurationMs?: number | null;
  hasPrimaryDriver?: boolean;
  hasBackupStandby?: boolean;
  /** Passenger-facing fare currency label — always ZAR in this market. */
  currency?: string | null;
  /** CASH | ELECTRONIC — never invent Card/PayShap as available. */
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  paymentProvider?: string | null;
  paymentSandbox?: boolean | null;
  paymentSandboxNote?: string | null;
  /** Safe public first name only — never phone or email. */
  passengerDisplayName?: string | null;
  /** Cash the driver should collect when paymentMethod=CASH (passenger payable after any promotion). */
  cashCollectZar?: number | null;
  /** Offer version the driver sees; sent back on accept so a changed offer is never accepted blindly. */
  offerVersion?: number;
}

export async function getMatchedOffers(driverUid: string): Promise<{
  offers: MatchedOffer[];
  preferences: DriverWorkPreferences;
  matchingNote: string;
  onlineEligibility?: import('./driverOnlineEligibility').OnlineEligibility;
}> {
  // Scheduled rides are promoted by the lease-protected scheduler in server.ts,
  // avoiding global collection mutations and cross-instance contention on every offer poll.

  const userSnap = await db.collection('users').doc(driverUid).get();
  if (!userSnap.exists) throw new Error('Driver not found.');
  const user = userSnap.data()!;
  if (user.role !== 'DRIVER' || user.verificationStatus !== 'APPROVED') {
    throw new Error('Driver is not approved for matching.');
  }
  if (user.isOnline !== true) {
    return {
      offers: [],
      preferences: await getDriverPreferences(driverUid),
      matchingNote: 'You are offline. Go online to receive matching trip offers.',
    };
  }
  const { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } = await import('./driverOnlineEligibility');
  const eligibility = await checkEliteDriverOnlineEligibility(driverUid, user);
  if (!eligibility.eligible) {
    await forceOfflineIfIneligible(driverUid, eligibility, user);
    return {
      offers: [],
      preferences: await getDriverPreferences(driverUid),
      matchingNote: `You were taken offline: ${eligibility.reasons[0]?.message ?? 'a requirement is not met.'}`,
      onlineEligibility: eligibility,
    };
  }

  const prefs = await getDriverPreferences(driverUid);
  const nowForGps = Date.now();
  const gps = resolveMatchingGps(
    user.lastKnownLocation as DriverLocationFix | undefined,
    user.matchingLocation as DriverLocationFix | undefined,
    nowForGps
  );
  if (!gps.ok) {
    return {
      offers: [],
      preferences: prefs,
      matchingNote: gps.matchingNote,
    };
  }
  const loc = { latitude: gps.latitude, longitude: gps.longitude };

  const now = Date.now();
  // Newest requests first (index: status ASC, createdAt DESC). Fall back without orderBy when the
  // composite index is still building / missing on Spark staging — sort in memory so offers work.
  const requestedSnap = await db
    .collection('trips')
    .where('status', '==', 'REQUESTED')
    .orderBy('createdAt', 'desc')
    .limit(150)
    .get()
    .catch(async (err: unknown) => {
      const msg = String((err as { message?: string })?.message || err);
      if (!/requires an index|FAILED_PRECONDITION/i.test(msg)) throw err;
      const snap = await db.collection('trips').where('status', '==', 'REQUESTED').limit(200).get();
      const docs = [...snap.docs].sort(
        (a, b) => Number(b.data().createdAt || 0) - Number(a.data().createdAt || 0)
      );
      return { docs: docs.slice(0, 150), empty: docs.length === 0 } as FirebaseFirestore.QuerySnapshot;
    });
  // Soonest upcoming scheduled rides first (index: status ASC, scheduledFor ASC).
  const scheduledSnap = await db
    .collection('trips')
    .where('status', '==', 'SCHEDULED')
    .where('scheduledFor', '>=', now - 60 * 60 * 1000)
    .orderBy('scheduledFor', 'asc')
    .limit(50)
    .get()
    .catch(async (err: unknown) => {
      const msg = String((err as { message?: string })?.message || err);
      if (!/requires an index|FAILED_PRECONDITION/i.test(msg)) throw err;
      const snap = await db.collection('trips').where('status', '==', 'SCHEDULED').limit(100).get();
      const docs = snap.docs
        .filter((d) => Number(d.data().scheduledFor || 0) >= now - 60 * 60 * 1000)
        .sort((a, b) => Number(a.data().scheduledFor || 0) - Number(b.data().scheduledFor || 0));
      return { docs: docs.slice(0, 50), empty: docs.length === 0 } as FirebaseFirestore.QuerySnapshot;
    });
  const candidateDocs = [...requestedSnap.docs, ...scheduledSnap.docs];

  // Rejection lookup: getAll only for candidate trip IDs under THIS driverUid —
  // never full rejectedTrips history, never another driver's private subcollection.
  const {
    candidateTripIdsForRejectionLookup,
    rejectedIdSetFromSnapshots,
  } = await import('./rejectedTripsBounds');
  const rejectionLookupIds = candidateTripIdsForRejectionLookup(candidateDocs.map((d) => d.id));
  let rejectedIds = new Set<string>();
  if (rejectionLookupIds.length > 0) {
    const rejRefs = rejectionLookupIds.map((id) =>
      db.collection('users').doc(driverUid).collection('rejectedTrips').doc(id)
    );
    const rejSnaps = await db.getAll(...rejRefs);
    rejectedIds = rejectedIdSetFromSnapshots(rejSnaps);
  }

  const offers: MatchedOffer[] = [];
  for (const doc of candidateDocs) {
    if (rejectedIds.has(doc.id)) continue;
    const t = doc.data();
    if (t.driverUid) continue;
    const isScheduledOpen = t.status === 'SCHEDULED';
    const expiresAt = typeof t.expiresAt === 'number' ? t.expiresAt : null;
    const createdAt = typeof t.createdAt === 'number' ? t.createdAt : 0;
    const scheduledFor = typeof t.scheduledFor === 'number' ? t.scheduledFor : null;
    if (!isScheduledOpen) {
      if (expiresAt != null && now >= expiresAt) continue;
      if (expiresAt == null && createdAt > 0 && now >= createdAt + 5 * 60 * 1000) continue;
    } else {
      // Upcoming scheduled bookings — show up to 48h ahead for early accept.
      if (scheduledFor == null || scheduledFor < now - 60 * 60 * 1000) continue;
      if (scheduledFor > now + 48 * 60 * 60 * 1000) continue;
    }

    const pickup = t.pickupLocation ?? {};
    const plat = Number(pickup.latitude);
    const plng = Number(pickup.longitude);
    if (!Number.isFinite(plat) || !Number.isFinite(plng)) continue;

    const pickupDistanceKm = haversineKm(loc.latitude!, loc.longitude!, plat, plng);
    // Explicit product only — long Ride Now stays STANDARD with tripCategory CITY_TO_CITY.
    const rideProduct =
      t.rideProduct === 'SHARE' || t.rideProduct === 'CITY_TO_CITY' || t.rideProduct === 'STANDARD'
        ? t.rideProduct
        : 'STANDARD';
    const distanceKm = typeof t.distanceKm === 'number' ? t.distanceKm : null;
    const category: TripCategory =
      (t.tripCategory === 'CITY_TO_CITY' || t.tripCategory === 'LOCAL'
        ? t.tripCategory
        : t.rideCategory === 'CITY_TO_CITY' || t.rideCategory === 'LOCAL'
          ? t.rideCategory
          : inferTripCategory(distanceKm)) as TripCategory;
    const radiusLimit = dispatchRadiusKm({
      pickupRadiusKm: prefs.pickupRadiusKm,
      categoryId: String(t.rideCategory || ''),
      rideProduct,
      tripCategory: category,
      distanceKm,
      scheduledOpen: isScheduledOpen,
    });
    if (pickupDistanceKm > radiusLimit) continue;

    // Default prefs include LOCAL + CITY_TO_CITY so long Ride Now (STANDARD + tripCategory CITY_TO_CITY) is offered.
    // Dedicated City to City product keeps the legacy permissive check.
    if (rideProduct === 'CITY_TO_CITY') {
      if (!prefs.tripCategories.includes('CITY_TO_CITY') && !prefs.tripCategories.includes('LOCAL')) {
        continue;
      }
    } else if (!prefs.tripCategories.includes(category)) {
      continue;
    }

    // Destination mode: when enabled, only offers ending near the driver's target
    const destMode = user.destinationMode as
      | { enabled?: boolean; latitude?: number; longitude?: number; radiusKm?: number }
      | undefined;
    if (destMode?.enabled === true && typeof destMode.latitude === 'number' && typeof destMode.longitude === 'number') {
      const drop = t.destination ?? {};
      const dlat = Number(drop.latitude);
      const dlng = Number(drop.longitude);
      if (!Number.isFinite(dlat) || !Number.isFinite(dlng)) continue;
      const towardKm = haversineKm(dlat, dlng, destMode.latitude, destMode.longitude);
      const radiusKm = Math.min(30, Math.max(5, Number(destMode.radiusKm) || 15));
      if (towardKm > radiusKm) continue;
    }

    const stops = Array.isArray(t.stops) ? t.stops : [];
    const serviceType =
      rideProduct === 'SHARE'
        ? 'SHARE'
        : rideProduct === 'CITY_TO_CITY'
          ? 'CITY_TO_CITY'
          : isScheduledOpen || t.bookingType === 'SCHEDULED'
            ? 'SCHEDULED'
            : 'STANDARD';
    const fareEstimate =
      typeof t.shareFareEstimateZar === 'number'
        ? t.shareFareEstimateZar
        : typeof t.fareEstimate === 'number'
          ? t.fareEstimate
          : 0;
    // Elite Pay (TOKENS) is settled electronically to the driver in ZAR — never shown as cash.
    const paymentMethod =
      t.paymentMethod === 'CASH'
        ? 'CASH'
        : t.paymentMethod === 'ELECTRONIC' || t.paymentMethod === 'TOKENS'
          ? 'ELECTRONIC'
          : 'CASH';
    offers.push({
      tripId: doc.id,
      pickupAddress: String(pickup.address ?? ''),
      destinationAddress: String(t.destination?.address ?? ''),
      fareEstimate,
      fareEstimateCents: typeof t.fareEstimateCents === 'number' ? t.fareEstimateCents : null,
      distanceKm,
      tripCategory: category,
      pickupDistanceKm: Math.round(pickupDistanceKm * 10) / 10,
      commissionRatePercent:
        typeof t.commissionRatePercent === 'number' ? t.commissionRatePercent : null,
      createdAt,
      expiresAt,
      offerExpiresAt: null,
      passengerCount:
        typeof t.passengerCount === 'number' && t.passengerCount > 0 ? Math.floor(t.passengerCount) : 1,
      rideCategory: typeof t.rideCategory === 'string' ? t.rideCategory : null,
      stopCount: stops.length,
      destinationLatitude: Number.isFinite(Number(t.destination?.latitude))
        ? Number(t.destination.latitude)
        : null,
      destinationLongitude: Number.isFinite(Number(t.destination?.longitude))
        ? Number(t.destination.longitude)
        : null,
      bookingType: typeof t.bookingType === 'string' ? t.bookingType : null,
      rideProduct,
      scheduledFor,
      shareStatus: typeof t.shareStatus === 'string' ? t.shareStatus : null,
      seatsRequested: typeof t.seatsRequested === 'number' ? t.seatsRequested : null,
      seatsAllocated: typeof t.seatsAllocated === 'number' ? t.seatsAllocated : null,
      departureCity: typeof t.departureCity === 'string' ? t.departureCity : null,
      destinationCity: typeof t.destinationCity === 'string' ? t.destinationCity : null,
      luggageCount: typeof t.luggageCount === 'number' ? t.luggageCount : null,
      bookingReference: tripDisplayReference(t.bookingReference, doc.id),
      serviceType,
      assignmentStatus: typeof t.assignmentStatus === 'string' ? t.assignmentStatus : null,
      estimatedDurationMs: typeof t.estimatedDurationMs === 'number' ? t.estimatedDurationMs : null,
      hasPrimaryDriver: !!t.driverUid,
      // Never expose backupDriverUid to offer clients as "your driver"
      hasBackupStandby: t.backupStatus === 'STANDBY' && !!t.backupDriverUid,
      currency: 'ZAR',
      paymentMethod,
      paymentStatus: typeof t.paymentStatus === 'string' ? t.paymentStatus : 'UNPAID',
      paymentProvider:
        t.paymentProvider === 'PAYSHAP' || t.paymentProvider === 'CARD' ? t.paymentProvider : null,
      paymentSandbox: t.paymentSandbox === true,
      paymentSandboxNote:
        typeof t.paymentSandboxNote === 'string'
          ? t.paymentSandboxNote
          : t.paymentSandbox === true
            ? 'TEST/SANDBOX payment path — not a real charge.'
            : null,
      // Filled after batch user lookup — never phone/email.
      passengerDisplayName: null,
      // A promotion lowers what the passenger hands over; Elite Go reimburses the driver the difference.
      cashCollectZar:
        paymentMethod === 'CASH'
          ? Number.isInteger(t.passengerPayableCents)
            ? t.passengerPayableCents / 100
            : fareEstimate
          : null,
      offerVersion: typeof t.offerVersion === 'number' ? t.offerVersion : 1,
      // Internal only for name hydration (stripped before response if needed — kept null-safe).
      ...(typeof t.passengerUid === 'string' ? { passengerUid: t.passengerUid } : {}),
    } as MatchedOffer & { passengerUid?: string });
  }

  // Batch-safe public passenger names for informed accept decisions.
  const paxIds = [
    ...new Set(
      offers
        .map((o) => (o as MatchedOffer & { passengerUid?: string }).passengerUid)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ];
  if (paxIds.length > 0) {
    const nameByUid = new Map<string, string>();
    await Promise.all(
      paxIds.map(async (uid) => {
        const snap = await db.collection('users').doc(uid).get();
        if (!snap.exists) return;
        const u = snap.data() || {};
        const first =
          (typeof u.firstName === 'string' && u.firstName.trim()) ||
          (typeof u.fullName === 'string' && u.fullName.trim().split(/\s+/)[0]) ||
          (typeof u.displayName === 'string' && u.displayName.trim().split(/\s+/)[0]) ||
          'Passenger';
        nameByUid.set(uid, first);
      })
    );
    for (const o of offers) {
      const uid = (o as MatchedOffer & { passengerUid?: string }).passengerUid;
      if (uid && nameByUid.has(uid)) {
        o.passengerDisplayName = nameByUid.get(uid)!;
      }
      delete (o as MatchedOffer & { passengerUid?: string }).passengerUid;
    }
  }

  // Female Only / XL: same fail-closed rule as notifications and accept.
  // Gender is never inferred — femaleOnlyEligible is an admin-set flag.
  const { isCategoryEligible } = await import('./dispatchEligibility');
  const filteredOffers = offers.filter((o) => isCategoryEligible(user, o.rideCategory));
  offers.length = 0;
  offers.push(...filteredOffers);

  // Primary: closer pickup. Soft bump: priority > faster float ahead of equal-distance
  // standard offers. Safe: does not invent ETA, does not skip radius/GPS eligibility.
  const categoryRank = (cat: string | null | undefined) => {
    const c = (cat || '').toLowerCase();
    if (c === 'priority') return 0;
    if (c === 'faster') return 1;
    return 2;
  };
  offers.sort((a, b) => {
    const distDelta = a.pickupDistanceKm - b.pickupDistanceKm;
    if (Math.abs(distDelta) > 0.05) return distDelta;
    return categoryRank(a.rideCategory) - categoryRank(b.rideCategory);
  });

  // Durable offer history — per-driver TTL (90s) capped by trip expiresAt; re-offers when
  // expired while trip still REQUESTED/unassigned (NOW requests only).
  try {
    const { recordOffersShown } = await import('./driverPortalIntegrity');
    const nowOffers = offers.filter((o) => o.serviceType === 'STANDARD' || !o.bookingType || o.bookingType === 'NOW');
    const advanceOffers = offers.filter((o) => !nowOffers.includes(o));
    const shown = await recordOffersShown(
      driverUid,
      nowOffers.map((o) => ({ tripId: o.tripId, expiresAt: o.expiresAt }))
    );
    const byTrip = new Map(shown.map((s) => [s.tripId, s]));
    for (const o of nowOffers) {
      const row = byTrip.get(o.tripId);
      o.offerExpiresAt = row?.offerExpiresAt ?? null;
    }
    // Scheduled / share / city advance bookings stay visible until pickup window — no short NOW TTL.
    for (const o of advanceOffers) {
      o.offerExpiresAt = o.scheduledFor ?? now + 48 * 60 * 60 * 1000;
    }
    const alive = [
      ...nowOffers.filter((o) => {
        const row = byTrip.get(o.tripId);
        if (row && row.active === false) return false;
        return o.offerExpiresAt == null || now < o.offerExpiresAt;
      }),
      ...advanceOffers,
    ];
    offers.length = 0;
    offers.push(...alive);
  } catch {
    /* non-blocking */
  }

  const { hydrateOfferCommission } = await import('./companyTripFinancials');
  await hydrateOfferCommission(offers);

  const destOn = user.destinationMode?.enabled === true;
  return {
    offers,
    preferences: prefs,
    matchingNote: destOn
      ? 'Destination mode is ON: only trips ending near your chosen target are shown. Pickup radius still applies. Priority offers use 1.5× radius; Fast uses 1.25×. Neither guarantees a faster arrival.'
      : 'Radius is pickup distance from your location, not trip length. Priority offers use 1.5× your radius and Fast 1.25× versus Standard. Arrival time is not guaranteed.',
  };
}

// ─── Earnings dashboard (ledger-backed) ───────────────────────────────────────

function startOfDayJoziMs(now = Date.now()): number {
  const offset = 2 * 60 * 60 * 1000;
  const jozi = new Date(now + offset);
  return Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), jozi.getUTCDate()) - offset;
}

export async function getEarningsDashboard(driverUid: string) {
  const wallet = await getDriverBalance(driverUid);
  const txs = await getDriverTransactions(driverUid, 200);
  const now = Date.now();
  const dayStart = startOfDayJoziMs(now);
  const weekStart = dayStart - 6 * 24 * 60 * 60 * 1000;
  const monthStart = (() => {
    const offset = 2 * 60 * 60 * 1000;
    const jozi = new Date(now + offset);
    return Date.UTC(jozi.getUTCFullYear(), jozi.getUTCMonth(), 1) - offset;
  })();

  function summarize(from: number) {
    let gross = 0;
    let commission = 0;
    let tips = 0;
    let cashOwed = 0;
    let trips = 0;
    const tripIds = new Set<string>();
    for (const t of txs) {
      if (t.createdAt < from) continue;
      if (t.status === 'REVERSED') continue;
      if (isExcludedFromBusinessReporting(t.tripId)) continue;
      switch (t.type) {
        case 'TRIP_EARNING':
          // Gross trip fare only — authoritative for Today’s Earnings + tripCount.
          gross += t.amountCents;
          if (t.tripId) tripIds.add(t.tripId);
          break;
        case 'PLATFORM_COMMISSION':
          commission += Math.abs(t.amountCents);
          break;
        case 'TIP_CREDIT':
          tips += t.amountCents;
          break;
        case 'CASH_COMMISSION_OWED':
          cashOwed += t.amountCents;
          // Do NOT count trips here — legacy rows without TRIP_EARNING are backfilled
          // via scripts/backfill-trip-earnings.js so tripCount stays aligned with gross.
          break;
      }
    }
    trips = tripIds.size;
    return { grossCents: gross, commissionCents: commission, tipsCents: tips, cashCommissionOwedCents: cashOwed, tripCount: trips };
  }

  return {
    currency: 'ZAR',
    wallet: {
      availableBalanceCents: wallet.availableBalanceCents,
      pendingBalanceCents: wallet.pendingBalanceCents,
      cashCommissionOwedCents: wallet.cashCommissionOwedCents,
      totalEarnedCents: wallet.totalEarnedCents,
      totalWithdrawnCents: wallet.totalWithdrawnCents,
    },
    labels: {
      available: 'Withdrawable (settled electronic earnings)',
      pending: 'Pending settlement — not withdrawable yet',
      cashOwed: 'Cash-trip commission owed to Elite Go (not held as driver funds)',
    },
    today: summarize(dayStart),
    week: summarize(weekStart),
    month: summarize(monthStart),
    source: 'driverTransactions + driverWallets (Stage 6 ledger)',
  };
}

// ─── Referrals ────────────────────────────────────────────────────────────────

export async function getOrCreateReferralProfile(driverUid: string) {
  const code = referralCodeFromUid(driverUid);
  const ref = db.collection('driverReferrals').doc(driverUid);
  const snap = await ref.get();
  if (!snap.exists) {
    const profile = {
      driverUid,
      referralCode: code,
      referralLink: `https://elitego.app/r/${code}`,
      createdAt: Date.now(),
      invitedCount: 0,
      registeredCount: 0,
      rewardedCount: 0,
    };
    await ref.set(profile);
    await db.collection('referralCodes').doc(code).set({ driverUid, code, createdAt: Date.now() });
    return profile;
  }
  return snap.data()!;
}

export async function attributeReferral(params: {
  referralCode: string;
  newUserUid: string;
  newUserRole: string;
}): Promise<{ status: string; message: string }> {
  const code = params.referralCode.trim().toUpperCase();
  const codeSnap = await db.collection('referralCodes').doc(code).get();
  if (!codeSnap.exists) return { status: 'INVALID', message: 'Unknown referral code.' };
  const referrerUid = codeSnap.data()!.driverUid as string;
  if (referrerUid === params.newUserUid) {
    return { status: 'REJECTED', message: 'Self-referrals are not allowed.' };
  }

  const existing = await db
    .collection('referralAttributions')
    .where('referredUid', '==', params.newUserUid)
    .limit(1)
    .get();
  if (!existing.empty) {
    return { status: 'DUPLICATE', message: 'This account is already attributed to a referral.' };
  }

  const attrId = crypto.createHash('sha256').update(`${referrerUid}:${params.newUserUid}`).digest('hex').slice(0, 24);
  await db.collection('referralAttributions').doc(attrId).set({
    attributionId: attrId,
    referrerUid,
    referredUid: params.newUserUid,
    referralCode: code,
    status: 'REGISTERED',
    rewardStatus: 'PENDING_ELIGIBILITY',
    createdAt: Date.now(),
    role: params.newUserRole,
  });
  await db.collection('driverReferrals').doc(referrerUid).set(
    { registeredCount: FieldValue.increment(1), invitedCount: FieldValue.increment(1) },
    { merge: true }
  );
  return { status: 'REGISTERED', message: 'Referral attributed. Rewards require verified eligibility and admin rule.' };
}

export async function listReferralAttributions(driverUid: string) {
  const snap = await db
    .collection('referralAttributions')
    .where('referrerUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get();
  return snap.docs.map((d) => d.data());
}

export async function getReferralRewardRules() {
  const snap = await db.collection('referralRewardRules').where('isActive', '==', true).limit(10).get();
  return snap.docs.map((d) => d.data());
}

export async function upsertReferralRewardRule(adminUid: string, rule: {
  rewardCents: number;
  requireVerifiedDriver: boolean;
  requireCompletedTrips: number;
  notes?: string;
}) {
  if (!Number.isInteger(rule.rewardCents) || rule.rewardCents < 0) {
    throw new Error('rewardCents must be a non-negative integer.');
  }
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    ruleId: id,
    rewardCents: rule.rewardCents,
    requireVerifiedDriver: !!rule.requireVerifiedDriver,
    requireCompletedTrips: Math.max(0, Math.floor(rule.requireCompletedTrips ?? 0)),
    isActive: true,
    notes: (rule.notes ?? '').slice(0, 500),
    createdByUid: adminUid,
    createdAt: Date.now(),
  };
  await db.collection('referralRewardRules').doc(id).set(doc);
  await db.collection('admin_audit_logs').add({
    action: 'UPSERT_REFERRAL_RULE',
    adminUid,
    ruleId: id,
    timestamp: FieldValue.serverTimestamp(),
  });
  return doc;
}

// ─── Campaigns ────────────────────────────────────────────────────────────────

export async function listActiveCampaigns(driverUid: string) {
  const {
    DRIVER_CAMPAIGNS_ACTIVE_LIMIT,
    filterActiveCampaignWindow,
    campaignIdsForProgressFetch,
    mergeCampaignProgress,
  } = await import('./driverCampaignProgress');

  const now = Date.now();
  // Bound active campaign catalogue reads (indexed isActive query + hard limit).
  const snap = await db
    .collection('driverCampaigns')
    .where('isActive', '==', true)
    .limit(DRIVER_CAMPAIGNS_ACTIVE_LIMIT)
    .get();

  const windowed = filterActiveCampaignWindow(
    snap.docs.map((d) => {
      const data = d.data() || {};
      return { ...data, campaignId: data.campaignId || d.id };
    }),
    now
  );

  // User-scoped progress: fetch ONLY docs for the active campaign IDs (getAll),
  // never the entire campaignProgress subcollection.
  const ids = campaignIdsForProgressFetch(windowed);
  const progressById = new Map<string, Record<string, unknown>>();
  if (ids.length > 0) {
    const refs = ids.map((id) =>
      db.collection('users').doc(driverUid).collection('campaignProgress').doc(id)
    );
    const progressSnaps = await db.getAll(...refs);
    for (const p of progressSnaps) {
      if (p.exists) progressById.set(p.id, (p.data() || {}) as Record<string, unknown>);
    }
  }

  const merged = mergeCampaignProgress(windowed, progressById);
  return {
    campaigns: merged.map((c) => ({
      ...c,
      progress: {
        completedCount: c.progress.completedCount,
        status: c.progress.status,
        note: c.progress.note,
        // STORED vs DEFAULT_ELIGIBLE — never invent reward payouts.
        source: c.progress.source,
      },
    })),
    catalogueLimit: DRIVER_CAMPAIGNS_ACTIVE_LIMIT,
    catalogueTruncated: snap.size >= DRIVER_CAMPAIGNS_ACTIVE_LIMIT,
    progressDocsRead: progressById.size,
    progressDocsRequested: ids.length,
  };
}

export async function createCampaign(adminUid: string, body: {
  title: string;
  description: string;
  campaignType: 'PEAK_HOUR' | 'WEEKEND' | 'MILESTONE' | 'GENERAL';
  startsAt: number;
  endsAt: number;
  targetTripCount: number;
  rewardCents: number;
  terms: string;
}) {
  if (!body.title?.trim()) throw new Error('title required');
  if (!Number.isInteger(body.rewardCents) || body.rewardCents < 0) throw new Error('rewardCents invalid');
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    campaignId: id,
    title: body.title.slice(0, 120),
    description: body.description.slice(0, 1000),
    campaignType: body.campaignType,
    startsAt: body.startsAt,
    endsAt: body.endsAt,
    targetTripCount: Math.max(1, Math.floor(body.targetTripCount || 1)),
    rewardCents: body.rewardCents,
    terms: (body.terms ?? '').slice(0, 2000),
    isActive: true,
    createdByUid: adminUid,
    createdAt: Date.now(),
  };
  await db.collection('driverCampaigns').doc(id).set(doc);
  await db.collection('admin_audit_logs').add({
    action: 'CREATE_DRIVER_CAMPAIGN',
    adminUid,
    campaignId: id,
    timestamp: FieldValue.serverTimestamp(),
  });
  return doc;
}

// ─── Performance ──────────────────────────────────────────────────────────────

export async function getDriverPerformance(driverUid: string) {
  const { getPerformanceFromOfferHistory } = await import('./driverPortalIntegrity');
  return getPerformanceFromOfferHistory(driverUid);
}

// ─── Demand (aggregated, real data only) ──────────────────────────────────────

export async function getDemandSummary() {
  const since = Date.now() - 2 * 60 * 60 * 1000; // last 2 hours
  const snap = await db
    .collection('trips')
    .where('createdAt', '>=', since)
    .limit(200)
    .get();

  const buckets = new Map<string, { count: number; latSum: number; lngSum: number; label: string }>();
  for (const doc of snap.docs) {
    const t = doc.data();
    const pickup = t.pickupLocation ?? {};
    const lat = Number(pickup.latitude);
    const lng = Number(pickup.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    // ~1.1km grid
    const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
    const addr = String(pickup.address ?? key).split(',')[0].slice(0, 40);
    const b = buckets.get(key) ?? { count: 0, latSum: 0, lngSum: 0, label: addr };
    b.count++;
    b.latSum += lat;
    b.lngSum += lng;
    buckets.set(key, b);
  }

  const areas = selectSufficientDemandAreas(
    [...buckets.entries()].map(([, b]) => ({
      label: b.label,
      requestCount: b.count,
      latitude: b.latSum / b.count,
      longitude: b.lngSum / b.count,
    }))
  );

  const sufficient = areas.length > 0;
  return {
    windowHours: 2,
    generatedAt: Date.now(),
    sufficient,
    status: sufficient ? 'AVAILABLE' : 'INSUFFICIENT_DATA',
    areas,
    note: sufficient
      ? 'Areas with at least 2 trip requests in the last 2 hours. Does not guarantee new offers.'
      : 'Not enough recent trip requests to show demand areas. Check back later.',
  };
}

// ─── Goals ────────────────────────────────────────────────────────────────────

export async function getDriverGoals(driverUid: string) {
  const snap = await db.collection('users').doc(driverUid).collection('goals').doc('weekly').get();
  const goal = snap.exists
    ? snap.data()!
    : { tripGoal: 0, earningsGoalCents: 0, enabled: false, updatedAt: 0 };
  const dash = await getEarningsDashboard(driverUid);
  return {
    goal: {
      tripGoal: goal.tripGoal ?? 0,
      earningsGoalCents: goal.earningsGoalCents ?? 0,
      enabled: !!goal.enabled,
      updatedAt: goal.updatedAt ?? 0,
    },
    progress: {
      tripsCompletedThisWeek: dash.week.tripCount,
      grossEarningsCentsThisWeek: dash.week.grossCents,
    },
    message:
      goal.enabled && goal.tripGoal > 0 && dash.week.tripCount >= goal.tripGoal
        ? 'Weekly trip goal reached — well done.'
        : goal.enabled
          ? 'Keep going — progress is based on completed trips and ledger earnings only.'
          : 'Optional goals are off. Enable them anytime — no pressure.',
  };
}

export async function setDriverGoals(
  driverUid: string,
  input: { tripGoal?: number; earningsGoalCents?: number; enabled?: boolean }
) {
  const doc = {
    tripGoal: Math.max(0, Math.floor(input.tripGoal ?? 0)),
    earningsGoalCents: Math.max(0, Math.floor(input.earningsGoalCents ?? 0)),
    enabled: input.enabled ?? false,
    updatedAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('goals').doc('weekly').set(doc);
  return doc;
}

// ─── Announcements ────────────────────────────────────────────────────────────

export async function listAnnouncements(driverUid: string) {
  const { ANNOUNCEMENTS_LIST_LIMIT, announcementIdsForReadLookup, readIdSetFromSnapshots } =
    await import('./announcementReadBounds');
  // Single-field order only. A where+orderBy pair needs a composite index that
  // production does not have, and that made the driver announcements screen fail.
  const snap = await db
    .collection('driverAnnouncements')
    .orderBy('createdAt', 'desc')
    .limit(ANNOUNCEMENTS_LIST_LIMIT)
    .get();
  const activeDocs = snap.docs.filter((d) => d.data().isActive !== false);
  // Bound announcementReads to listed announcement IDs (getAll). Missing ⇒ unread.
  const lookupIds = announcementIdsForReadLookup(activeDocs.map((d) => ({ id: d.id })));
  let readIds = new Set<string>();
  if (lookupIds.length > 0) {
    const refs = lookupIds.map((id) =>
      db.collection('users').doc(driverUid).collection('announcementReads').doc(id)
    );
    const readSnaps = await db.getAll(...refs);
    readIds = readIdSetFromSnapshots(readSnaps);
  }
  return activeDocs.map((d) => {
    const a = d.data();
    return {
      ...a,
      announcementId: d.id,
      isRead: readIds.has(d.id),
    };
  });
}

export async function markAnnouncementRead(driverUid: string, announcementId: string) {
  await db
    .collection('users')
    .doc(driverUid)
    .collection('announcementReads')
    .doc(announcementId)
    .set({ readAt: Date.now() });
}

export async function createAnnouncement(adminUid: string, body: {
  title: string;
  body: string;
  importance?: 'NORMAL' | 'IMPORTANT';
}) {
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    announcementId: id,
    title: body.title.slice(0, 120),
    body: body.body.slice(0, 4000),
    importance: body.importance === 'IMPORTANT' ? 'IMPORTANT' : 'NORMAL',
    isActive: true,
    createdByUid: adminUid,
    createdAt: Date.now(),
  };
  await db.collection('driverAnnouncements').doc(id).set(doc);
  return doc;
}

// ─── Support tickets (Communication & Escalation — not Founder Inbox) ─────────

export const SUPPORT_CATEGORIES = [
  'PAYMENTS',
  'TRIPS',
  'ACCOUNT',
  'VEHICLE',
  'SAFETY',
  'TECHNICAL',
  'SUGGESTIONS',
  'OTHER',
] as const;

export const SUPPORT_PRIORITIES = ['NORMAL', 'HIGH', 'URGENT'] as const;

export const SUPPORT_STATUSES = [
  'RECEIVED',
  'OPEN',
  'IN_PROGRESS',
  'AWAITING_DRIVER',
  'RESOLVED',
] as const;

export async function createDriverSupportCase(driverUid: string, input: {
  category: string;
  subject: string;
  description: string;
  tripId?: string | null;
  type?: 'SUPPORT' | 'LOST_ITEM' | 'TRIP_ISSUE' | 'SAFETY_REPORT';
  priority?: string;
  attachmentStoragePaths?: string[];
  sourceContext?: string;
  idempotencyKey?: string | null;
}) {
  const { createSafetyLinkedSupportCase } = await import('../safety/safetyReportService');
  const { isSafetyReportCategoryId } = await import('../safety/safetyReportCategories');
  const rawCategory = String(input.category || '').toUpperCase();
  const requireSafety =
    input.type === 'SAFETY_REPORT' || isSafetyReportCategoryId(rawCategory) || rawCategory === 'SAFETY';

  const created = await createSafetyLinkedSupportCase({
    reporterUid: driverUid,
    reporterRole: 'DRIVER',
    category: input.category || (requireSafety ? 'OTHER_SAFETY' : 'OTHER'),
    subject: input.subject,
    description: input.description,
    tripId: input.tripId,
    sourceContext: input.sourceContext || 'DRIVER_SUPPORT',
    idempotencyKey: input.idempotencyKey || null,
    requireSafetyCategory: requireSafety && input.type === 'SAFETY_REPORT',
    type: input.type ?? (requireSafety ? 'SAFETY_REPORT' : 'SUPPORT'),
  });

  const paths = (input.attachmentStoragePaths ?? [])
    .map((p) => String(p))
    .filter((p) => p.startsWith(`support_attachments/${driverUid}/`))
    .slice(0, 5);
  if (paths.length) {
    await db.collection('support_cases').doc(String(created.caseId)).set(
      { attachmentStoragePaths: paths, updatedAt: Date.now() },
      { merge: true }
    );
    (created as any).attachmentStoragePaths = paths;
  }

  // Preserve driver desk status vocabulary when not a safety report.
  if (!created.isSafetyReport && created.status === 'OPEN') {
    const priority = (SUPPORT_PRIORITIES as readonly string[]).includes(String(input.priority || '').toUpperCase())
      ? String(input.priority).toUpperCase()
      : 'NORMAL';
    await db.collection('support_cases').doc(String(created.caseId)).set(
      { status: 'RECEIVED', priority, updatedAt: Date.now() },
      { merge: true }
    );
    (created as any).status = 'RECEIVED';
    (created as any).priority = priority;
  }

  const { publicSupportCase } = await import('./publicSupportCase');
  return publicSupportCase(created);
}

export async function listDriverSupportCases(driverUid: string) {
  const snap = await db
    .collection('support_cases')
    .where('driverUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(40)
    .get()
    .catch(async () => {
      const all = await db.collection('support_cases').where('driverUid', '==', driverUid).limit(40).get();
      return { docs: all.docs };
    });
  const { publicSupportCase } = await import('./publicSupportCase');
  return snap.docs.map((d) => publicSupportCase({ id: d.id, caseId: d.data().caseId || d.id, ...d.data() }));
}

export async function getDriverSupportCase(driverUid: string, caseId: string) {
  const snap = await db.collection('support_cases').doc(caseId).get();
  if (!snap.exists || snap.data()?.driverUid !== driverUid) {
    throw Object.assign(new Error('Support case not found.'), { status: 404 });
  }
  const { publicSupportCase } = await import('./publicSupportCase');
  return publicSupportCase({ id: snap.id, caseId: snap.data()?.caseId || snap.id, ...snap.data() });
}

export async function driverReplySupportCase(driverUid: string, caseId: string, bodyText: string) {
  const text = String(bodyText || '').trim().slice(0, 4000);
  if (!text) throw new Error('Reply body required.');
  const ref = db.collection('support_cases').doc(caseId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.driverUid !== driverUid) {
    throw Object.assign(new Error('Support case not found.'), { status: 404 });
  }
  const status = snap.data()?.status;
  if (status === 'RESOLVED') {
    throw new Error('Case is resolved — reopen before replying.');
  }
  const now = Date.now();
  await ref.update({
    thread: FieldValue.arrayUnion({
      entryId: crypto.randomBytes(4).toString('hex'),
      authorUid: driverUid,
      authorRole: 'DRIVER',
      body: text,
      createdAt: now,
    }),
    status: 'OPEN',
    updatedAt: now,
  });
  const updated = (await ref.get()).data() || {};
  const { publicSupportCase } = await import('./publicSupportCase');
  return publicSupportCase({ id: caseId, caseId: updated.caseId || caseId, ...updated });
}

export async function reopenSupportCase(driverUid: string, caseId: string, note?: string) {
  const ref = db.collection('support_cases').doc(caseId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.driverUid !== driverUid) {
    throw Object.assign(new Error('Support case not found.'), { status: 404 });
  }
  if (snap.data()?.status !== 'RESOLVED') {
    throw new Error('Only resolved cases can be reopened.');
  }
  const now = Date.now();
  await ref.update({
    status: 'OPEN',
    resolvedAt: null,
    reopenedAt: now,
    thread: FieldValue.arrayUnion({
      entryId: crypto.randomBytes(4).toString('hex'),
      authorUid: driverUid,
      authorRole: 'DRIVER',
      body: String(note || 'Driver reopened case.').slice(0, 1000),
      createdAt: now,
    }),
    updatedAt: now,
  });
  const updated = (await ref.get()).data() || {};
  const { publicSupportCase } = await import('./publicSupportCase');
  return publicSupportCase({ id: caseId, caseId: updated.caseId || caseId, ...updated });
}

export async function adminListSupportCases(status?: string, page?: PageRequest): Promise<Paged<any>> {
  let base: Query = db.collection('support_cases');
  if (status) base = base.where('status', '==', status);
  const p = await readPage(base, page ?? parsePageRequest({}, { limit: 100 }));
  const rows = p.docs.map((d) => d.data()).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return toPaged(p, rows);
}

export async function adminPatchSupportCase(
  adminUid: string,
  caseId: string,
  body: {
    status?: string;
    reply?: string;
    assignToUid?: string | null;
    escalate?: boolean;
    escalateReason?: string;
  }
) {
  const ref = db.collection('support_cases').doc(caseId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Support case not found.');
  const data = snap.data()!;
  if (data.channel === 'FOUNDER' || data.type === 'FOUNDER') {
    throw Object.assign(new Error('Founder conversations are not accessible via ordinary support tools.'), {
      status: 403,
    });
  }
  const updates: Record<string, unknown> = { updatedAt: Date.now(), lastAdminUid: adminUid };
  if (body.status && (SUPPORT_STATUSES as readonly string[]).includes(body.status)) {
    updates.status = body.status;
    if (body.status === 'OPEN' && !data.firstOpenedAt) updates.firstOpenedAt = Date.now();
    if (body.status === 'RESOLVED') {
      updates.resolvedAt = Date.now();
      const received = data.receivedAt ?? data.createdAt ?? Date.now();
      updates.resolutionTimeMs = Date.now() - received;
    }
  }
  if (body.assignToUid !== undefined) updates.assignedAdminUid = body.assignToUid;
  if (body.escalate) {
    updates.escalated = true;
    updates.escalateReason = String(body.escalateReason || '').slice(0, 500);
    updates.escalatedAt = Date.now();
    updates.escalatedByUid = adminUid;
    if (!body.status) updates.status = 'IN_PROGRESS';
  }
  if (body.reply) {
    updates.thread = FieldValue.arrayUnion({
      entryId: crypto.randomBytes(4).toString('hex'),
      authorUid: adminUid,
      authorRole: 'SUPPORT',
      body: String(body.reply).slice(0, 4000),
      createdAt: Date.now(),
    });
    if (!body.status) updates.status = 'AWAITING_DRIVER';
    if (!data.firstOpenedAt && !updates.firstOpenedAt) {
      updates.firstOpenedAt = Date.now();
      updates.responseTimeMs = Date.now() - (data.receivedAt ?? data.createdAt ?? Date.now());
    }
  }
  await ref.update(updates);
  await db.collection('admin_audit_logs').add({
    action: 'SUPPORT_CASE_PATCHED',
    actorUid: adminUid,
    caseId,
    status: body.status ?? null,
    escalated: !!body.escalate,
    at: Date.now(),
    timestamp: FieldValue.serverTimestamp(),
  });
  return (await ref.get()).data();
}

export interface PublicPassengerTripCard {
  tripId: string;
  bookingReference: string | null;
  status: string;
  displayName: string;
  photoUrl: string | null;
  hasPhoto: boolean;
  verified: boolean;
  ratingAverage: number | null;
  ratingCount: number;
  completedTripsCount: number;
  paymentMethod: 'CASH' | 'CARD' | 'PAYSHAP' | 'ELITE_PAY';
  fareEstimateZar: number | null;
  distanceKm: number | null;
  passengerCount: number;
  pickupAddress: string;
  destinationAddress: string;
  pickupInstructions: string | null;
  accessibilityRequirements: string | null;
  restrictedAfterCompletion: boolean;
  communicationPolicy: string;
  bookedForOther?: boolean;
  bookedByDisplayName?: string | null;
}

/**
 * Privacy-scoped passenger card shown ONLY to the assigned driver on that trip.
 * Never exposes card numbers, CVV, bank details, private phone numbers, IDs, or fraud signals.
 * Never invents missing fields. Restricts personal details after trip ends.
 */
export async function getPublicPassengerCardForTrip(
  driverUid: string,
  tripId: string
): Promise<PublicPassengerTripCard> {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) {
    throw Object.assign(new Error('Trip not found.'), { status: 404, code: 'TRIP_NOT_FOUND' });
  }
  const trip = tripSnap.data()!;
  if (trip.driverUid !== driverUid) {
    throw Object.assign(new Error('Only the assigned driver may inspect this passenger card.'), {
      status: 403,
      code: 'TRIP_NOT_ASSIGNED_TO_DRIVER',
    });
  }

  const status = String(trip.status || 'UNKNOWN');
  const active = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(status);

  const passengerUid = typeof trip.passengerUid === 'string' ? trip.passengerUid : null;
  const paxSnap = passengerUid ? await db.collection('users').doc(passengerUid).get() : null;
  const pax = paxSnap && paxSnap.exists ? paxSnap.data()! : null;

  const rawFullName = pax
    ? String(pax.fullName || pax.displayName || pax.firstName || '').trim()
    : '';
  const firstName = rawFullName ? rawFullName.split(/\s+/)[0] : '';
  const bookedForOther = trip.bookedForOther === true;
  const travellerName =
    bookedForOther && typeof trip.travellerName === 'string' ? trip.travellerName.trim() : '';
  const displayName = active
    ? travellerName || rawFullName || 'Passenger'
    : firstName
      ? `${firstName} (ended)`
      : 'Passenger';

  const photoUrl =
    active && pax
      ? typeof pax.photoUrl === 'string' && pax.photoUrl.trim().length > 0
        ? pax.photoUrl.trim()
        : typeof pax.profilePhotoUrl === 'string' && pax.profilePhotoUrl.trim().length > 0
          ? pax.profilePhotoUrl.trim()
          : null
      : null;

  const verified = Boolean(
    pax &&
      (pax.passengerVerified === true ||
        pax.identityVerified === true ||
        pax.emailVerified === true ||
        pax.phoneVerified === true ||
        String(pax.verificationStatus || '').toUpperCase() === 'APPROVED')
  );

  const ratingAverage =
    pax && typeof pax.ratingAverage === 'number' && Number.isFinite(pax.ratingAverage)
      ? Math.round(pax.ratingAverage * 100) / 100
      : pax && typeof pax.passengerRating === 'number' && Number.isFinite(pax.passengerRating)
        ? Math.round(pax.passengerRating * 100) / 100
        : null;
  const ratingCount =
    pax && typeof pax.ratingCount === 'number' && Number.isFinite(pax.ratingCount)
      ? Math.max(0, Math.trunc(pax.ratingCount))
      : 0;
  const completedTripsCount =
    pax && typeof pax.completedTripsCount === 'number' && Number.isFinite(pax.completedTripsCount)
      ? Math.max(0, Math.trunc(pax.completedTripsCount))
      : 0;

  const pmRaw = String(trip.paymentMethod || 'CASH').toUpperCase();
  const ppRaw = String(trip.paymentProvider || '').toUpperCase();
  const paymentMethod: 'CASH' | 'CARD' | 'PAYSHAP' | 'ELITE_PAY' =
    pmRaw === 'TOKENS'
      ? 'ELITE_PAY'
      : pmRaw === 'ELECTRONIC'
        ? ppRaw === 'PAYSHAP'
          ? 'PAYSHAP'
          : 'CARD'
        : 'CASH';

  const fareEstimateZar =
    typeof trip.fareEstimate === 'number' && Number.isFinite(trip.fareEstimate)
      ? Math.round(trip.fareEstimate * 100) / 100
      : typeof trip.fareEstimateCents === 'number' && Number.isFinite(trip.fareEstimateCents)
        ? Math.round(trip.fareEstimateCents) / 100
        : null;

  const distanceKm =
    typeof trip.distanceKm === 'number' && Number.isFinite(trip.distanceKm)
      ? Math.round(trip.distanceKm * 10) / 10
      : typeof trip.journeyDistanceKm === 'number' && Number.isFinite(trip.journeyDistanceKm)
        ? Math.round(trip.journeyDistanceKm * 10) / 10
        : null;

  const passengerCount =
    typeof trip.passengerCount === 'number' && Number.isFinite(trip.passengerCount)
      ? Math.max(1, Math.trunc(trip.passengerCount))
      : 1;

  const pickupNotes =
    active && typeof trip.pickupLocation?.pickupNotes === 'string' && trip.pickupLocation.pickupNotes.trim()
      ? trip.pickupLocation.pickupNotes.trim().slice(0, 240)
      : null;
  const specialNotes =
    active &&
    typeof trip.specialTravelInstructions === 'string' &&
    trip.specialTravelInstructions.trim()
      ? trip.specialTravelInstructions.trim().slice(0, 300)
      : null;
  const pickupInstructions = [pickupNotes, specialNotes].filter(Boolean).join(' · ') || null;

  const accessibility =
    active &&
    typeof (trip.accessibilityRequirements || pax?.accessibilityRequirements) === 'string' &&
    String(trip.accessibilityRequirements || pax?.accessibilityRequirements).trim().length > 0
      ? String(trip.accessibilityRequirements || pax?.accessibilityRequirements)
          .trim()
          .slice(0, 240)
      : null;

  return {
    tripId,
    bookingReference: typeof trip.bookingReference === 'string' ? trip.bookingReference : null,
    status,
    displayName,
    photoUrl: bookedForOther ? null : photoUrl,
    hasPhoto: bookedForOther ? false : !!photoUrl,
    verified: bookedForOther ? false : verified,
    ratingAverage,
    ratingCount,
    completedTripsCount,
    paymentMethod,
    fareEstimateZar,
    distanceKm,
    passengerCount,
    pickupAddress: String(trip.pickupLocation?.address || '').slice(0, 300),
    destinationAddress: String(trip.destination?.address || '').slice(0, 300),
    pickupInstructions,
    accessibilityRequirements: accessibility,
    restrictedAfterCompletion: !active,
    communicationPolicy: active
      ? bookedForOther
        ? 'This trip was booked by the account holder for another traveller. Use Elite Go in-app chat or masked calling only. Private contact numbers are never exposed.'
        : 'Use Elite Go in-app chat or masked calling only. Private contact numbers are never exposed.'
      : 'Trip ended — passenger personal details are restricted.',
    bookedForOther,
    bookedByDisplayName: bookedForOther
      ? active
        ? rawFullName || 'Account holder'
        : firstName
          ? `${firstName} (ended)`
          : 'Account holder'
      : null,
  };
}
