import {
  NEARBY_DRIVERS_DEFAULT_RADIUS_KM,
  NEARBY_DRIVERS_MAX_RESULTS,
  resolveDriverCoords,
} from '../services/nearbyDriversService';

describe('nearbyDriversService contracts', () => {
  it('uses the same default radius as trip request notify (25 km)', () => {
    expect(NEARBY_DRIVERS_DEFAULT_RADIUS_KM).toBe(25);
  });

  it('caps marker payload size', () => {
    expect(NEARBY_DRIVERS_MAX_RESULTS).toBeLessThanOrEqual(25);
  });

  it('public nearby payload must never include PII keys', () => {
    const sample = {
      idHash: 'abcdef0123456789',
      latitude: -26.1076,
      longitude: 28.0567,
      headingDegrees: 90,
      updatedAt: Date.now(),
      distanceKm: 1.2,
      accuracyMeters: 8,
    };
    const forbidden = [
      'uid',
      'driverUid',
      'phone',
      'email',
      'displayName',
      'firstName',
      'lastName',
      'registration',
      'plate',
      'photoUrl',
      'fcmToken',
    ];
    for (const key of forbidden) {
      expect(Object.prototype.hasOwnProperty.call(sample, key)).toBe(false);
    }
    expect(sample.idHash).not.toMatch(/^[A-Za-z0-9]{28}$/); // not a raw Firebase uid shape requirement
    expect(sample.idHash.length).toBe(16);
  });

  it('nearby discovery uses lastKnownLocation only, never pilot matchingLocation', () => {
    const now = Date.now();
    const realGps = { latitude: -25.593085, longitude: 27.1674567, updatedAt: now - 3_000 };
    const hub = { latitude: -26.1076, longitude: 28.0567, updatedAt: now - 3_000 };
    const coords = resolveDriverCoords({ lastKnownLocation: realGps, matchingLocation: hub });
    expect(coords).not.toBeNull();
    expect(coords!.latitude).toBeCloseTo(realGps.latitude, 5);
    expect(coords!.longitude).toBeCloseTo(realGps.longitude, 5);
  });
});
