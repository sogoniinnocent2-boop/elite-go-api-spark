import {
  PLACE_CATEGORIES,
  buildCategorySearchQuery,
  resolvePlaceCategory,
} from '../src/services/maps/placesCategories';
import { buildMapProvidersDocument } from '../src/services/maps/mapProviderConfig';

describe('placesCategories', () => {
  test('exposes useful SA discovery categories', () => {
    expect(PLACE_CATEGORIES.length).toBeGreaterThanOrEqual(20);
    expect(resolvePlaceCategory('hospitals')?.label).toBe('Hospitals');
    expect(resolvePlaceCategory('unknown')).toBeNull();
  });

  test('builds honest category queries', () => {
    expect(buildCategorySearchQuery('schools', 'Rustenburg')).toContain('school near Rustenburg');
    expect(buildCategorySearchQuery('petrol_stations')).toContain('petrol station');
  });

  test('provider document exposes places without inventing hours/entrances', () => {
    const doc = buildMapProvidersDocument();
    expect(doc.places.inventsOpeningHours).toBe(false);
    expect(doc.places.inventsEntrances).toBe(false);
    expect(doc.pickupPoints.manualPinAdjustment).toBe(true);
    expect(doc.route.trafficAware).toBe(false);
    expect(doc.paidProvidersActivated).toBe(false);
    expect(doc.renderer.mapLibreStatus).toBe('EVALUATED_NOT_MIGRATED');
  });
});
