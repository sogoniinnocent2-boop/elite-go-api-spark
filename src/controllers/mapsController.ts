import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { buildMapProvidersDocument } from '../services/maps/mapProviderConfig';
import * as maps from '../services/maps/mapProxyService';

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
    res.setHeader('Cache-Control', 'public, max-age=21600');
    res.setHeader('X-EliteGo-Tile-Cache', tile.cached ? 'HIT' : 'MISS');
    res.status(200).send(tile.bytes);
  } catch (e: any) {
    mapErr(e, res);
  }
}

export async function getMapProviders(_req: AuthenticatedRequest, res: Response) {
  const doc = buildMapProvidersDocument();
  res.setHeader('ETag', doc.etag);
  res.status(200).json(doc);
}

export async function getMapUsage(_req: AuthenticatedRequest, res: Response) {
  res.status(200).json(maps.mapsUsageReport());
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
  res.status(200).json({
    entrances,
    verified: false,
    inventsEntrances: false,
    provenance: 'CURATED_CATALOGUE_UNVERIFIED',
    needsPinConfirmation: entrances.length > 0,
    message: entrances.length
      ? 'Listed mall entrances are catalogue options. Coordinates are not independently verified. Confirm the pin on the map.'
      : null,
  });
}

export async function listVerifiedPickupPoints(_req: AuthenticatedRequest, res: Response) {
  const { listPassengerVerifiedPickupPoints } = await import('../services/maps/verifiedPickupCatalogue');
  const points = await listPassengerVerifiedPickupPoints();
  res.status(200).json({
    points,
    verifiedOnly: true,
    inventsEntrances: false,
    message: points.length
      ? null
      : 'No verified pickup entrances are published yet. Search the venue, then confirm a pin.',
  });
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
      !maps.isValidWgs84(Number(origin.latitude), Number(origin.longitude)) ||
      !maps.isValidWgs84(Number(destination.latitude), Number(destination.longitude))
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
