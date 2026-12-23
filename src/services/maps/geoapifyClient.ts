/**
 * Server-side Geoapify client. The API key never leaves this process.
 * Official endpoints checked 2026-12-20:
 * - https://api.geoapify.com/v1/geocode/search
 * - https://api.geoapify.com/v1/geocode/reverse
 * - https://api.geoapify.com/v1/routing
 * - https://maps.geoapify.com/v1/tile/{style}/{z}/{x}/{y}.png
 */

import { mapsUserAgent } from './mapProviderConfig';
import { reserveGeoapifyCredits } from './geoapifyUsage';

export const GEOAPIFY_ATTRIBUTION =
  'Powered by Geoapify · © OpenMapTiles · © OpenStreetMap contributors';

export type GeoapifyPrecision = 'ADDRESS' | 'STREET' | 'AREA' | 'PLACE';

export type GeoapifyPrediction = {
  placeId: string;
  primaryText: string;
  secondaryText: string;
  fullText: string;
  lat: number | null;
  lng: number | null;
  osmType: string | null;
  osmId: string | null;
  precision: GeoapifyPrecision;
  houseNumberMatched: boolean;
};

function apiKey(): string {
  return String(process.env.GEOAPIFY_API_KEY || '').trim();
}

function redact(url: string): string {
  return url.replace(/apiKey=[^&]+/gi, 'apiKey=REDACTED');
}

async function geoapifyGet(url: string, accept: string): Promise<{ status: number; body: string; bytes?: Buffer; contentType?: string }> {
  const key = apiKey();
  if (!key) {
    const err = new Error('GEOAPIFY_KEY_MISSING');
    (err as Error & { code?: string }).code = 'GEOAPIFY_KEY_MISSING';
    throw err;
  }
  const joined = url.includes('?') ? `${url}&apiKey=${encodeURIComponent(key)}` : `${url}?apiKey=${encodeURIComponent(key)}`;
  const res = await fetch(joined, {
    method: 'GET',
    headers: {
      'User-Agent': mapsUserAgent(),
      Accept: accept,
      'X-Api-Key': key,
    },
    signal: AbortSignal.timeout(12_000),
  });
  const contentType = res.headers.get('content-type') || '';
  if (accept.startsWith('image/')) {
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: '', bytes, contentType };
  }
  const body = await res.text();
  if (res.status >= 400) {
    // Never include the key or the raw provider URL in thrown messages.
    void redact(joined);
  }
  return { status: res.status, body, contentType };
}

function normaliseHouseNumber(value: unknown): string {
  return String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function classifyGeoapifyPrecision(row: any): GeoapifyPrecision {
  const resultType = String(row?.result_type || '').toLowerCase();
  if (row?.housenumber || resultType === 'building') return 'ADDRESS';
  if (resultType === 'street') return 'STREET';
  if (['suburb', 'district', 'city', 'county', 'state', 'postcode', 'country'].includes(resultType)) return 'AREA';
  return 'PLACE';
}

export function parseGeoapifySearch(body: string, requestedHouseNumber: string | null): GeoapifyPrediction[] {
  const json = JSON.parse(body);
  const rows = Array.isArray(json?.results) ? json.results : Array.isArray(json?.features) ? json.features.map((f: any) => f.properties || f) : [];
  const predictions: GeoapifyPrediction[] = [];
  for (const row of rows) {
    const lat = row?.lat != null ? Number(row.lat) : null;
    const lng = row?.lon != null ? Number(row.lon) : null;
    const formatted = String(row?.formatted || row?.address_line1 || '').trim();
    if (!formatted) continue;
    const precision = classifyGeoapifyPrecision(row);
    const primary = String(row?.address_line1 || row?.name || formatted).trim();
    const secondary = String(row?.address_line2 || [row?.suburb, row?.city, row?.state].filter(Boolean).join(', ') || 'South Africa').trim();
    predictions.push({
      placeId: String(row?.place_id || `geoapify:${lat},${lng}`),
      primaryText: primary,
      secondaryText: secondary,
      fullText: formatted,
      lat: Number.isFinite(lat as number) ? lat : null,
      lng: Number.isFinite(lng as number) ? lng : null,
      osmType: null,
      osmId: null,
      precision,
      houseNumberMatched:
        !!requestedHouseNumber &&
        precision === 'ADDRESS' &&
        !!row?.housenumber &&
        normaliseHouseNumber(row.housenumber) === normaliseHouseNumber(requestedHouseNumber),
    });
  }
  return predictions;
}

export async function geoapifySearch(text: string, countryCodes: string, requestedHouseNumber: string | null) {
  reserveGeoapifyCredits('geocode', 1);
  const url =
    `https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(text)}` +
    `&format=json&limit=5&filter=countrycode:${encodeURIComponent(countryCodes || 'za')}` +
    `&bias=countrycode:${encodeURIComponent(countryCodes || 'za')}`;
  const { status, body } = await geoapifyGet(url, 'application/json');
  if (status === 429) {
    const err = new Error('MAPS_PROVIDER_RATE_LIMITED');
    (err as Error & { code?: string; status?: number }).code = 'MAPS_PROVIDER_RATE_LIMITED';
    (err as Error & { status?: number }).status = 429;
    throw err;
  }
  if (status !== 200) {
    const err = new Error('GEOAPIFY_SEARCH_FAILED');
    (err as Error & { status?: number }).status = status;
    throw err;
  }
  return parseGeoapifySearch(body, requestedHouseNumber);
}

export async function geoapifyReverse(lat: number, lng: number): Promise<string | null> {
  reserveGeoapifyCredits('reverse', 1);
  const url = `https://api.geoapify.com/v1/geocode/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&format=json`;
  const { status, body } = await geoapifyGet(url, 'application/json');
  if (status === 429) {
    const err = new Error('MAPS_PROVIDER_RATE_LIMITED');
    (err as Error & { code?: string }).code = 'MAPS_PROVIDER_RATE_LIMITED';
    throw err;
  }
  if (status !== 200) return null;
  const json = JSON.parse(body);
  const row = Array.isArray(json?.results) ? json.results[0] : json?.features?.[0]?.properties;
  const formatted = String(row?.formatted || '').trim();
  return formatted || null;
}

function collectRoutePoints(route: any): Array<{ latitude: number; longitude: number }> {
  const points: Array<{ latitude: number; longitude: number }> = [];
  const pushCoord = (pair: any) => {
    if (!Array.isArray(pair) || pair.length < 2) return;
    const lng = Number(pair[0]);
    const lat = Number(pair[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) points.push({ latitude: lat, longitude: lng });
  };
  const geometry = route?.geometry;
  const lines = Array.isArray(geometry) ? geometry : geometry?.coordinates;
  if (Array.isArray(lines)) {
    for (const item of lines) {
      if (Array.isArray(item) && Array.isArray(item[0])) item.forEach(pushCoord);
      else pushCoord(item);
    }
  } else if (Array.isArray(route?.legs)) {
    for (const leg of route.legs) {
      const coords = leg?.geometry?.coordinates || leg?.coordinates;
      if (Array.isArray(coords)) {
        for (const item of coords) {
          if (Array.isArray(item) && Array.isArray(item[0])) item.forEach(pushCoord);
          else pushCoord(item);
        }
      }
    }
  }
  return points;
}

export function parseGeoapifyRoute(body: string): {
  distanceMeters: number;
  durationSeconds: number;
  polylinePoints: Array<{ latitude: number; longitude: number }>;
  steps: Array<{ instruction: string; distanceMeters: number; durationSeconds: number; latitude: number; longitude: number; maneuverType: string }>;
} | null {
  const json = JSON.parse(body);
  const route = Array.isArray(json?.results) ? json.results[0] : json?.features?.[0];
  const props = route?.properties || route;
  if (!props) return null;
  const distanceMeters = Math.round(Number(props.distance) || 0);
  const durationSeconds = Math.round(Number(props.time) || 0);
  const polylinePoints = collectRoutePoints(route?.geometry ? route : props);
  if (polylinePoints.length < 2 || distanceMeters <= 0) return null;
  const steps: Array<{ instruction: string; distanceMeters: number; durationSeconds: number; latitude: number; longitude: number; maneuverType: string }> = [];
  const legs = Array.isArray(props.legs) ? props.legs : [];
  for (const leg of legs) {
    const legSteps = Array.isArray(leg?.steps) ? leg.steps : [];
    for (const step of legSteps) {
      const instruction = String(step?.instruction?.text || step?.instruction || step?.name || 'Continue').trim();
      steps.push({
        instruction: instruction || 'Continue',
        distanceMeters: Math.round(Number(step?.distance) || 0),
        durationSeconds: Math.round(Number(step?.time) || 0),
        latitude: 0,
        longitude: 0,
        maneuverType: String(step?.instruction?.type || 'turn'),
      });
    }
  }
  return { distanceMeters, durationSeconds, polylinePoints, steps };
}

export function geoapifyRouteCredits(waypointCount: number, distanceMeters: number): number {
  const pairs = Math.max(1, waypointCount - 1);
  const extra = distanceMeters > 500_000 ? Math.ceil((distanceMeters - 500_000) / 500_000) : 0;
  return pairs + extra;
}

export async function geoapifyRoute(points: Array<{ latitude: number; longitude: number }>) {
  // Reserve the minimum before the call; add the long-route surcharge after distance is known.
  reserveGeoapifyCredits('route', Math.max(1, points.length - 1));
  const waypoints = points.map((p) => `${p.latitude},${p.longitude}`).join('|');
  const url =
    `https://api.geoapify.com/v1/routing?waypoints=${encodeURIComponent(waypoints)}` +
    `&mode=drive&format=json&details=instruction_details`;
  const { status, body } = await geoapifyGet(url, 'application/json');
  if (status === 429) {
    const err = new Error('MAPS_PROVIDER_RATE_LIMITED');
    (err as Error & { code?: string }).code = 'MAPS_PROVIDER_RATE_LIMITED';
    throw err;
  }
  if (status !== 200) return null;
  const parsed = parseGeoapifyRoute(body);
  if (!parsed) return null;
  const expected = geoapifyRouteCredits(points.length, parsed.distanceMeters);
  const already = Math.max(1, points.length - 1);
  if (expected > already) reserveGeoapifyCredits('route_distance', expected - already);
  return parsed;
}

export async function geoapifyTile(z: number, x: number, y: number): Promise<{ bytes: Buffer; contentType: string }> {
  reserveGeoapifyCredits('tile', 0.25);
  const style = String(process.env.GEOAPIFY_TILE_STYLE || 'osm-bright').replace(/[^a-z0-9-]/gi, '') || 'osm-bright';
  const url = `https://maps.geoapify.com/v1/tile/${style}/${z}/${x}/${y}.png`;
  const { status, bytes, contentType } = await geoapifyGet(url, 'image/png,image/*;q=0.8');
  if (status === 429) {
    const err = new Error('MAPS_PROVIDER_RATE_LIMITED');
    (err as Error & { code?: string }).code = 'MAPS_PROVIDER_RATE_LIMITED';
    throw err;
  }
  if (status !== 200 || !bytes || bytes.length < 64) {
    const err = new Error('GEOAPIFY_TILE_FAILED');
    (err as Error & { status?: number }).status = status;
    throw err;
  }
  return { bytes, contentType: contentType || 'image/png' };
}
