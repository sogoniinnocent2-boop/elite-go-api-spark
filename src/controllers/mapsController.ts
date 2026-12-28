import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { buildMapProvidersDocument } from '../services/maps/mapProviderConfig';
import * as maps from '../services/maps/mapProxyService';
import * as vectorMaps from '../services/maps/mapVectorProxy';

function mapsPublicBase(req: Request): string {
  const forwarded = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  const proto = forwarded || req.protocol || 'https';
  return `${proto}://${req.get('host')}/api/v1/maps`;
}

function sendMapAsset(
  res: Response,
  asset: { bytes: Buffer; contentType: string; cached: boolean },
  maxAgeSeconds: number
) {
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}`);
  res.setHeader('X-EliteGo-Tile-Cache', asset.cached ? 'HIT' : 'MISS');
  res.status(200).send(asset.bytes);
}

function mapErr(e: any, res: Response) {
  if (e instanceof maps.MapsProxyError) {
    res.status(e.status).json({ error: e.message, code: e.code });
    return;
  }
  res.status(500).json({ error: e?.message || 'Maps proxy error.' });
}

/** Public pilot tile endpoint (no Bearer) — osmdroid raster fetches. */
export async function getBasemapTile(req: Request, res: Response) {
  try {
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);
    const tile = await maps.fetchBasemapTile(z, x, y);
    res.setHeader('Content-Type', tile.contentType);
    // Helmet defaults CORP to same-origin, which blocks Leaflet <img> tiles on the website origin.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('X-EliteGo-Tile-Cache', tile.cached ? 'HIT' : 'MISS');
    res.status(200).send(tile.bytes);
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** Public MapLibre style JSON. Clients never call OpenFreeMap directly. */
export async function getVectorStyle(req: Request, res: Response) {
  try {
    const style = await vectorMaps.fetchVectorStyle(mapsPublicBase(req));
    sendMapAsset(res, style, 3600);
  } catch (e: any) {
    mapErr(e, res);
  }
}

/** Public vector tiles, TileJSON, glyphs, and sprites rewritten onto this API. */
export async function getVectorAsset(req: Request, res: Response) {
  try {
    const assetPath = String(req.params[0] || req.path.replace(/^\/ofm\/?/, ''));
    const asset = await vectorMaps.fetchVectorAsset(assetPath, mapsPublicBase(req));
    const maxAge = asset.contentType.includes('json') ? 3600 : 86400;
    sendMapAsset(res, asset, maxAge);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function getMapProviders(_req: AuthenticatedRequest, res: Response) {
  const doc = buildMapProvidersDocument();
  res.setHeader('ETag', doc.etag);
  res.status(200).json(doc);
}

export async function geocodeSearch(req: AuthenticatedRequest, res: Response) {
  try {
    const q = String(req.body?.query ?? req.query?.q ?? '').trim();
    const countryCodes = String(req.body?.countryCodes ?? req.query?.countryCodes ?? 'za');
    const result = await maps.geocodeSearch(req.uid!, q, countryCodes);
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function geocodeReverse(req: AuthenticatedRequest, res: Response) {
  try {
    const lat = Number(req.body?.lat ?? req.query?.lat);
    const lng = Number(req.body?.lng ?? req.body?.lon ?? req.query?.lng ?? req.query?.lon);
    const result = await maps.geocodeReverse(req.uid!, lat, lng);
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function geocodeLookup(req: AuthenticatedRequest, res: Response) {
  try {
    const osmIds = String(req.body?.osmIds ?? req.query?.osmIds ?? '');
    const result = await maps.geocodeLookup(req.uid!, osmIds);
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function listPlaceCategories(_req: AuthenticatedRequest, res: Response) {
  res.status(200).json(maps.listPlaceCategories());
}

export async function listMallEntrances(req: AuthenticatedRequest, res: Response) {
  const { findMallEntrances, SA_MALL_ENTRANCES } = await import('../services/maps/placesCategories');
  const query = String(req.query?.query ?? req.query?.q ?? '').trim();
  const entrances = query ? findMallEntrances(query) : SA_MALL_ENTRANCES;
  res.status(200).json({ entrances });
}

export async function placesSearch(req: AuthenticatedRequest, res: Response) {
  try {
    const categoryId = String(req.body?.categoryId ?? req.query?.categoryId ?? '').trim();
    const nearText = String(req.body?.near ?? req.query?.near ?? '').trim() || undefined;
    const countryCodes = String(req.body?.countryCodes ?? req.query?.countryCodes ?? 'za');
    const result = await maps.placesCategorySearch(req.uid!, categoryId, nearText, countryCodes);
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function routeDriving(req: AuthenticatedRequest, res: Response) {
  try {
    const origin = req.body?.origin;
    const destination = req.body?.destination;
    if (
      !origin ||
      !destination ||
      !Number.isFinite(Number(origin.latitude)) ||
      !Number.isFinite(Number(origin.longitude)) ||
      !Number.isFinite(Number(destination.latitude)) ||
      !Number.isFinite(Number(destination.longitude))
    ) {
      res.status(400).json({ error: 'origin and destination with latitude/longitude are required.', code: 'BAD_ROUTE_BODY' });
      return;
    }
    const waypoints = Array.isArray(req.body?.waypoints) ? req.body.waypoints : [];
    const result = await maps.routeDriving(
      req.uid!,
      { latitude: Number(origin.latitude), longitude: Number(origin.longitude) },
      { latitude: Number(destination.latitude), longitude: Number(destination.longitude) },
      waypoints
        .filter((w: any) => Number.isFinite(Number(w?.latitude)) && Number.isFinite(Number(w?.longitude)))
        .map((w: any) => ({ latitude: Number(w.latitude), longitude: Number(w.longitude) }))
    );
    res.status(200).json(result);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function listVerifiedPickupPoints(_req: AuthenticatedRequest, res: Response) {
  try {
    const { listPassengerVerifiedPickupPoints } = await import('../services/maps/verifiedPickupCatalogue');
    const points = await listPassengerVerifiedPickupPoints();
    res.status(200).json({
      points,
      verifiedOnly: true,
      inventsEntrances: false,
      message: points.length ? null : 'No verified pickup entrances are published yet. Search the venue, then confirm a pin.',
    });
  } catch {
    res.status(503).json({ error: 'Verified pickup points are unavailable right now.' });
  }
}
