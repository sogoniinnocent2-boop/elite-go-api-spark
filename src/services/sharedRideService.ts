/**
 * Share a Ride — compatibility checks + atomic seat allocation.
 * Does not invent co-passengers; SEEKING_MATCH / SOLO are honest statuses.
 */
import { db } from '../config/firebase';

export const SHARE_CONFIG = {
  maxDetourKm: 4,
  maxPickupRadiusKm: 3,
  maxDestinationRadiusKm: 4,
  maxDepartureDeltaMs: 30 * 60 * 1000,
  maxSeatsPerVehicle: 3,
  shareFareFactor: 0.7,
};

function toRad(d: number) {
  return (d * Math.PI) / 180;
}

export function haversineKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const R = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export interface ShareLeg {
  pickup: { latitude: number; longitude: number };
  destination: { latitude: number; longitude: number };
  scheduledFor: number;
  seatsRequested: number;
}

export function areShareCompatible(a: ShareLeg, b: ShareLeg, cfg = SHARE_CONFIG): {
  compatible: boolean;
  reason?: string;
  pickupDistanceKm: number;
  destinationDistanceKm: number;
  departureDeltaMs: number;
} {
  const pickupDistanceKm = haversineKm(a.pickup, b.pickup);
  const destinationDistanceKm = haversineKm(a.destination, b.destination);
  const departureDeltaMs = Math.abs(a.scheduledFor - b.scheduledFor);

  if (pickupDistanceKm > cfg.maxPickupRadiusKm) {
    return {
      compatible: false,
      reason: 'PICKUP_TOO_FAR',
      pickupDistanceKm,
      destinationDistanceKm,
      departureDeltaMs,
    };
  }
  if (destinationDistanceKm > cfg.maxDestinationRadiusKm) {
    return {
      compatible: false,
      reason: 'DESTINATION_TOO_FAR',
      pickupDistanceKm,
      destinationDistanceKm,
      departureDeltaMs,
    };
  }
  if (departureDeltaMs > cfg.maxDepartureDeltaMs) {
    return {
      compatible: false,
      reason: 'DEPARTURE_WINDOW',
      pickupDistanceKm,
      destinationDistanceKm,
      departureDeltaMs,
    };
  }
  // Crude detour: if destinations diverge more than pickup proximity allows, reject.
  if (pickupDistanceKm + destinationDistanceKm > cfg.maxDetourKm * 2) {
    return {
      compatible: false,
      reason: 'DETOUR_EXCEEDED',
      pickupDistanceKm,
      destinationDistanceKm,
      departureDeltaMs,
    };
  }
  return { compatible: true, pickupDistanceKm, destinationDistanceKm, departureDeltaMs };
}

export function estimateShareFareZar(privateFareZar: number, factor = SHARE_CONFIG.shareFareFactor) {
  return Math.round(privateFareZar * factor * 100) / 100;
}

/**
 * Attempt to attach a seeking share trip into an open share group with spare seats.
 * Returns updated shareStatus; never fabricates a second passenger.
 */
export async function tryMatchShareTrip(tripId: string): Promise<{
  shareStatus: string;
  shareGroupId: string | null;
  seatsAllocated: number;
  matchedTripIds: string[];
}> {
  const tripRef = db.collection('trips').doc(tripId);
  const tripSnap = await tripRef.get();
  if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const trip = tripSnap.data()!;
  if (trip.rideProduct !== 'SHARE') {
    return {
      shareStatus: trip.shareStatus || 'N/A',
      shareGroupId: trip.shareGroupId || null,
      seatsAllocated: trip.seatsAllocated || 0,
      matchedTripIds: [],
    };
  }

  const seatsNeeded = Math.max(1, Math.min(3, Number(trip.seatsRequested || 1)));
  const candidates = await db
    .collection('trips')
    .where('rideProduct', '==', 'SHARE')
    .where('shareStatus', 'in', ['SEEKING_MATCH', 'MATCHED'])
    .limit(40)
    .get();

  const legA: ShareLeg = {
    pickup: {
      latitude: trip.pickupLocation.latitude,
      longitude: trip.pickupLocation.longitude,
    },
    destination: {
      latitude: trip.destination.latitude,
      longitude: trip.destination.longitude,
    },
    scheduledFor: Number(trip.scheduledFor || 0),
    seatsRequested: seatsNeeded,
  };

  for (const other of candidates.docs) {
    if (other.id === tripId) continue;
    const o = other.data();
    if (o.passengerUid === trip.passengerUid) continue;
    if (o.status === 'CANCELLED' || o.status === 'EXPIRED') continue;
    const groupId = String(o.shareGroupId || other.id);
    const allocated = Number(o.seatsAllocated || o.seatsRequested || 1);
    const capacity = Number(o.shareVehicleCapacity || SHARE_CONFIG.maxSeatsPerVehicle);
    if (allocated + seatsNeeded > capacity) continue;

    const legB: ShareLeg = {
      pickup: {
        latitude: o.pickupLocation.latitude,
        longitude: o.pickupLocation.longitude,
      },
      destination: {
        latitude: o.destination.latitude,
        longitude: o.destination.longitude,
      },
      scheduledFor: Number(o.scheduledFor || 0),
      seatsRequested: Number(o.seatsRequested || 1),
    };
    const check = areShareCompatible(legA, legB);
    if (!check.compatible) continue;

    // Atomic seat allocation across both docs.
    await db.runTransaction(async (tx) => {
      const aSnap = await tx.get(tripRef);
      const bSnap = await tx.get(other.ref);
      if (!aSnap.exists || !bSnap.exists) return;
      const a = aSnap.data()!;
      const b = bSnap.data()!;
      if (a.shareStatus === 'MATCHED' && a.shareGroupId) return;
      const bAlloc = Number(b.seatsAllocated || b.seatsRequested || 1);
      const cap = Number(b.shareVehicleCapacity || SHARE_CONFIG.maxSeatsPerVehicle);
      const need = Math.max(1, Number(a.seatsRequested || 1));
      if (bAlloc + need > cap) return;
      const now = Date.now();
      tx.update(tripRef, {
        shareStatus: 'MATCHED',
        shareGroupId: groupId,
        seatsAllocated: need,
        shareMatchedAt: now,
        updatedAt: now,
      });
      tx.update(other.ref, {
        shareStatus: 'MATCHED',
        shareGroupId: groupId,
        seatsAllocated: bAlloc + need,
        shareMatchedAt: now,
        updatedAt: now,
      });
    });

    const after = (await tripRef.get()).data()!;
    if (after.shareStatus === 'MATCHED') {
      return {
        shareStatus: 'MATCHED',
        shareGroupId: after.shareGroupId || groupId,
        seatsAllocated: after.seatsAllocated || seatsNeeded,
        matchedTripIds: [other.id],
      };
    }
  }

  // No match — remain SEEKING_MATCH (honest). Solo is set when driver accepts without peers.
  return {
    shareStatus: 'SEEKING_MATCH',
    shareGroupId: trip.shareGroupId || null,
    seatsAllocated: seatsNeeded,
    matchedTripIds: [],
  };
}

export async function markShareSoloIfUnmatched(tripId: string): Promise<void> {
  const ref = db.collection('trips').doc(tripId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const t = snap.data()!;
    if (t.rideProduct !== 'SHARE') return;
    if (t.shareStatus === 'MATCHED') return;
    tx.update(ref, {
      shareStatus: 'SOLO',
      shareNote: 'No co-passenger matched — trip proceeds as a private shared-fare booking.',
      updatedAt: Date.now(),
    });
  });
}
