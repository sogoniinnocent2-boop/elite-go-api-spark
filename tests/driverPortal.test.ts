/**
 * Driver Portal — pure helpers + auth-gate route mounts.
 * Prefer pure-function coverage; no Firestore emulator required for the core suite.
 */

import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import {
  haversineKm,
  inferTripCategory,
  normalizePreferenceUpdate,
  referralCodeFromUid,
  selectSufficientDemandAreas,
  DEMAND_SUFFICIENT_MIN_REQUESTS,
  SUPPORTED_TRIP_CATEGORIES,
  ALLOWED_PICKUP_RADII_KM,
  DEFAULT_PREFERENCES,
  isValidLatLng,
  isFreshLocationUpdatedAt,
  resolveMatchingGps,
  MAX_MATCHING_LOCATION_AGE_MS,
} from '../src/services/driverPortalService';

// Johannesburg landmarks (approx WGS84)
const JHB_CBD = { lat: -26.2041, lng: 28.0473 };
const SANDTON = { lat: -26.1076, lng: 28.0567 };
const OR_TAMBO = { lat: -26.1392, lng: 28.246 };
const PRETORIA_CBD = { lat: -25.7479, lng: 28.2293 };

describe('Driver Portal — haversineKm', () => {
  it('same point is ~0 km', () => {
    expect(haversineKm(JHB_CBD.lat, JHB_CBD.lng, JHB_CBD.lat, JHB_CBD.lng)).toBeCloseTo(0, 5);
  });

  it('Johannesburg CBD → Sandton is roughly 10–12 km', () => {
    const km = haversineKm(JHB_CBD.lat, JHB_CBD.lng, SANDTON.lat, SANDTON.lng);
    expect(km).toBeGreaterThan(9);
    expect(km).toBeLessThan(13);
  });

  it('Sandton → OR Tambo is roughly 18–22 km', () => {
    const km = haversineKm(SANDTON.lat, SANDTON.lng, OR_TAMBO.lat, OR_TAMBO.lng);
    expect(km).toBeGreaterThan(17);
    expect(km).toBeLessThan(23);
  });

  it('Johannesburg CBD → Pretoria CBD is city-to-city scale (~50+ km)', () => {
    const km = haversineKm(JHB_CBD.lat, JHB_CBD.lng, PRETORIA_CBD.lat, PRETORIA_CBD.lng);
    expect(km).toBeGreaterThan(45);
    expect(km).toBeLessThan(65);
  });

  it('is symmetric', () => {
    const a = haversineKm(SANDTON.lat, SANDTON.lng, OR_TAMBO.lat, OR_TAMBO.lng);
    const b = haversineKm(OR_TAMBO.lat, OR_TAMBO.lng, SANDTON.lat, SANDTON.lng);
    expect(a).toBeCloseTo(b, 6);
  });
});

describe('Driver Portal — inferTripCategory', () => {
  it('null / undefined distance → LOCAL', () => {
    expect(inferTripCategory(null)).toBe('LOCAL');
    expect(inferTripCategory(undefined)).toBe('LOCAL');
  });

  it('short trips are LOCAL', () => {
    expect(inferTripCategory(0)).toBe('LOCAL');
    expect(inferTripCategory(12)).toBe('LOCAL');
    expect(inferTripCategory(39.9)).toBe('LOCAL');
  });

  it('≥ 40 km is CITY_TO_CITY', () => {
    expect(inferTripCategory(40)).toBe('CITY_TO_CITY');
    expect(inferTripCategory(55)).toBe('CITY_TO_CITY');
  });
});

describe('Driver Portal — preference validation', () => {
  it('exports supported categories and allowed radii', () => {
    expect(SUPPORTED_TRIP_CATEGORIES).toEqual(['LOCAL', 'CITY_TO_CITY']);
    expect([...ALLOWED_PICKUP_RADII_KM]).toEqual([5, 10, 15, 20, 30]);
  });

  it('accepts LOCAL-only and a valid radius', () => {
    const prefs = normalizePreferenceUpdate({
      tripCategories: ['LOCAL'],
      pickupRadiusKm: 15,
    });
    expect(prefs.tripCategories).toEqual(['LOCAL']);
    expect(prefs.pickupRadiusKm).toBe(15);
    expect(prefs.radiusMeaning).toBe('PICKUP_DISTANCE_KM');
  });

  it('filters unsupported categories down to LOCAL / CITY_TO_CITY', () => {
    const prefs = normalizePreferenceUpdate({
      tripCategories: ['LOCAL', 'AIRPORT', 'CITY_TO_CITY', 'UBER_X'],
      pickupRadiusKm: 10,
    });
    expect(prefs.tripCategories).toEqual(['LOCAL', 'CITY_TO_CITY']);
  });

  it('rejects invalid pickup radius', () => {
    expect(() =>
      normalizePreferenceUpdate({ tripCategories: ['LOCAL'], pickupRadiusKm: 7 })
    ).toThrow(/pickupRadiusKm must be one of/);
    expect(() =>
      normalizePreferenceUpdate({ tripCategories: ['LOCAL'], pickupRadiusKm: 50 })
    ).toThrow();
  });

  it('rejects when no supported categories remain', () => {
    expect(() =>
      normalizePreferenceUpdate({ tripCategories: ['AIRPORT', 'LONG_HAUL'], pickupRadiusKm: 10 })
    ).toThrow(/At least one supported trip category/);
  });

  it('defaults categories and radius when omitted', () => {
    const prefs = normalizePreferenceUpdate({});
    expect(prefs.tripCategories).toEqual(DEFAULT_PREFERENCES.tripCategories);
    expect(prefs.pickupRadiusKm).toBe(DEFAULT_PREFERENCES.pickupRadiusKm);
  });
});

describe('Driver Portal — referralCodeFromUid', () => {
  it('is deterministic for the same uid', () => {
    expect(referralCodeFromUid('driver-abc')).toBe(referralCodeFromUid('driver-abc'));
  });

  it('matches sha256(ref:uid) prefix format EG-XXXXXXXX', () => {
    const uid = 'uid-test-42';
    const expected =
      'EG-' +
      crypto.createHash('sha256').update(`ref:${uid}`).digest('hex').slice(0, 8).toUpperCase();
    expect(referralCodeFromUid(uid)).toBe(expected);
    expect(referralCodeFromUid(uid)).toMatch(/^EG-[0-9A-F]{8}$/);
  });

  it('differs across uids', () => {
    expect(referralCodeFromUid('a')).not.toBe(referralCodeFromUid('b'));
  });
});

describe('Driver Portal — demand sufficient-data threshold', () => {
  it('documents min request count of 2', () => {
    expect(DEMAND_SUFFICIENT_MIN_REQUESTS).toBe(2);
  });

  it('drops single-request buckets (insufficient data)', () => {
    const areas = selectSufficientDemandAreas([
      { label: 'Lone spot', requestCount: 1, latitude: -26.2, longitude: 28.0 },
      { label: 'Busy node', requestCount: 5, latitude: -26.1, longitude: 28.05 },
      { label: 'Edge', requestCount: 2, latitude: -26.15, longitude: 28.1 },
    ]);
    expect(areas.map((a) => a.label)).toEqual(['Busy node', 'Edge']);
  });

  it('returns empty when nothing meets the threshold → INSUFFICIENT_DATA path', () => {
    const areas = selectSufficientDemandAreas([
      { label: 'A', requestCount: 1, latitude: 0, longitude: 0 },
      { label: 'B', requestCount: 0, latitude: 1, longitude: 1 },
    ]);
    expect(areas).toEqual([]);
  });

  it('ranks by requestCount and caps at 8', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      label: `A${i}`,
      requestCount: i + 2,
      latitude: 0,
      longitude: 0,
    }));
    const areas = selectSufficientDemandAreas(many);
    expect(areas).toHaveLength(8);
    expect(areas[0].requestCount).toBe(13);
    expect(areas[7].requestCount).toBe(6);
  });
});

describe('Driver Portal — matching GPS readiness', () => {
  const now = 1_700_000_000_000;
  const phokeng = { lat: -25.593085, lng: 27.1674567 };

  it('accepts valid coordinates and rejects invalid / zero', () => {
    expect(isValidLatLng(phokeng.lat, phokeng.lng)).toBe(true);
    expect(isValidLatLng(0, 0)).toBe(false);
    expect(isValidLatLng(91, 27)).toBe(false);
    expect(isValidLatLng(-25, 181)).toBe(false);
  });

  it('rejects stale locationUpdatedAt and accepts fresh', () => {
    expect(isFreshLocationUpdatedAt(now - 1_000, now)).toBe(true);
    expect(isFreshLocationUpdatedAt(now - MAX_MATCHING_LOCATION_AGE_MS - 1, now)).toBe(false);
    expect(isFreshLocationUpdatedAt(undefined, now)).toBe(false);
  });

  it('accepts client clock slightly ahead of server (skew) but rejects absurd future', () => {
    // Phone 5s ahead of API host — previously rejected as stale (age < 0).
    expect(isFreshLocationUpdatedAt(now + 5_000, now)).toBe(true);
    expect(isFreshLocationUpdatedAt(now + 60_000, now)).toBe(false);
  });

  it('matching excludes drivers without a recent valid fix', () => {
    expect(resolveMatchingGps(undefined, now).ok).toBe(false);
    expect(resolveMatchingGps({ latitude: phokeng.lat, longitude: phokeng.lng }, now).ok).toBe(false);
    const stale = resolveMatchingGps(
      { latitude: phokeng.lat, longitude: phokeng.lng, updatedAt: now - MAX_MATCHING_LOCATION_AGE_MS - 5_000 },
      now
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.matchingNote).toMatch(/stale/i);
  });

  it('matching includes an eligible driver with a recent valid fix within radius', () => {
    const gps = resolveMatchingGps(
      { latitude: phokeng.lat, longitude: phokeng.lng, updatedAt: now - 5_000 },
      now
    );
    expect(gps.ok).toBe(true);
    if (!gps.ok) return;
    const pickup = { lat: -25.580924, lng: 27.167344 };
    const km = haversineKm(gps.latitude, gps.longitude, pickup.lat, pickup.lng);
    expect(km).toBeLessThanOrEqual(10);
  });

  it('offer matching prefers fresh matchingLocation over lastKnownLocation', () => {
    const sandton = { latitude: SANDTON.lat, longitude: SANDTON.lng, updatedAt: now - 2_000 };
    const phokengFix = { latitude: phokeng.lat, longitude: phokeng.lng, updatedAt: now - 2_000 };
    const gps = resolveMatchingGps(phokengFix, sandton, now);
    expect(gps.ok).toBe(true);
    if (!gps.ok) return;
    expect(gps.latitude).toBeCloseTo(SANDTON.lat, 4);
    expect(gps.longitude).toBeCloseTo(SANDTON.lng, 4);
  });
});

describe('Driver Portal — routes mounted under /api/v1/driver', () => {
  it('GET /api/v1/driver/preferences requires auth → 401', async () => {
    const res = await request(app).get('/api/v1/driver/preferences');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/driver/offers requires auth → 401', async () => {
    const res = await request(app).get('/api/v1/driver/offers');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/driver/earnings-dashboard requires auth → 401', async () => {
    const res = await request(app).get('/api/v1/driver/earnings-dashboard');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/driver/demand requires auth → 401', async () => {
    const res = await request(app).get('/api/v1/driver/demand');
    expect(res.status).toBe(401);
  });

  it('unknown path under /api/v1/driver is not a silent mount miss (404/401)', async () => {
    const res = await request(app).get('/api/v1/driver/__not_a_real_route__');
    // Router is mounted; unmatched path falls through to app 404.
    expect([401, 404]).toContain(res.status);
  });
});
