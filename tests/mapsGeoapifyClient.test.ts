/**
 * Lightweight Geoapify normalisation and quota tests.
 * These do not call the live provider and are not runtime acceptance.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  classifyGeoapifyPrecision,
  geoapifyRouteCredits,
  parseGeoapifyRoute,
  parseGeoapifySearch,
} from '../src/services/maps/geoapifyClient';
import {
  __resetGeoapifyUsageForTests,
  geoapifyUsageSnapshot,
  reserveGeoapifyCredits,
} from '../src/services/maps/geoapifyUsage';
import { geoapifyActive, mapsUpstreamMode } from '../src/services/maps/mapProviderConfig';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  __resetGeoapifyUsageForTests();
});

beforeEach(() => {
  __resetGeoapifyUsageForTests();
  delete process.env.GEOAPIFY_ENABLED;
  delete process.env.GEOAPIFY_API_KEY;
});

describe('Geoapify stays gated', () => {
  it('is inactive unless both the flag and a server key are present', () => {
    expect(geoapifyActive()).toBe(false);
    process.env.GEOAPIFY_ENABLED = 'true';
    expect(geoapifyActive()).toBe(false);
    expect(mapsUpstreamMode()).toBe('DISABLED');
  });
});

describe('Geoapify normalisation', () => {
  it('maps a building result to ADDRESS and never invents a house-number match', () => {
    const body = JSON.stringify({
      results: [
        {
          place_id: 'abc',
          lat: -26.1076,
          lon: 28.0567,
          formatted: 'Sandton City, Sandton, South Africa',
          address_line1: 'Sandton City',
          address_line2: 'Sandton, Gauteng',
          result_type: 'amenity',
        },
        {
          place_id: 'def',
          lat: -26.7,
          lon: 27.08,
          formatted: '69 Reitz Street, Potchefstroom',
          address_line1: '69 Reitz Street',
          housenumber: '69',
          street: 'Reitz Street',
          result_type: 'building',
        },
      ],
    });
    const rows = parseGeoapifySearch(body, '69');
    expect(rows).toHaveLength(2);
    expect(rows[0].precision).toBe('PLACE');
    expect(rows[0].houseNumberMatched).toBe(false);
    expect(rows[1].precision).toBe('ADDRESS');
    expect(rows[1].houseNumberMatched).toBe(true);
    expect(classifyGeoapifyPrecision({ result_type: 'street' })).toBe('STREET');
  });

  it('reads GeoJSON route geometry as longitude, latitude and rejects empty geometry', () => {
    const parsed = parseGeoapifyRoute(
      JSON.stringify({
        results: [
          {
            distance: 4200,
            time: 600,
            geometry: {
              type: 'MultiLineString',
              coordinates: [
                [
                  [28.04, -26.2],
                  [28.05, -26.19],
                ],
              ],
            },
            legs: [{ steps: [{ instruction: { text: 'Turn left', type: 'left' }, distance: 40, time: 12 }] }],
          },
        ],
      }),
    );
    expect(parsed?.distanceMeters).toBe(4200);
    expect(parsed?.polylinePoints[0]).toEqual({ latitude: -26.2, longitude: 28.04 });
    expect(parsed?.steps[0].instruction).toBe('Turn left');
    expect(parseGeoapifyRoute(JSON.stringify({ results: [{ distance: 10, time: 10, geometry: { coordinates: [] } }] }))).toBeNull();
  });

  it('charges one routing credit per waypoint pair and extra credits after 500 km', () => {
    expect(geoapifyRouteCredits(2, 12_000)).toBe(1);
    expect(geoapifyRouteCredits(3, 12_000)).toBe(2);
    expect(geoapifyRouteCredits(2, 500_001)).toBe(2);
  });
});

describe('Geoapify credit brake', () => {
  it('stops billable work at the internal daily limit', () => {
    process.env.GEOAPIFY_DAILY_CREDIT_LIMIT = '1';
    reserveGeoapifyCredits('geocode', 1);
    expect(geoapifyUsageSnapshot().exhausted).toBe(true);
    expect(() => reserveGeoapifyCredits('tile', 0.25)).toThrow('MAPS_QUOTA_EXHAUSTED');
  });
});
