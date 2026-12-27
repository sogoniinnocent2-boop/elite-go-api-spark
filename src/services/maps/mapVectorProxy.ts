/**
 * Vector basemap proxy for MapLibre clients.
 * Upstream is OpenFreeMap Bright (OSM / OpenMapTiles). Phones and the website
 * load style, tiles, glyphs, and sprites only through the Elite Go API.
 */

import { MapsProxyError } from './mapProxyService';
import { isEmulatorPilotRuntime, mapsUserAgent } from './mapProviderConfig';

const OPENFREEMAP_ORIGIN = 'https://tiles.openfreemap.org';
const STYLE_NAME = 'bright';
const STYLE_TTL_MS = 60 * 60 * 1000;
const TILEJSON_TTL_MS = 60 * 60 * 1000;
const ASSET_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE = 1024;

type CachedAsset = {
  expiresAt: number;
  bytes: Buffer;
  contentType: string;
};

const cache = new Map<string, CachedAsset>();

const ALLOWED_PREFIXES = ['planet', 'fonts/', 'sprites/', 'natural_earth/', 'styles/'];

function assertPilotProxy() {
  if (!isEmulatorPilotRuntime()) {
    throw new MapsProxyError(
      503,
      'MAPS_TILE_PROXY_DISABLED',
      'Basemap tile proxy is only available in EMULATOR_PILOT / MAPS_ALLOW_PUBLIC_UPSTREAM.'
    );
  }
}

function cacheGet(key: string): CachedAsset | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function cacheSet(key: string, bytes: Buffer, contentType: string, ttlMs: number) {
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  cache.set(key, { expiresAt: Date.now() + ttlMs, bytes, contentType });
}

function sanitizeAssetPath(rawPath: string): string {
  const decoded = decodeURIComponent(rawPath || '').replace(/^\/+/, '');
  if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
    throw new MapsProxyError(400, 'BAD_MAP_ASSET', 'Map asset path is invalid.');
  }
  if (!ALLOWED_PREFIXES.some((prefix) => decoded === prefix.replace(/\/$/, '') || decoded.startsWith(prefix))) {
    throw new MapsProxyError(400, 'BAD_MAP_ASSET', 'Map asset path is not allowed.');
  }
  return decoded;
}

function rewriteOpenFreeMapUrls(value: unknown, proxyBase: string): unknown {
  if (typeof value === 'string') {
    return value.startsWith(OPENFREEMAP_ORIGIN)
      ? `${proxyBase}/ofm${value.slice(OPENFREEMAP_ORIGIN.length)}`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteOpenFreeMapUrls(item, proxyBase));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = rewriteOpenFreeMapUrls(nested, proxyBase);
    }
    return out;
  }
  return value;
}

async function fetchUpstream(
  url: string,
  accept: string,
  allowEmpty = false
): Promise<{ bytes: Buffer; contentType: string }> {
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': mapsUserAgent(),
      Accept: accept,
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_FAILED', `Upstream map HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const bytes = Buffer.from(await res.arrayBuffer());
  // OpenFreeMap returns HTTP 200 with an empty body for tiles above planet maxzoom.
  if (!allowEmpty && bytes.length < 2) {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_EMPTY', 'Upstream returned an empty map asset.');
  }
  return { bytes, contentType };
}

export function vectorStyleName(): string {
  return STYLE_NAME;
}

export async function fetchVectorStyle(proxyBase: string): Promise<{ bytes: Buffer; contentType: string; cached: boolean }> {
  assertPilotProxy();
  const key = `style:${STYLE_NAME}:${proxyBase}`;
  const hit = cacheGet(key);
  if (hit) return { bytes: hit.bytes, contentType: hit.contentType, cached: true };

  const upstream = await fetchUpstream(`${OPENFREEMAP_ORIGIN}/styles/${STYLE_NAME}`, 'application/json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(upstream.bytes.toString('utf8'));
  } catch {
    throw new MapsProxyError(502, 'TILE_UPSTREAM_EMPTY', 'Upstream style JSON was invalid.');
  }
  const rewritten = rewriteOpenFreeMapUrls(parsed, proxyBase);
  const bytes = Buffer.from(JSON.stringify(rewritten), 'utf8');
  cacheSet(key, bytes, 'application/json; charset=utf-8', STYLE_TTL_MS);
  return { bytes, contentType: 'application/json; charset=utf-8', cached: false };
}

export async function fetchVectorAsset(
  rawPath: string,
  proxyBase: string
): Promise<{ bytes: Buffer; contentType: string; cached: boolean }> {
  assertPilotProxy();
  const assetPath = sanitizeAssetPath(rawPath);
  const key = `asset:${assetPath}:${assetPath === 'planet' ? proxyBase : ''}`;
  const hit = cacheGet(key);
  if (hit) return { bytes: hit.bytes, contentType: hit.contentType, cached: true };

  const encodedPath = encodeURI(assetPath);
  const accept = assetPath.endsWith('.png')
    ? 'image/png,image/*;q=0.8,*/*;q=0.5'
    : assetPath.endsWith('.json') || assetPath === 'planet' || assetPath.startsWith('styles/')
      ? 'application/json'
      : 'application/x-protobuf,application/octet-stream,*/*;q=0.5';
  const emptyTileOk = assetPath.startsWith('planet/') && assetPath.endsWith('.pbf');
  const upstream = await fetchUpstream(`${OPENFREEMAP_ORIGIN}/${encodedPath}`, accept, emptyTileOk);
  if (emptyTileOk && upstream.bytes.length < 2) {
    const contentType = upstream.contentType.includes('json')
      ? 'application/vnd.mapbox-vector-tile'
      : upstream.contentType;
    cacheSet(key, upstream.bytes, contentType, ASSET_TTL_MS);
    return { bytes: upstream.bytes, contentType, cached: false };
  }

  if (assetPath === 'planet' || assetPath.startsWith('styles/') || assetPath.endsWith('.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(upstream.bytes.toString('utf8'));
    } catch {
      throw new MapsProxyError(502, 'TILE_UPSTREAM_EMPTY', 'Upstream map JSON was invalid.');
    }
    const rewritten = rewriteOpenFreeMapUrls(parsed, proxyBase);
    const bytes = Buffer.from(JSON.stringify(rewritten), 'utf8');
    const ttl = assetPath === 'planet' ? TILEJSON_TTL_MS : STYLE_TTL_MS;
    cacheSet(key, bytes, 'application/json; charset=utf-8', ttl);
    return { bytes, contentType: 'application/json; charset=utf-8', cached: false };
  }

  cacheSet(key, upstream.bytes, upstream.contentType, ASSET_TTL_MS);
  return { bytes: upstream.bytes, contentType: upstream.contentType, cached: false };
}
