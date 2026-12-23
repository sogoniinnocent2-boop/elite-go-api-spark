import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { buildMapProvidersDocument } from '../src/services/maps/mapProviderConfig';
import {
  __clearMapsCachesForTests,
  geocodeSearch,
  looksLikePhoneNumber,
  isValidWgs84,
} from '../src/services/maps/mapProxyService';

describe('Nominatim and coordinate compliance', () => {
  beforeEach(() => {
    __clearMapsCachesForTests();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('declares that autocomplete is not allowed', () => {
    const doc = buildMapProvidersDocument();
    expect(doc.geocode.autocompleteAllowed).toBe(false);
    expect(doc.geocode.explicitSearchRequired).toBe(true);
    expect(doc.paidProvidersActivated).toBe(false);
  });

  it('does not call upstream for queries shorter than 3 characters', async () => {
    const spy = jest.spyOn(globalThis, 'fetch');
    const result = await geocodeSearch('uid-short', 'Ro');
    expect(result.state).toBe('IDLE');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects phone-number searches so private numbers are not sent to the geocoder', async () => {
    expect(looksLikePhoneNumber('0821234567')).toBe(true);
    await expect(geocodeSearch('uid-phone', '0821234567')).rejects.toMatchObject({ code: 'QUERY_REJECTED' });
  });

  it('rejects out-of-range coordinates', () => {
    expect(isValidWgs84(-26.1, 28.0)).toBe(true);
    expect(isValidWgs84(91, 28)).toBe(false);
    expect(isValidWgs84(-26, 181)).toBe(false);
  });
});
