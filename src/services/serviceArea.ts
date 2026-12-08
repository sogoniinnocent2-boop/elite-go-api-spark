/**
 * Optional operating-area guard. Range checks alone cannot catch swapped coordinates
 * (South Africa's lat/lng swapped is still a valid point), so when SERVICE_AREA_BBOX is
 * configured ("minLat,minLng,maxLat,maxLng") trip endpoints outside it are rejected.
 * Unset means no geographic restriction.
 */
export type BoundingBox = { minLat: number; minLng: number; maxLat: number; maxLng: number };

export function parseServiceAreaBbox(raw: string | undefined): BoundingBox | null {
  if (!raw || !raw.trim()) return null;
  const parts = raw.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error('SERVICE_AREA_BBOX must be "minLat,minLng,maxLat,maxLng".');
  }
  const [minLat, minLng, maxLat, maxLng] = parts;
  if (minLat >= maxLat || minLng >= maxLng || minLat < -90 || maxLat > 90 || minLng < -180 || maxLng > 180) {
    throw new Error('SERVICE_AREA_BBOX bounds are invalid.');
  }
  return { minLat, minLng, maxLat, maxLng };
}

export function isWithinBox(box: BoundingBox, p: { latitude: number; longitude: number }): boolean {
  return p.latitude >= box.minLat && p.latitude <= box.maxLat && p.longitude >= box.minLng && p.longitude <= box.maxLng;
}

export function assertWithinServiceArea(
  points: Array<{ label: string; latitude: number; longitude: number }>,
  box: BoundingBox | null = parseServiceAreaBbox(process.env.SERVICE_AREA_BBOX)
): void {
  if (!box) return;
  for (const p of points) {
    if (isWithinBox(box, p)) continue;
    const swapped = isWithinBox(box, { latitude: p.longitude, longitude: p.latitude });
    throw Object.assign(
      new Error(
        swapped
          ? `INVALID_ARGUMENT: ${p.label} latitude and longitude appear to be swapped.`
          : `INVALID_ARGUMENT: ${p.label} is outside the Elite Go service area.`
      ),
      { status: 400, code: swapped ? 'COORDINATES_SWAPPED' : 'OUTSIDE_SERVICE_AREA' }
    );
  }
}
