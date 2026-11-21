import { dispatchRadiusKm } from '../src/services/dispatchRadius';

describe('dispatchRadiusKm — long Ride Now', () => {
  it('expands radius for STANDARD Ride Now with long tripCategory', () => {
    const km = dispatchRadiusKm({
      pickupRadiusKm: 15,
      rideProduct: 'STANDARD',
      tripCategory: 'CITY_TO_CITY',
      distanceKm: 90
    });
    expect(km).toBeGreaterThanOrEqual(120);
  });

  it('expands radius for STANDARD Ride Now when distanceKm >= 40', () => {
    const km = dispatchRadiusKm({
      pickupRadiusKm: 10,
      rideProduct: 'STANDARD',
      tripCategory: 'LOCAL',
      distanceKm: 55
    });
    expect(km).toBeGreaterThanOrEqual(120);
  });

  it('keeps local radius for short STANDARD trips', () => {
    const km = dispatchRadiusKm({
      pickupRadiusKm: 12,
      rideProduct: 'STANDARD',
      tripCategory: 'LOCAL',
      distanceKm: 8
    });
    expect(km).toBe(12);
  });

  it('expands for explicit City to City product', () => {
    const km = dispatchRadiusKm({
      pickupRadiusKm: 15,
      rideProduct: 'CITY_TO_CITY',
      tripCategory: 'CITY_TO_CITY'
    });
    expect(km).toBeGreaterThanOrEqual(120);
  });
});
