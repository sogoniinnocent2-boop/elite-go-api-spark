import { dispatchRadiusKm } from '../src/services/dispatchRadius';

describe('dispatch radius', () => {
  it('widens Fast and Priority and keeps city trips on the 80 km floor', () => {
    expect(dispatchRadiusKm({ pickupRadiusKm: 8, categoryId: 'standard' })).toBe(8);
    expect(dispatchRadiusKm({ pickupRadiusKm: 8, categoryId: 'faster' })).toBe(10);
    expect(dispatchRadiusKm({ pickupRadiusKm: 8, categoryId: 'priority' })).toBe(12);
    expect(dispatchRadiusKm({ pickupRadiusKm: 8, rideProduct: 'CITY_TO_CITY' })).toBe(80);
  });
});
