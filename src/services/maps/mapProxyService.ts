/**
 * Phase 0 maps proxy: server-side Nominatim-compatible geocode + OSRM-compatible routing
 * with in-memory cache and per-uid rate limits. No paid keys.
 */

import {
  mapsUpstreamMode,
  geocodeBaseUrl,
  routeBaseUrl,
  mapsUserAgent,
  isEmulatorPilotRuntime
} from './mapProviderConfig';
import { buildCategorySearchQuery, PLACE_CATEGORIES, resolvePlaceCategory } from './placesCategories';

export class MapsProxyError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type CacheEntry = { expiresAt: number; value: unknown };
const cache = new Map<string, CacheEntry>();

const GEOCODE_TTL_MS = 30 * 60 * 1000;
const ROUTE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE = 2000;

/** Per-uid sliding window: max requests per minute for maps proxy. */
const uidHits = new Map<string, number[]>();
const PER_UID_PER_MIN = 30;

/** Global upstream spacing for public Nominatim/OSRM (pilot). */
let lastUpstreamAt = 0;
const UPSTREAM_MIN_GAP_MS = 1100;

function cacheGet<T>(key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value as T;
}

function cacheSet(key: string, value: unknown, ttlMs: number) {
  if (cache.size > MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  cache.set(key, { expiresAt: Date.now() + ttlMs, value });
}

function assertUpstreamAllowed() {
  if (mapsUpstreamMode() === 'DISABLED') {
    throw new MapsProxyError(
      503,
      'MAPS_UPSTREAM_NOT_CONFIGURED',
      'Map geocode/route upstream is not configured. Phase 1 hosted providers are deferred.'
    );
  }
}

function assertUidRateLimit(uid: string) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const prev = (uidHits.get(uid) || []).filter((t) => t > windowStart);
  if (prev.length >= PER_UID_PER_MIN) {
    throw new MapsProxyError(429, 'MAPS_RATE_LIMITED', 'Too many map requests. Wait a moment and try again.');
  }
  prev.push(now);
  uidHits.set(uid, prev);
}

async function throttleUpstream() {
  const wait = UPSTREAM_MIN_GAP_MS - (Date.now() - lastUpstreamAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastUpstreamAt = Date.now();
}

async function fetchText(url: string): Promise<{ status: number; body: string }> {
  await throttleUpstream();
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': mapsUserAgent(),
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(12_000)
  });
  const body = await res.text();
  return { status: res.status, body };
}

export interface GeocodePrediction {
  placeId: string;
  primaryText: string;
  secondaryText: string;
  fullText: string;
  lat: number | null;
  lng: number | null;
  osmType: string | null;
  osmId: string | null;
}

function buildLookupId(osmType: string | null | undefined, osmId: string | null | undefined): string | null {
  if (!osmType || !osmId) return null;
  const t = osmType.toLowerCase();
  const prefix = t === 'node' ? 'N' : t === 'way' ? 'W' : t === 'relation' ? 'R' : null;
  if (!prefix || !/^\d+$/.test(osmId)) return null;
  return `${prefix}${osmId}`;
}

export async function geocodeSearch(uid: string, query: string, countryCodes = 'za'): Promise<{
  state: 'IDLE' | 'RESULTS' | 'EMPTY' | 'FAILED';
  predictions: GeocodePrediction[];
  cached: boolean;
  attribution: string;
}> {
  assertUpstreamAllowed();
  assertUidRateLimit(uid);
  const q = query.trim();
  if (!q) return { state: 'IDLE', predictions: [], cached: false, attribution: '© OpenStreetMap contributors' };

  const cacheKey = `search:${countryCodes}:${q.toLowerCase()}`;
  const cached = cacheGet<GeocodePrediction[]>(cacheKey);
  if (cached) {
    return {
      state: cached.length ? 'RESULTS' : 'EMPTY',
      predictions: cached,
      cached: true,
      attribution: '© OpenStreetMap contributors'
    };
  }

  const url =
    `${geocodeBaseUrl()}/search?q=${encodeURIComponent(q)}` +
    `&format=json&addressdetails=1&limit=5&countrycodes=${encodeURIComponent(countryCodes)}`;

  try {
    const { status, body } = await fetchText(url);
    if (status !== 200) {
      return { state: 'FAILED', predictions: [], cached: false, attribution: '© OpenStreetMap contributors' };
    }
    const arr = JSON.parse(body) as any[];
    const predictions: GeocodePrediction[] = [];
    for (const obj of arr) {
      const osmType = String(obj.osm_type || 'node');
      const osmId = String(obj.osm_id || '');
      const placeId = buildLookupId(osmType, osmId);
      if (!placeId) continue;
      const display = String(obj.display_name || q);
      const parts = display.split(',');
      const lat = obj.lat != null ? Number(obj.lat) : null;
      const lng = obj.lon != null ? Number(obj.lon) : null;
      predictions.push({
        placeId,
        primaryText: (parts[0] || display).trim(),
        secondaryText: parts.slice(1).join(',').trim() || 'South Africa',
        fullText: display,
        lat: Number.isFinite(lat as number) ? lat : null,
        lng: Number.isFinite(lng as number) ? lng : null,
        osmType,
        osmId
      });
    }
    cacheSet(cacheKey, predictions, GEOCODE_TTL_MS);
    return {
      state: predictions.length ? 'RESULTS' : 'EMPTY',
      predictions,
      cached: false,
      attribution: '© OpenStreetMap contributors'
    };
  } catch {
    return { state: 'FAILED', predictions: [], cached: false, attribution: '© OpenStreetMap contributors' };
  }
}

export async function geocodeReverse(uid: string, lat: number, lng: number): Promise<{
  address: string;
  lat: number;
  lng: number;
  cached: boolean;
  attribution: string;
}> {
  assertUpstreamAllowed();
  assertUidRateLimit(uid);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new MapsProxyError(400, 'BAD_COORDINATES', 'Valid lat and lng are required.');
  }
  const cacheKey = `rev:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached = cacheGet<{ address: string }>(cacheKey);
  if (cached) {
    return { address: cached.address, lat, lng, cached: true, attribution: '© OpenStreetMap contributors' };
  }

  const url = `${geocodeBaseUrl()}/reverse?lat=${lat}&lon=${lng}&format=json`;
  try {
    const { status, body } = await fetchText(url);
    let address = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    if (status === 200) {
      const obj = JSON.parse(body);
      if (obj.display_name) address = String(obj.display_name);
    }
    cacheSet(cacheKey, { address }, GEOCODE_TTL_MS);
    return { address, lat, lng, cached: false, attribution: '© OpenStreetMap contributors' };
  } catch {
    return {
      address: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
      lat,
      lng,
      cached: false,
      attribution: '© OpenStreetMap contributors'
    };
  }
}

export async function geocodeLookup(uid: string, osmIds: string): Promise<{
  address: string;
  lat: number;
  lng: number;
  cached: boolean;
  attribution: string;
}> {
  assertUpstreamAllowed();
  assertUidRateLimit(uid);
  const id = osmIds.trim().toUpperCase();
  if (!/^[NWR]\d+$/.test(id)) {
    throw new MapsProxyError(400, 'BAD_OSM_ID', 'osmIds must look like N123, W456 or R789.');
  }
  const cacheKey = `lookup:${id}`;
  const cached = cacheGet<{ address: string; lat: number; lng: number }>(cacheKey);
  if (cached) {
    return { ...cached, cached: true, attribution: '© OpenStreetMap contributors' };
  }

  const url = `${geocodeBaseUrl()}/lookup?osm_ids=${encodeURIComponent(id)}&format=json`;
  const { status, body } = await fetchText(url);
  if (status !== 200) {
    throw new MapsProxyError(502, 'GEOCODE_UPSTREAM_FAILED', 'Place lookup failed upstream.');
  }
  const arr = JSON.parse(body) as any[];
  if (!arr.length) {
    throw new MapsProxyError(404, 'PLACE_NOT_FOUND', 'Place not found.');
  }
  const obj = arr[0];
  const lat = Number(obj.lat);
  const lng = Number(obj.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new MapsProxyError(502, 'GEOCODE_UPSTREAM_FAILED', 'Place lookup missing coordinates.');
  }
  const resolved = { address: String(obj.display_name || id), lat, lng };
  cacheSet(cacheKey, resolved, GEOCODE_TTL_MS);
  return { ...resolved, cached: false, attribution: '© OpenStreetMap contributors' };
}

export interface RoutePoint {
  latitude: number;
  longitude: number;
}

function haversineMeters(a: RoutePoint, b: RoutePoint): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function straightLineFallback(origin: RoutePoint, destination: RoutePoint) {
  const distanceMeters = Math.round(haversineMeters(origin, destination));
  const durationSeconds = Math.max(60, Math.round((distanceMeters / 1000) * 120));
  return {
    polylinePoints: [origin, destination],
    distanceMeters,
    durationSeconds,
    distanceText: `Straight-line ${(distanceMeters / 1000).toFixed(1)} km (not a verified road route)`,
    durationText: `Rough ${Math.max(1, Math.round(durationSeconds / 60))} mins`,
    isEstimated: true,
    isStraightLineFallback: true,
    verifiedRoadRoute: false,
    sourceLabel: 'Straight-line estimate — not a verified road route',
    steps: [] as RouteStep[],
    nextInstruction: null as string | null,
    distanceToNextMeters: null as number | null,
    cached: false
  };
}

export async function routeDriving(
  uid: string,
  origin: RoutePoint,
  destination: RoutePoint,
  waypoints: RoutePoint[] = []
) {
  assertUpstreamAllowed();
  assertUidRateLimit(uid);

  const via = waypoints.slice(0, 5);
  const path = [origin, ...via, destination]
    .map((p) => `${p.longitude},${p.latitude}`)
    .join(';');
  const cacheKey = `route:${path}`;
  const cached = cacheGet<ReturnType<typeof straightLineFallback> & { verifiedRoadRoute: boolean }>(cacheKey);
  if (cached) return { ...cached, cached: true };

  const alternatives = via.length === 0 ? 'true' : 'false';
  const url =
    `${routeBaseUrl()}/route/v1/driving/${path}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=${alternatives}`;

  try {
    let upstream: { status: number; body: string } | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        upstream = await fetchText(url);
        if (upstream.status === 200) break;
      } catch {
        upstream = null;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!upstream || upstream.status !== 200) {
      return straightLineFallback(origin, destination);
    }
    const { body } = upstream;
    const json = JSON.parse(body);
    const routes = json.routes;
    if (!Array.isArray(routes) || !routes.length) {
      return straightLineFallback(origin, destination);
    }
    const route = routes[0];
    const distanceMeters = Math.round(Number(route.distance) || 0);
    const durationSeconds = Math.round(Number(route.duration) || 0);
    const coords = route.geometry?.coordinates;
    const polylinePoints: RoutePoint[] = [];
    if (Array.isArray(coords)) {
      for (const c of coords) {
        polylinePoints.push({ longitude: Number(c[0]), latitude: Number(c[1]) });
      }
    }
    if (polylinePoints.length < 2) {
      return straightLineFallback(origin, destination);
    }
    const steps = extractOsrmSteps(route);
    const result = {
      polylinePoints,
      distanceMeters,
      durationSeconds,
      distanceText: `${(distanceMeters / 1000).toFixed(1)} km`,
      durationText: durationSeconds < 60 ? '1 min' : `${Math.round(durationSeconds / 60)} mins`,
      isEstimated: false,
      isStraightLineFallback: false,
      verifiedRoadRoute: true,
      sourceLabel: 'Primary road route (proxied)',
      steps,
      nextInstruction: steps[0]?.instruction ?? null,
      distanceToNextMeters: steps[0]?.distanceMeters ?? null,
      cached: false
    };
    cacheSet(cacheKey, result, ROUTE_TTL_MS);
    return result;
  } catch {
    return straightLineFallback(origin, destination);
  }
}

export type RouteStep = {
  instruction: string;
  distanceMeters: number;
  durationSeconds: number;
  latitude: number;
  longitude: number;
  maneuverType: string;
};

function extractOsrmSteps(route: any): RouteStep[] {
  const out: RouteStep[] = [];
  const legs = route?.legs;
  if (!Array.isArray(legs)) return out;
  for (const leg of legs) {
    const steps = leg?.steps;
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const man = step?.maneuver || {};
      const loc = Array.isArray(man.location) ? man.location : null;
      const modifier = man.modifier ? String(man.modifier) : '';
      const type = man.type ? String(man.type) : 'turn';
      const name = step?.name ? String(step.name) : '';
      const instruction =
        [type.replace(/_/g, ' '), modifier, name ? `onto ${name}` : '']
          .filter(Boolean)
          .join(' ')
          .trim() || 'Continue';
      out.push({
        instruction,
        distanceMeters: Math.round(Number(step.distance) || 0),
        durationSeconds: Math.round(Number(step.duration) || 0),
        latitude: loc ? Number(loc[1]) : 0,
        longitude: loc ? Number(loc[0]) : 0,
        maneuverType: type
      });
    }
  }
  return out.filter((s) => s.maneuverType !== 'arrive' || out.length === 1);
}

/** OSMF tile policy asks caches to honour headers or keep tiles at least 7 days. */
const TILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TILE_MAX_CACHE = 512;
const tileCache = new Map<string, { expiresAt: number; bytes: Buffer; contentType: string }>();

/**
 * OpenStreetMap Standard (Carto) raster tiles.
 * Esri World Street Map was the previous upstream; it renders as an illustrated beige street map.
 * Clients still load tiles only through this Elite Go proxy — they never call OSM or Esri directly.
 */
function osmStandardTileUrl(z: number, x: number, y: number): string {
  return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
}

function isPng(bytes: Buffer): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  );
}

/**
 * Pilot basemap tile proxy: phones/web load tiles via Elite Go API → OSM Standard.
 * Avoids on-device CDN blocks and keeps provider keys off clients.
 * No auth — osmdroid cannot attach Bearer; gated to emulator/pilot runtime + IP rate limit.
 */
export async function fetchBasemapTile(
  z: number,
  x: number,
  y: number
): Promise<{ bytes: Buffer; contentType: string; cached: boolean }> {
  if (!isEmulatorPilotRuntime()) {
    throw new MapsProxyError(
      503,
      'MAPS_TILE_PROXY_DISABLED',
      'Basemap tile proxy is only available in EMULATOR_PILOT / MAPS_ALLOW_PUBLIC_UPSTREAM.'
    );
  }
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) {
    throw new MapsProxyError(400, 'BAD_TILE', 'Tile z/x/y must be integers.');
  }
  if (z < 1 || z > 19 || x < 0 || y < 0) {
    throw new MapsProxyError(400, 'BAD_TILE', 'Tile coordinates out of range.');
  }
  const maxIndex = 2 ** z;
  if (x >= maxIndex || y >= maxIndex) {
    throw new MapsProxyError(400, 'BAD_TILE', 'Tile x/y exceed zoom bounds.');
  }

  const key = `tile:${z}:${x}:${y}`;
  const hit = tileCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return { bytes: hit.bytes, contentType: hit.contentType, cached: true };
  }

  // Do not use Nominatim throttleUpstream — tiles need parallel viewport fetches.
  const url = osmStandardTileUrl(z, x, y);
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': mapsUserAgent(),
      Accept: 'image/png,image/*;q=0.8,*/*;q=0.5'
    },
    signal: AbortSignal.timeout(12_000)
  });
  if (!res.ok) {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_FAILED', `Upstream tile HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || 'image/png';
  const ab = await res.arrayBuffer();
  const bytes = Buffer.from(ab);
  if (bytes.length < 64 || !isPng(bytes)) {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_EMPTY', 'Upstream returned an empty or stub tile.');
  }
  if (tileCache.size >= TILE_MAX_CACHE) {
    const first = tileCache.keys().next().value;
    if (first) tileCache.delete(first);
  }
  tileCache.set(key, { expiresAt: Date.now() + TILE_TTL_MS, bytes, contentType });
  return { bytes, contentType, cached: false };
}

export async function placesCategorySearch(
  uid: string,
  categoryId: string,
  nearText?: string,
  countryCodes = 'za'
) {
  const category = resolvePlaceCategory(categoryId);
  if (!category) {
    throw new MapsProxyError(400, 'UNKNOWN_PLACE_CATEGORY', 'Unknown place category.');
  }
  const query = buildCategorySearchQuery(categoryId, nearText);
  const result = await geocodeSearch(uid, query, countryCodes);
  return {
    ...result,
    category,
    inventsOpeningHours: false,
    inventsEntrances: false,
    note: 'Results are geocode matches only. Opening hours and entrances are not invented.',
  };
}

export function listPlaceCategories() {
  return {
    categories: PLACE_CATEGORIES,
    inventsOpeningHours: false,
    inventsEntrances: false,
  };
}

/** Test helpers */
export function __mapsCacheSizeForTests() {
  return cache.size;
}
export function __clearMapsCachesForTests() {
  cache.clear();
  uidHits.clear();
  tileCache.clear();
  lastUpstreamAt = 0;
}
