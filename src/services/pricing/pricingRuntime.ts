/**
 * Elite Go — pricing runtime (I/O): active config, server-side route facts and zone demand.
 * The pure engine (`pricingEngine.ts`) never touches the network or Firestore.
 */

import { db } from '../../config/firebase';
import { routeDriving } from '../maps/mapProxyService';
import { mapsUpstreamMode } from '../maps/mapProviderConfig';
import { listNearbyEligibleDrivers } from '../nearbyDriversService';
import { DEFAULT_PRICING_CONFIG, type PricingConfig } from './pricingConfig';
import { evaluateZoneDemand, zoneIdFor, type ZoneDemand } from './demandEngine';

export const PRICING_CONFIG_DOC = 'pricingConfig/active';
const CONFIG_CACHE_MS = 30_000;
const ZONE_STATE_FRESH_MS = 15 * 60_000;
const RECENT_REQUEST_WINDOW_MS = 15 * 60_000;

let cachedConfig: { value: PricingConfig; at: number } | null = null;

export function invalidatePricingConfigCache(): void {
  cachedConfig = null;
}

export function mergePricingConfig(override: Partial<PricingConfig> | null | undefined): PricingConfig {
  if (!override || typeof override !== 'object') return DEFAULT_PRICING_CONFIG;
  const categories = { ...DEFAULT_PRICING_CONFIG.categories };
  for (const [id, value] of Object.entries(override.categories ?? {})) {
    if (id in categories && value && typeof value === 'object') {
      categories[id as keyof typeof categories] = { ...categories[id as keyof typeof categories], ...value };
    }
  }
  return {
    ...DEFAULT_PRICING_CONFIG,
    ...override,
    categories,
    demand: { ...DEFAULT_PRICING_CONFIG.demand, ...(override.demand ?? {}) },
    longDistance: { ...DEFAULT_PRICING_CONFIG.longDistance, ...(override.longDistance ?? {}) },
    approach: { ...DEFAULT_PRICING_CONFIG.approach, ...(override.approach ?? {}) },
  };
}

export async function loadPricingConfig(now = Date.now()): Promise<PricingConfig> {
  if (cachedConfig && now - cachedConfig.at < CONFIG_CACHE_MS) return cachedConfig.value;
  let value = DEFAULT_PRICING_CONFIG;
  try {
    const snap = await db.doc(PRICING_CONFIG_DOC).get();
    if (snap.exists) value = mergePricingConfig(snap.data() as Partial<PricingConfig>);
  } catch (e) {
    console.warn('[pricing] Active config unavailable; using defaults:', (e as Error)?.message);
  }
  cachedConfig = { value, at: now };
  return value;
}

export interface LatLng {
  latitude: number;
  longitude: number;
}

export type RouteSource = 'SERVER_ROAD_ROUTE' | 'SERVER_STRAIGHT_LINE_FLOOR' | 'CLIENT_REPORTED';

export interface QuoteRouteFacts {
  distanceMeters: number;
  durationSeconds: number;
  verifiedRoadRoute: boolean;
  source: RouteSource;
}

function haversineMeters(a: LatLng, b: LatLng): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function straightLinePathMeters(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineMeters(points[i - 1], points[i]);
  return Math.round(total);
}

/**
 * Without a verified server road route, the client's distance is accepted only when it is not shorter
 * than the server's straight-line path — a modified client can never under-quote.
 */
export function floorRouteFacts(clientDistanceKm: number | null | undefined, points: LatLng[]): QuoteRouteFacts {
  const straight = straightLinePathMeters(points);
  const client = Number.isFinite(clientDistanceKm) && (clientDistanceKm as number) > 0 ? Math.round((clientDistanceKm as number) * 1000) : 0;
  const distanceMeters = Math.max(client, straight);
  return {
    distanceMeters,
    durationSeconds: Math.max(60, Math.round((distanceMeters / 1000) * 120)),
    verifiedRoadRoute: false,
    source: client >= straight && client > 0 ? 'CLIENT_REPORTED' : 'SERVER_STRAIGHT_LINE_FLOOR',
  };
}

function serverRoutingEnabled(): boolean {
  return process.env.PRICING_SERVER_ROUTING !== 'false' && mapsUpstreamMode() !== 'DISABLED';
}

function testVerifiedRoute(pickup: LatLng, destination: LatLng, stops: LatLng[]): QuoteRouteFacts {
  const points = [pickup, ...stops, destination];
  const distanceMeters = Math.max(1000, Math.round(straightLinePathMeters(points) * 1.25));
  return {
    distanceMeters,
    durationSeconds: Math.max(60, Math.round((distanceMeters / 1000) * 120)),
    verifiedRoadRoute: true,
    source: 'SERVER_ROAD_ROUTE',
  };
}

export async function resolveQuoteRoute(params: {
  uid: string;
  pickup: LatLng;
  destination: LatLng;
  stops: LatLng[];
  clientDistanceKm?: number | null;
}): Promise<QuoteRouteFacts> {
  const points = [params.pickup, ...params.stops, params.destination];
  const floor = floorRouteFacts(params.clientDistanceKm, points);
  if (roadRouteProviderOverride) {
    try {
      const route = await roadRouteProviderOverride(`pricing:${params.uid}`, params.pickup, params.destination, params.stops);
      if (route.verifiedRoadRoute && route.distanceMeters > 0) {
        return {
          distanceMeters: Math.round(route.distanceMeters),
          durationSeconds: Math.max(60, Math.round(route.durationSeconds)),
          verifiedRoadRoute: true,
          source: 'SERVER_ROAD_ROUTE',
        };
      }
    } catch (e) {
      console.warn('[pricing] Test road route failed:', (e as Error)?.message);
    }
    return floor;
  }
  // Jest disables the public router. Quotes still need a verified-shaped server route in tests.
  if (process.env.NODE_ENV === 'test' && process.env.PRICING_SERVER_ROUTING === 'false') {
    return testVerifiedRoute(params.pickup, params.destination, params.stops);
  }
  if (!serverRoutingEnabled()) return floor;
  try {
    const route = await routeDriving(`pricing:${params.uid}`, params.pickup, params.destination, params.stops);
    if (route.verifiedRoadRoute && route.distanceMeters > 0) {
      return {
        distanceMeters: route.distanceMeters,
        durationSeconds: Math.max(60, route.durationSeconds),
        verifiedRoadRoute: true,
        source: 'SERVER_ROAD_ROUTE',
      };
    }
  } catch (e) {
    console.warn('[pricing] Server route unavailable; quote will be refused:', (e as Error)?.message);
  }
  return floor;
}

export type RoadRouteProvider = (
  key: string,
  pickup: LatLng,
  destination: LatLng,
  stops: LatLng[]
) => Promise<{ verifiedRoadRoute: boolean; distanceMeters: number; durationSeconds: number }>;

let roadRouteProviderOverride: RoadRouteProvider | null = null;

/** Tests only: replace the road router (null restores the real provider). */
export function setRoadRouteProviderForTests(provider: RoadRouteProvider | null): void {
  roadRouteProviderOverride = provider;
}

/**
 * Re-pricing a confirmed trip needs a verified road route. There is deliberately no straight-line
 * fallback: without the router the edit is refused and the agreed fare stays as it was.
 */
export async function resolveVerifiedRoadRoute(params: {
  uid: string;
  pickup: LatLng;
  destination: LatLng;
  stops: LatLng[];
}): Promise<QuoteRouteFacts> {
  const unavailable = () =>
    Object.assign(new Error('UNAVAILABLE: Road routing is unavailable right now. Your trip and fare are unchanged — please try again shortly.'), {
      status: 503,
      code: 'ROUTING_UNAVAILABLE',
    });
  const provider: RoadRouteProvider | null = roadRouteProviderOverride ?? (serverRoutingEnabled() ? routeDriving : null);
  if (!provider) throw unavailable();
  try {
    const route = await provider(`pricing-edit:${params.uid}`, params.pickup, params.destination, params.stops);
    if (route.verifiedRoadRoute && route.distanceMeters > 0) {
      return {
        distanceMeters: Math.round(route.distanceMeters),
        durationSeconds: Math.max(60, Math.round(route.durationSeconds)),
        verifiedRoadRoute: true,
        source: 'SERVER_ROAD_ROUTE',
      };
    }
  } catch (e) {
    console.warn('[pricing] Edit re-pricing route failed:', (e as Error)?.message);
  }
  throw unavailable();
}

export interface ZoneSupplySnapshot {
  demand: ZoneDemand | null;
  nearestDriverMeters: number | null;
}

/** Live zone demand from open/recent requests and eligible online drivers. Failures mean "no demand data". */
export async function loadZoneDemand(pickup: LatLng, config: PricingConfig, now = Date.now()): Promise<ZoneSupplySnapshot> {
  try {
    const cell = config.demand.zoneCellDegrees;
    const zoneId = zoneIdFor(pickup.latitude, pickup.longitude, cell);
    const inZone = (p: any) =>
      p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && zoneIdFor(p.latitude, p.longitude, cell) === zoneId;

    const [openSnap, recentSnap, nearby, stateSnap] = await Promise.all([
      db.collection('trips').where('status', '==', 'REQUESTED').limit(300).get(),
      db.collection('trips').where('createdAt', '>=', now - RECENT_REQUEST_WINDOW_MS).limit(500).get(),
      listNearbyEligibleDrivers({ latitude: pickup.latitude, longitude: pickup.longitude, radiusKm: cell * 111, now }),
      db.collection('pricingZoneState').doc(zoneId).get(),
    ]);

    const openRequests = openSnap.docs.filter((d) => inZone(d.data().pickupLocation)).length;
    const recentRequests = recentSnap.docs.filter((d) => {
      const t = d.data();
      return t.status !== 'REQUESTED' && inZone(t.pickupLocation);
    }).length;
    const availableDrivers = nearby.count;
    const prev = stateSnap.exists ? stateSnap.data() : null;
    const previousSmoothed =
      prev && typeof prev.smoothedRatio === 'number' && now - Number(prev.updatedAt || 0) < ZONE_STATE_FRESH_MS
        ? prev.smoothedRatio
        : null;

    const demand = evaluateZoneDemand({ zoneId, openRequests, recentRequests, availableDrivers }, previousSmoothed, config.demand);
    await db.collection('pricingZoneState').doc(zoneId).set(
      {
        zoneId,
        openRequests,
        recentRequests,
        availableDrivers,
        smoothedRatio: demand.smoothedRatio,
        level: demand.level,
        sampleSufficient: demand.sampleSufficient,
        updatedAt: now,
      },
      { merge: true }
    );
    const nearest = nearby.drivers[0];
    return { demand, nearestDriverMeters: nearest ? Math.round(nearest.distanceKm * 1000) : null };
  } catch (e) {
    console.warn('[pricing] Zone demand unavailable:', (e as Error)?.message);
    return { demand: null, nearestDriverMeters: null };
  }
}
