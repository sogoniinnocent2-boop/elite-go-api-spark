/**
 * M37 — Elite Demand Intelligence
 *
 * Aggregates recent booking/trip request cells. Never fabricates demand.
 * Distinguishes CURRENT vs PREDICTED demand. Predictions require minimum history.
 */

import { db } from '../config/firebase';
import { getDemandSummary } from './driverPortalService';

export type DemandBand = 'HIGH' | 'MODERATE' | 'LOW' | 'INSUFFICIENT';

const MIN_CELL_REQUESTS = 2;
const MIN_PREDICTION_HISTORY_DAYS = 7;
const MIN_PREDICTION_SAMPLES = 20;

export function classifyDemandBand(requestCount: number, maxCount: number): DemandBand {
  if (requestCount < MIN_CELL_REQUESTS) return 'INSUFFICIENT';
  if (maxCount < MIN_CELL_REQUESTS) return 'INSUFFICIENT';
  const ratio = requestCount / maxCount;
  if (ratio >= 0.66) return 'HIGH';
  if (ratio >= 0.33) return 'MODERATE';
  return 'LOW';
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function buildPositioningSuggestions(params: {
  cells: Array<{ label: string; band: DemandBand; latitude: number; longitude: number; requestCount: number }>;
  driverLat?: number | null;
  driverLng?: number | null;
}): Array<{ message: string; label: string; band: DemandBand; distanceKm: number | null }> {
  const ranked = params.cells
    .filter((c) => c.band === 'HIGH' || c.band === 'MODERATE')
    .sort((a, b) => b.requestCount - a.requestCount)
    .slice(0, 3);
  return ranked.map((c) => {
    let distanceKm: number | null = null;
    if (
      Number.isFinite(params.driverLat) &&
      Number.isFinite(params.driverLng) &&
      params.driverLat != null &&
      params.driverLng != null
    ) {
      distanceKm =
        Math.round(
          haversineKm(
            { lat: params.driverLat, lng: params.driverLng },
            { lat: c.latitude, lng: c.longitude }
          ) * 10
        ) / 10;
    }
    const message =
      c.band === 'HIGH'
        ? `Demand is currently higher around ${c.label}.`
        : `Bookings are moderately active near ${c.label}.`;
    return { message, label: c.label, band: c.band, distanceKm };
  });
}

async function historicalHourlyDemand(nowMs: number): Promise<{
  samples: number;
  predictedBand: DemandBand | null;
  note: string;
}> {
  const dayMs = 24 * 60 * 60 * 1000;
  const since = nowMs - MIN_PREDICTION_HISTORY_DAYS * dayMs;
  const snap = await db
    .collection('trips')
    .where('createdAt', '>=', since)
    .limit(400)
    .get()
    .catch(() => null);
  const docs = snap?.docs || [];
  if (docs.length < MIN_PREDICTION_SAMPLES) {
    return {
      samples: docs.length,
      predictedBand: null,
      note: `Need ≥${MIN_PREDICTION_SAMPLES} trip samples over ${MIN_PREDICTION_HISTORY_DAYS} days for predictions. Have ${docs.length}.`,
    };
  }
  const targetHour = new Date(nowMs).getUTCHours();
  const targetDow = new Date(nowMs).getUTCDay();
  let sameSlot = 0;
  for (const d of docs) {
    const created = Number(d.data().createdAt || 0);
    if (!created) continue;
    const dt = new Date(created);
    if (dt.getUTCHours() === targetHour && dt.getUTCDay() === targetDow) sameSlot += 1;
  }
  const predictedBand: DemandBand =
    sameSlot >= 12 ? 'HIGH' : sameSlot >= 5 ? 'MODERATE' : sameSlot >= 2 ? 'LOW' : 'INSUFFICIENT';
  return {
    samples: docs.length,
    predictedBand: predictedBand === 'INSUFFICIENT' ? null : predictedBand,
    note:
      predictedBand === 'INSUFFICIENT' || predictedBand == null
        ? 'Historical slot activity is too thin to publish a prediction.'
        : 'Predicted band is historical same-hour/day activity — not a guarantee of work.',
  };
}

export async function getDriverDemandIntelligence(params: {
  driverUid: string;
  latitude?: number | null;
  longitude?: number | null;
}) {
  const base = await getDemandSummary();
  const areas = base.areas ?? [];
  const maxCount = Math.max(0, ...areas.map((a) => a.requestCount || 0));
  const cells = areas.map((a) => {
    const requestCount = a.requestCount || 0;
    const band = classifyDemandBand(requestCount, maxCount);
    return {
      label: a.label,
      requestCount,
      latitude: a.latitude,
      longitude: a.longitude,
      band,
      confidence:
        requestCount >= 10 ? 'HIGH' : requestCount >= 5 ? 'MEDIUM' : requestCount >= 2 ? 'LOW' : 'NONE',
      // Never invent waiting times without supply samples.
      estimatedWaitMinutes: null as number | null,
    };
  });

  const suggestions = buildPositioningSuggestions({
    cells,
    driverLat: params.latitude,
    driverLng: params.longitude,
  });

  const prediction = await historicalHourlyDemand(Date.now());
  const insufficientData = !base.sufficient || cells.length === 0;

  return {
    currentDemand: {
      windowHours: base.windowHours,
      cells,
      insufficientData,
      status: insufficientData ? 'INSUFFICIENT_DATA' : 'AVAILABLE',
    },
    predictedDemand: {
      available: prediction.predictedBand != null,
      band: prediction.predictedBand,
      samples: prediction.samples,
      note: prediction.note,
      disclaimer: 'Predictions are not guaranteed work.',
    },
    suggestions: insufficientData ? [] : suggestions,
    safetyNote:
      'Do not interact with the map while driving. Never speed, park illegally, or enter restricted areas based on demand tips.',
    lastUpdated: base.generatedAt ?? Date.now(),
    freshnessNote: `Aggregated last ${base.windowHours}h request cells — privacy-thresholded, not live passenger pins.`,
    minCellRequests: MIN_CELL_REQUESTS,
    note: insufficientData
      ? 'Insufficient aggregated demand evidence. No fabricated heatmap activity.'
      : 'Demand bands are relative within the current window. Exact booking counts may be withheld when sparse.',
  };
}

export async function getAdminDemandIntelligence() {
  const current = await getDemandSummary();
  const since24 = Date.now() - 24 * 60 * 60 * 1000;
  const trips24 = await db.collection('trips').where('createdAt', '>=', since24).limit(500).get().catch(() => null);
  const docs = trips24?.docs || [];
  let completed = 0;
  let cancelled = 0;
  let requested = 0;
  for (const d of docs) {
    const st = String(d.data().status || '').toUpperCase();
    if (st === 'COMPLETED') completed += 1;
    else if (st.includes('CANCEL')) cancelled += 1;
    else requested += 1;
  }
  const onlineDrivers = await db
    .collection('users')
    .where('role', 'in', ['DRIVER', 'TAXI_DRIVER'])
    .where('isOnline', '==', true)
    .limit(200)
    .get()
    .catch(() => null);
  const supply = onlineDrivers?.size ?? null;
  const demandCount = (current.areas || []).reduce((s, a) => s + (a.requestCount || 0), 0);
  return {
    zones: current.areas || [],
    windowHours: current.windowHours,
    last24h: {
      sampledTrips: docs.length,
      completed,
      cancelled,
      openOrOther: requested,
    },
    supplyOnlineDrivers: supply,
    demandRequestCells: demandCount,
    demandSupplyRatio:
      supply && supply > 0 ? Math.round((demandCount / supply) * 100) / 100 : null,
    privacyNote: 'Aggregated zones only — no individual passenger identities or exact private pin dumps.',
    insufficientData: !current.sufficient,
    generatedAt: Date.now(),
  };
}
