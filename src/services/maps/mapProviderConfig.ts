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
 * Pilot default = Elite Go API tile proxy (API fetches OSM Standard; clients never call OSM directly).
 */
export function tileUrlTemplate(): string | null {
  if (process.env.MAPS_TILE_URL_TEMPLATE) return process.env.MAPS_TILE_URL_TEMPLATE;
  if (isEmulatorPilotRuntime()) return '/api/v1/maps/tiles/{z}/{x}/{y}';
  return null;
}

/** MapLibre style JSON served by this API. Clients never call OpenFreeMap directly. */
export function vectorStyleUrl(): string | null {
  if (isEmulatorPilotRuntime()) return '/api/v1/maps/style/bright';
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
  const geoapifyConfigured = !!process.env.GEOAPIFY_API_KEY;
  const hereConfigured = !!process.env.HERE_API_KEY;
  return {
    version: 2,
    mode,
    phase: geoapifyConfigured || hereConfigured ? 'PHASE_1_PROVIDER_READY' : 'PHASE_0_PROXY',
    paidProvidersActivated: false,
    monthlyCostCeilingZar: 1500,
    monthlyCostCeilingNote: 'Founder ceiling for future spend — not authorisation to purchase.',
    costForecastZar: {
      mau1000: { tiles: 'low/pilot', geocode: 'low/pilot', note: 'Estimate only — no billing enabled.' },
      mau10000: { tiles: 'requires hosted provider', geocode: 'requires hosted provider' },
      mau100000: { tiles: 'commercial contract required', geocode: 'commercial contract required' },
    },
    renderer: {
      current: 'maplibre',
      evaluated: ['osmdroid', 'maplibre-native', 'maplibre-gl-js'],
      mapLibreApproved: true,
      mapLibreStatus: 'STAGING_VECTOR_BRIGHT',
      note:
        'Staging uses MapLibre with the OpenFreeMap Bright vector style, proxied by the Elite Go API. Raster OSM tiles remain available for older clients.',
    },
    providers: {
      tiles: {
        active: process.env.MAPS_TILE_PROVIDER || 'openfreemap_bright_via_api_proxy',
        candidates: ['openfreemap_bright_via_api_proxy', 'osm_standard_via_api_proxy', 'esri_via_api_proxy', 'geoapify', 'self_hosted'],
        geoapifyKeyConfigured: geoapifyConfigured,
        styleUrl: vectorStyleUrl(),
      },
      geocode: {
        active: process.env.MAPS_GEOCODE_PROVIDER || 'nominatim_via_api_proxy',
        candidates: ['nominatim_via_api_proxy', 'geoapify', 'here'],
        geoapifyKeyConfigured: geoapifyConfigured,
        hereKeyConfigured: hereConfigured,
      },
      routing: {
        active: process.env.MAPS_ROUTE_PROVIDER || 'osrm_via_api_proxy',
        candidates: ['osrm_via_api_proxy', 'geoapify', 'here'],
      },
      places: {
        active: 'category_search_via_geocode',
        endpoint: '/api/v1/maps/places/categories',
        searchEndpoint: '/api/v1/maps/places/search',
      },
    },
    tiles: {
      enabled: !!tile,
      urlTemplate: tile,
      minZoom: 1,
      maxZoom: 19,
      attribution: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap',
      userAgentHint: 'EliteGoApp/1.0 (support@elitego.co.za)',
      styleUrl: vectorStyleUrl(),
      note:
        mode === 'PILOT_PUBLIC'
          ? 'PILOT_PUBLIC vector style via /api/v1/maps/style/bright (OpenFreeMap Bright upstream on API host). Raster /maps/tiles remains for older clients. Public OpenFreeMap has no SLA. Clients must not call OpenFreeMap, OSM, or Esri directly, and must not invert or recolour the basemap.'
          : tile
            ? 'Configured tile template.'
            : 'Tiles disabled until Phase 1 hosted provider approval.',
    },
    geocode: {
      enabled: geocodeOk,
      viaApi: true,
      endpoints: {
        search: '/api/v1/maps/geocode/search',
        reverse: '/api/v1/maps/geocode/reverse',
        lookup: '/api/v1/maps/geocode/lookup',
      },
      countryCodesDefault: 'za',
      structuredComponents: true,
      note: geocodeOk
        ? 'Clients must call Elite Go API — not public Nominatim directly in release. HERE/Geoapify keys optional and not activated without founder approval.'
        : 'Geocode upstream not configured (Phase 1 deferred).',
    },
    places: {
      enabled: geocodeOk,
      viaApi: true,
      categoriesEndpoint: '/api/v1/maps/places/categories',
      searchEndpoint: '/api/v1/maps/places/search',
      inventsOpeningHours: false,
      inventsEntrances: false,
      note: 'Category shortcuts only. Missing house numbers and entrances are reported honestly.',
    },
    route: {
      enabled: routeOk,
      viaApi: true,
      endpoint: '/api/v1/maps/route/driving',
      requireVerifiedRoadForFare: true,
      trafficAware: false,
      note: routeOk
        ? 'Straight-line fallback is never a verified road route for fares. Traffic awareness not claimed without a live traffic source.'
        : 'Routing upstream not configured (Phase 1 deferred).',
    },
    pickupPoints: {
      manualPinAdjustment: true,
      entranceNotesSupported: true,
      savedPickupPoints: true,
      note: 'Passengers may adjust pin and add entrance/gate notes. Mall centre is never assumed as the entrance.',
    },
    taxi: {
      mapsAllowed: false,
      note: 'Taxi booking screens must remain map-free.',
    },
    switchWithoutAppUpdate: true,
    etag: `maps-v2-${mode}-${tile ? 'tile' : 'notile'}-${geoapifyConfigured ? 'g1' : 'g0'}-${hereConfigured ? 'h1' : 'h0'}`,
  };
}
