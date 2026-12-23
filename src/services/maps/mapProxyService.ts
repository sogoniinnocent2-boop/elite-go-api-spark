/**
 * Phase 0 maps proxy: server-side Nominatim-compatible geocode + OSRM-compatible routing
 * with in-memory cache and per-uid rate limits. No paid keys.
 */

import {
  mapsUpstreamMode,
  geocodeBaseUrl,
  routeBaseUrl,
  mapsUserAgent,
  isEmulatorPilotRuntime,
  geoapifyActive
} from './mapProviderConfig';
import { buildCategorySearchQuery, PLACE_CATEGORIES, resolvePlaceCategory } from './placesCategories';
import {
  GEOAPIFY_ATTRIBUTION,
  geoapifyReverse,
  geoapifyRoute,
  geoapifySearch,
  geoapifyTile
} from './geoapifyClient';
import { __resetGeoapifyUsageForTests, geoapifyUsageSnapshot } from './geoapifyUsage';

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

/**
 * How precisely a geocode result pins the thing the user typed.
 * ADDRESS = a mapped house/building address; STREET = the road segment only (pin is NOT the property);
 * AREA = suburb/town/city centre; PLACE = a named place/POI.
 */
export type GeocodePrecision = 'ADDRESS' | 'STREET' | 'AREA' | 'PLACE';

export interface GeocodePrediction {
  placeId: string;
  primaryText: string;
  secondaryText: string;
  fullText: string;
  lat: number | null;
  lng: number | null;
  osmType: string | null;
  osmId: string | null;
  precision: GeocodePrecision;
  /** True only when the typed house number equals the mapped house number. */
  houseNumberMatched: boolean;
}

const ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bst\.?(?=\s*(,|$))/gi, 'Street'],
  [/\brd\.?(?=\s*(,|$))/gi, 'Road'],
  [/\bave?\.?(?=\s*(,|$))/gi, 'Avenue'],
  [/\bdr\.?(?=\s*(,|$))/gi, 'Drive'],
  [/\bcres\.?(?=\s*(,|$))/gi, 'Crescent'],
  [/\bln\.?(?=\s*(,|$))/gi, 'Lane'],
  [/\bblvd\.?(?=\s*(,|$))/gi, 'Boulevard'],
];

/** Collapses whitespace, expands trailing street-type abbreviations ("Reitz St" -> "Reitz Street"). */
export function normaliseAddressQuery(raw: string): string {
  let q = String(raw || '').replace(/\s+/g, ' ').trim();
  for (const [re, full] of ABBREVIATIONS) q = q.replace(re, full);
  return q;
}

/** Pulls a leading house number ("69 Reitz Street", "No. 12A Main Rd") out of a query. Never invents one. */
export function parseLeadingHouseNumber(raw: string): { houseNumber: string | null; rest: string } {
  const q = String(raw || '').trim();
  const m = q.match(/^(?:no\.?\s*|number\s+)?(\d{1,5}[a-zA-Z]?)(?:\s*[-/]\s*\d{1,5}[a-zA-Z]?)?\s+([^\d,].*)$/i);
  if (!m) return { houseNumber: null, rest: q };
  return { houseNumber: m[1].toUpperCase(), rest: m[2].trim() };
}

function normaliseHouseNumber(value: unknown): string {
  return String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
}

function classifyPrecision(obj: any): GeocodePrecision {
  if (obj?.address?.house_number) return 'ADDRESS';
  const cls = String(obj?.class || '').toLowerCase();
  const addrType = String(obj?.addresstype || '').toLowerCase();
  if (cls === 'highway' || addrType === 'road') return 'STREET';
  if (cls === 'boundary' || cls === 'place') {
    if (['house', 'building', 'apartments'].includes(String(obj?.type || '').toLowerCase())) return 'ADDRESS';
    return 'AREA';
  }
  return 'PLACE';
}

function buildLookupId(osmType: string | null | undefined, osmId: string | null | undefined): string | null {
  if (!osmType || !osmId) return null;
  const t = osmType.toLowerCase();
  const prefix = t === 'node' ? 'N' : t === 'way' ? 'W' : t === 'relation' ? 'R' : null;
  if (!prefix || !/^\d+$/.test(osmId)) return null;
  return `${prefix}${osmId}`;
}

export type GeocodeFallback = 'NONE' | 'STREET_ONLY' | 'PARTIAL_ADDRESS';
export type GeocodeReason =
  | 'OK'
  | 'HOUSE_NUMBER_NOT_ON_MAP'
  | 'NO_MATCH'
  | 'UPSTREAM_ERROR';

export interface GeocodeSearchResult {
  state: 'IDLE' | 'RESULTS' | 'EMPTY' | 'FAILED';
  predictions: GeocodePrediction[];
  cached: boolean;
  attribution: string;
  /** Why the result is (or is not) trustworthy. Clients must surface `message` and never hide it. */
  reason: GeocodeReason;
  /** When true the returned pin is NOT confirmed to be the typed property; the user must place/confirm the pin. */
  needsPinConfirmation: boolean;
  requestedHouseNumber: string | null;
  fallback: GeocodeFallback;
  message: string | null;
}

const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

function activeGeocodeAttribution(): string {
  return geoapifyActive() ? GEOAPIFY_ATTRIBUTION : OSM_ATTRIBUTION;
}

function providerCachePrefix(): string {
  return geoapifyActive() ? 'geoapify' : 'pilot';
}

function rethrowMapsProviderError(err: unknown): void {
  const code = String((err as { code?: string; message?: string })?.code || (err as Error)?.message || '');
  if (code === 'MAPS_QUOTA_EXHAUSTED') {
    throw new MapsProxyError(
      429,
      'MAPS_QUOTA_EXHAUSTED',
      'Map search is paused because today’s usage limit was reached. Place the pin manually; confirmed booking coordinates are unchanged.'
    );
  }
  if (code === 'MAPS_PROVIDER_RATE_LIMITED') {
    throw new MapsProxyError(
      429,
      'MAPS_PROVIDER_RATE_LIMITED',
      'The map provider asked us to slow down. Wait a moment, or place the pin manually.'
    );
  }
  if (code === 'GEOAPIFY_KEY_MISSING') {
    throw new MapsProxyError(503, 'MAPS_UPSTREAM_NOT_CONFIGURED', 'Map provider is not configured.');
  }
}

function parseNominatimSearch(body: string, q: string, requestedHouseNumber: string | null): GeocodePrediction[] {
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
    const precision = classifyPrecision(obj);
    const mapped = obj?.address?.house_number;
    predictions.push({
      placeId,
      primaryText: (parts[0] || display).trim(),
      secondaryText: parts.slice(1).join(',').trim() || 'South Africa',
      fullText: display,
      lat: Number.isFinite(lat as number) ? lat : null,
      lng: Number.isFinite(lng as number) ? lng : null,
      osmType,
      osmId,
      precision,
      houseNumberMatched:
        !!requestedHouseNumber &&
        precision === 'ADDRESS' &&
        !!mapped &&
        normaliseHouseNumber(mapped) === normaliseHouseNumber(requestedHouseNumber)
    });
  }
  return predictions;
}

/**
 * Address/place search through the Elite Go proxy.
 *
 * Honesty rules (never relaxed):
 *  - Never returns the caller's own position or any invented coordinate.
 *  - A typed house number that is not mapped is reported (`HOUSE_NUMBER_NOT_ON_MAP`), the street-level result is
 *    labelled `STREET`, and `needsPinConfirmation` is set so the client forces manual pin confirmation.
 *  - Upstream failure is `FAILED` (never an empty/success look-alike).
 * Bounded fallback cascade (max 3 upstream calls): as typed -> without house number -> without leading segments.
 */
export async function geocodeSearch(uid: string, query: string, countryCodes = 'za'): Promise<GeocodeSearchResult> {
  assertUpstreamAllowed();
  assertUidRateLimit(uid);
  const base = {
    cached: false,
    attribution: activeGeocodeAttribution(),
    reason: 'OK' as GeocodeReason,
    needsPinConfirmation: false,
    requestedHouseNumber: null as string | null,
    fallback: 'NONE' as GeocodeFallback,
    message: null as string | null
  };
  const typed = String(query || '').trim();
  if (!typed) return { ...base, state: 'IDLE', predictions: [] };
  if (typed.length < 3) {
    return {
      ...base,
      state: 'IDLE',
      predictions: [],
      message: 'Type at least 3 characters, then search.'
    };
  }
  if (typed.length > 200) {
    throw new MapsProxyError(400, 'QUERY_TOO_LONG', 'Search text must be 200 characters or fewer.');
  }
  if (looksLikePhoneNumber(typed)) {
    throw new MapsProxyError(
      400,
      'QUERY_REJECTED',
      'Do not search with a phone number. Search a street, place or landmark, or drop a pin.'
    );
  }

  const q = normaliseAddressQuery(typed);
  const { houseNumber, rest } = parseLeadingHouseNumber(q);

  const cacheKey = `search2:${providerCachePrefix()}:${countryCodes}:${q.toLowerCase()}`;
  const cached = cacheGet<GeocodeSearchResult>(cacheKey);
  if (cached) return { ...cached, cached: true };

  const urlFor = (text: string) =>
    `${geocodeBaseUrl()}/search?q=${encodeURIComponent(text)}` +
    `&format=json&addressdetails=1&limit=5&countrycodes=${encodeURIComponent(countryCodes)}`;

  const attempts: Array<{ text: string; fallback: GeocodeFallback }> = [{ text: q, fallback: 'NONE' }];
  if (houseNumber) attempts.push({ text: rest, fallback: 'STREET_ONLY' });
  const segments = q.split(',').map((s) => s.trim()).filter(Boolean);
  if (segments.length > 2) {
    attempts.push({ text: segments.slice(-2).join(', '), fallback: 'PARTIAL_ADDRESS' });
  }

  try {
    for (const attempt of attempts) {
      let predictions: GeocodePrediction[] = [];
      if (geoapifyActive()) {
        predictions = await geoapifySearch(attempt.text, countryCodes, houseNumber);
      } else {
        const { status, body } = await fetchText(urlFor(attempt.text));
        if (status !== 200) {
          return {
            ...base,
            state: 'FAILED',
            predictions: [],
            reason: 'UPSTREAM_ERROR',
            message: 'Address search is temporarily unavailable. Please try again, or place the pin on the map.',
            requestedHouseNumber: houseNumber
          };
        }
        predictions = parseNominatimSearch(body, attempt.text, houseNumber);
      }
      if (!predictions.length) continue;

      const exact = predictions.some((p) => p.houseNumberMatched);
      let reason: GeocodeReason = 'OK';
      let needsPin = false;
      let message: string | null = null;
      if (houseNumber && !exact) {
        reason = 'HOUSE_NUMBER_NOT_ON_MAP';
        needsPin = true;
        message =
          `House number ${houseNumber} is not mapped for this street, so the pin shows the street only, ` +
          'not the exact property. Drag the pin to the correct spot before confirming.';
      } else if (attempt.fallback !== 'NONE') {
        needsPin = true;
        message = 'Only part of the address could be matched. Check the pin position before confirming.';
      } else if (predictions.every((p) => p.precision === 'AREA')) {
        needsPin = true;
        message = 'Only the area was found. Move the pin to the exact pickup or drop-off point.';
      }
      const result: GeocodeSearchResult = {
        ...base,
        state: 'RESULTS',
        predictions,
        reason,
        needsPinConfirmation: needsPin,
        requestedHouseNumber: houseNumber,
        fallback: houseNumber && !exact ? 'STREET_ONLY' : attempt.fallback,
        message
      };
      cacheSet(cacheKey, result, GEOCODE_TTL_MS);
      return result;
    }
    const empty: GeocodeSearchResult = {
      ...base,
      state: 'EMPTY',
      predictions: [],
      reason: 'NO_MATCH',
      needsPinConfirmation: true,
      requestedHouseNumber: houseNumber,
      message: 'No matching place was found. Check the spelling, or place the pin on the map manually.'
    };
    cacheSet(cacheKey, empty, GEOCODE_TTL_MS);
    return empty;
  } catch (err) {
    if (err instanceof MapsProxyError) throw err;
    try {
      rethrowMapsProviderError(err);
    } catch (mapped) {
      if (mapped instanceof MapsProxyError) throw mapped;
    }
    return {
      ...base,
      state: 'FAILED',
      predictions: [],
      reason: 'UPSTREAM_ERROR',
      message: 'Address search is temporarily unavailable. Please try again, or place the pin on the map.',
      requestedHouseNumber: houseNumber
    };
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
  if (!isValidWgs84(lat, lng)) {
    throw new MapsProxyError(400, 'BAD_COORDINATES', 'Valid lat and lng are required.');
  }
  const cacheKey = `rev:${providerCachePrefix()}:${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = cacheGet<{ address: string }>(cacheKey);
  if (cached) {
    return { address: cached.address, lat, lng, cached: true, attribution: activeGeocodeAttribution() };
  }

  const coordinateLabel = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  try {
    let address = coordinateLabel;
    if (geoapifyActive()) {
      const formatted = await geoapifyReverse(lat, lng);
      if (formatted) address = formatted;
    } else {
      const url = `${geocodeBaseUrl()}/reverse?lat=${lat}&lon=${lng}&format=json`;
      const { status, body } = await fetchText(url);
      if (status === 200) {
        const obj = JSON.parse(body);
        if (obj.display_name) address = String(obj.display_name);
      }
    }
    cacheSet(cacheKey, { address }, GEOCODE_TTL_MS);
    return { address, lat, lng, cached: false, attribution: activeGeocodeAttribution() };
  } catch (err) {
    if (err instanceof MapsProxyError) throw err;
    try {
      rethrowMapsProviderError(err);
    } catch (mapped) {
      if (mapped instanceof MapsProxyError) throw mapped;
    }
    return {
      address: coordinateLabel,
      lat,
      lng,
      cached: false,
      attribution: activeGeocodeAttribution()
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
  if (geoapifyActive()) {
    throw new MapsProxyError(
      400,
      'LOOKUP_USE_SEARCH_COORDINATES',
      'Use the coordinates returned by address search. Place lookup by OSM id is not used with the configured provider.'
    );
  }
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

export function isValidWgs84(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

export function looksLikePhoneNumber(raw: string): boolean {
  const compact = String(raw || '').replace(/[\s()-]/g, '');
  return /^(\+27|0)[6-8]\d{8}$/.test(compact);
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
  const points = [origin, ...waypoints.slice(0, 5), destination];
  if (points.some((p) => !isValidWgs84(p.latitude, p.longitude))) {
    throw new MapsProxyError(400, 'BAD_COORDINATES', 'Route coordinates must be valid latitude/longitude values.');
  }

  const via = waypoints.slice(0, 5);
  const path = [origin, ...via, destination]
    .map((p) => `${p.longitude},${p.latitude}`)
    .join(';');
  const cacheKey = `route:${providerCachePrefix()}:${path}`;
  const cached = cacheGet<ReturnType<typeof straightLineFallback> & { verifiedRoadRoute: boolean }>(cacheKey);
  if (cached) return { ...cached, cached: true };

  const alternatives = via.length === 0 ? 'true' : 'false';
  const url =
    `${routeBaseUrl()}/route/v1/driving/${path}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=${alternatives}`;

  try {
    if (geoapifyActive()) {
      const parsed = await geoapifyRoute(points);
      if (!parsed) return straightLineFallback(origin, destination);
      const result = {
        polylinePoints: parsed.polylinePoints,
        distanceMeters: parsed.distanceMeters,
        durationSeconds: parsed.durationSeconds,
        distanceText: `${(parsed.distanceMeters / 1000).toFixed(1)} km`,
        durationText: parsed.durationSeconds < 60 ? '1 min' : `${Math.round(parsed.durationSeconds / 60)} mins`,
        isEstimated: false,
        isStraightLineFallback: false,
        verifiedRoadRoute: true,
        sourceLabel: 'Primary road route (proxied)',
        steps: parsed.steps,
        nextInstruction: parsed.steps[0]?.instruction ?? null,
        distanceToNextMeters: parsed.steps[0]?.distanceMeters ?? null,
        cached: false,
        trafficAware: false
      };
      cacheSet(cacheKey, result, ROUTE_TTL_MS);
      return result;
    }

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
  } catch (err) {
    if (err instanceof MapsProxyError) throw err;
    try {
      rethrowMapsProviderError(err);
    } catch (mapped) {
      if (mapped instanceof MapsProxyError) throw mapped;
    }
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

const TILE_TTL_MS = 6 * 60 * 60 * 1000;
const TILE_MAX_CACHE = 512;
const tileCache = new Map<string, { expiresAt: number; bytes: Buffer; contentType: string }>();

/** Esri World Street Map — ArcGIS path is z/y/x. Used only as pilot upstream behind our proxy. */
function esriStreetTileUrl(z: number, x: number, y: number): string {
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`;
}

/**
 * Pilot basemap tile proxy: phones load tiles via adb-reverse → Elite Go API → Esri.
 * Avoids Samsung/carrier CDN blocks that return empty Esri placeholders on-device.
 * No auth — osmdroid cannot attach Bearer; gated to emulator/pilot runtime + IP rate limit.
 */
export async function fetchBasemapTile(
  z: number,
  x: number,
  y: number
): Promise<{ bytes: Buffer; contentType: string; cached: boolean }> {
  if (!geoapifyActive() && !isEmulatorPilotRuntime()) {
    throw new MapsProxyError(
      503,
      'MAPS_TILE_PROXY_DISABLED',
      'Basemap tile proxy is only available in EMULATOR_PILOT / MAPS_ALLOW_PUBLIC_UPSTREAM, or when Geoapify is enabled with a server key.'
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

  const key = `tile:${providerCachePrefix()}:${z}:${x}:${y}`;
  const hit = tileCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return { bytes: hit.bytes, contentType: hit.contentType, cached: true };
  }

  if (geoapifyActive()) {
    try {
      const tile = await geoapifyTile(z, x, y);
      if (tileCache.size >= TILE_MAX_CACHE) {
        const first = tileCache.keys().next().value;
        if (first) tileCache.delete(first);
      }
      tileCache.set(key, { expiresAt: Date.now() + TILE_TTL_MS, bytes: tile.bytes, contentType: tile.contentType });
      return { bytes: tile.bytes, contentType: tile.contentType, cached: false };
    } catch (err) {
      try {
        rethrowMapsProviderError(err);
      } catch (mapped) {
        if (mapped instanceof MapsProxyError) throw mapped;
      }
      throw new MapsProxyError(502, 'TILE_UPSTREAM_FAILED', 'Map tile is temporarily unavailable.');
    }
  }

  // Do not use Nominatim throttleUpstream — tiles need parallel viewport fetches.
  const url = esriStreetTileUrl(z, x, y);
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': mapsUserAgent(),
      Accept: 'image/jpeg,image/png,image/*,*/*'
    },
    signal: AbortSignal.timeout(12_000)
  });
  if (!res.ok) {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_FAILED', `Upstream tile HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || 'image/jpeg';
  const ab = await res.arrayBuffer();
  const bytes = Buffer.from(ab);
  if (bytes.length < 64) {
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
  __resetGeoapifyUsageForTests();
}

export function mapsUsageReport() {
  return {
    provider: geoapifyActive() ? 'geoapify' : 'pilot_or_disabled',
    geoapify: geoapifyUsageSnapshot(),
    note: 'Credit counts are in-process safety counters. They reset on restart. They are not a provider invoice.',
  };
}
