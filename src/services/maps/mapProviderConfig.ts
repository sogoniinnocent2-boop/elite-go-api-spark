/**
 * Phase 0 map provider configuration.
 * No paid API keys. Public OSM upstreams are allowed only in EMULATOR_PILOT / explicit pilot flag.
 * Production without MAPS_ALLOW_PUBLIC_UPSTREAM refuses upstream calls (503) while still
 * exposing a switchable provider document to clients.
 */

export type MapsUpstreamMode = 'PILOT_PUBLIC' | 'DISABLED' | 'CONFIGURED';

export function isEmulatorPilotRuntime(): boolean {
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.MAPS_ALLOW_PUBLIC_UPSTREAM === 'true'
  );
}

export function mapsUpstreamMode(): MapsUpstreamMode {
  if (process.env.MAPS_GEOCODE_BASE_URL || process.env.MAPS_ROUTE_BASE_URL || process.env.MAPS_TILE_URL_TEMPLATE) {
    // Phase 1+ will set these; Phase 0 leaves them unset.
    if (!isEmulatorPilotRuntime() && !process.env.MAPS_ALLOW_PUBLIC_UPSTREAM) {
      // Custom URLs without pilot flag still count as configured (self-host later).
      return 'CONFIGURED';
    }
    return 'CONFIGURED';
  }
  if (isEmulatorPilotRuntime()) return 'PILOT_PUBLIC';
  return 'DISABLED';
}

export function geocodeBaseUrl(): string {
  return (process.env.MAPS_GEOCODE_BASE_URL || 'https://nominatim.openstreetmap.org').replace(/\/$/, '');
}

export function routeBaseUrl(): string {
  return (process.env.MAPS_ROUTE_BASE_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
}

/**
 * Raster XYZ template with {z}/{x}/{y}.
 * Pilot default = Elite Go API tile proxy (PC fetches Esri; phones use adb-reverse).
 */
export function tileUrlTemplate(): string | null {
  if (process.env.MAPS_TILE_URL_TEMPLATE) return process.env.MAPS_TILE_URL_TEMPLATE;
  if (isEmulatorPilotRuntime()) return '/api/v1/maps/tiles/{z}/{x}/{y}';
  return null;
}

export function mapsUserAgent(): string {
  return process.env.MAPS_USER_AGENT || 'EliteGoAPI/1.0 (maps-proxy; support@elitego.co.za)';
}

export function buildMapProvidersDocument() {
  const mode = mapsUpstreamMode();
  const tile = tileUrlTemplate();
  const geocodeOk = mode !== 'DISABLED';
  const routeOk = mode !== 'DISABLED';
  return {
    version: 1,
    mode,
    phase: 'PHASE_0_PROXY',
    paidProvidersActivated: false,
    monthlyCostCeilingZar: 1500,
    monthlyCostCeilingNote: 'Founder ceiling for future spend — not authorisation to purchase.',
    renderer: {
      current: 'osmdroid',
      mapLibreApproved: false,
      note: 'MapLibre migration deferred until separate approval.'
    },
    tiles: {
      enabled: !!tile,
      urlTemplate: tile,
      minZoom: 1,
      maxZoom: 19,
      attribution: 'Tiles © Esri · © OpenStreetMap contributors',
      userAgentHint: 'EliteGoApp/1.0 (support@elitego.co.za)',
      note:
        mode === 'PILOT_PUBLIC'
          ? 'PILOT_PUBLIC tiles via /api/v1/maps/tiles (Esri upstream on API host) — not for production scale.'
          : tile
            ? 'Configured tile template.'
            : 'Tiles disabled until Phase 1 hosted provider approval.'
    },
    geocode: {
      enabled: geocodeOk,
      viaApi: true,
      endpoints: {
        search: '/api/v1/maps/geocode/search',
        reverse: '/api/v1/maps/geocode/reverse',
        lookup: '/api/v1/maps/geocode/lookup'
      },
      countryCodesDefault: 'za',
      note: geocodeOk
        ? 'Clients must call Elite Go API — not public Nominatim directly in release.'
        : 'Geocode upstream not configured (Phase 1 deferred).'
    },
    route: {
      enabled: routeOk,
      viaApi: true,
      endpoint: '/api/v1/maps/route/driving',
      requireVerifiedRoadForFare: true,
      note: routeOk
        ? 'Straight-line fallback is never a verified road route for fares.'
        : 'Routing upstream not configured (Phase 1 deferred).'
    },
    taxi: {
      mapsAllowed: false,
      note: 'Taxi booking screens must remain map-free.'
    },
    switchWithoutAppUpdate: true,
    etag: `maps-v1-${mode}-${tile ? 'tile' : 'notile'}`
  };
}
