/**
 * Elite Courier multi-parcel check.
 * Uses coordinates and capacity. Town names are not a match.
 */

export const COURIER_BATCH = {
  maxParcels: 4,
  maxWeightKg: 25,
  maxSizeUnits: 8,
  maxCollectionSpreadKm: 12,
  maxDeliverySpreadKm: 15,
  sizeUnits: {
    DOCUMENT: 1,
    SMALL: 1,
    MEDIUM: 2,
    LARGE: 4,
    OTHER: 3,
  } as Record<string, number>,
};

export interface CourierStop {
  collection: { latitude: number; longitude: number };
  delivery: { latitude: number; longitude: number };
  weightKg: number;
  category: string;
}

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

function hasCoords(p: { latitude: number; longitude: number }) {
  return Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && !(p.latitude === 0 && p.longitude === 0);
}

export function assessCourierBatch(active: CourierStop[], candidate: CourierStop): {
  compatible: boolean;
  reason?: string;
} {
  if (!hasCoords(candidate.collection) || !hasCoords(candidate.delivery)) {
    return { compatible: false, reason: 'ROUTE_COORDINATES_REQUIRED' };
  }
  if (active.length >= COURIER_BATCH.maxParcels) {
    return { compatible: false, reason: 'PARCEL_LIMIT' };
  }
  const weight =
    active.reduce((sum, stop) => sum + Number(stop.weightKg || 0), 0) + Number(candidate.weightKg || 0);
  if (weight > COURIER_BATCH.maxWeightKg) {
    return { compatible: false, reason: 'WEIGHT_LIMIT' };
  }
  const units =
    active.reduce((sum, stop) => sum + (COURIER_BATCH.sizeUnits[stop.category] || 2), 0) +
    (COURIER_BATCH.sizeUnits[candidate.category] || 2);
  if (units > COURIER_BATCH.maxSizeUnits) {
    return { compatible: false, reason: 'SIZE_LIMIT' };
  }
  for (const stop of active) {
    if (!hasCoords(stop.collection) || !hasCoords(stop.delivery)) {
      return { compatible: false, reason: 'ROUTE_COORDINATES_REQUIRED' };
    }
    const collectionKm = haversineKm(candidate.collection, stop.collection);
    const deliveryKm = haversineKm(candidate.delivery, stop.delivery);
    if (
      collectionKm > COURIER_BATCH.maxCollectionSpreadKm ||
      deliveryKm > COURIER_BATCH.maxDeliverySpreadKm
    ) {
      return { compatible: false, reason: 'ROUTE_INCOMPATIBLE' };
    }
  }
  return { compatible: true };
}

export function toCourierStop(data: {
  collection?: { latitude?: number; longitude?: number };
  delivery?: { latitude?: number; longitude?: number };
  parcel?: { weightKg?: number; category?: string };
}): CourierStop {
  return {
    collection: {
      latitude: Number(data.collection?.latitude),
      longitude: Number(data.collection?.longitude),
    },
    delivery: {
      latitude: Number(data.delivery?.latitude),
      longitude: Number(data.delivery?.longitude),
    },
    weightKg: Number(data.parcel?.weightKg || 1),
    category: String(data.parcel?.category || 'SMALL'),
  };
}
