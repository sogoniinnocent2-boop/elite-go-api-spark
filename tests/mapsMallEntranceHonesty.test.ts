import { describe, it, expect } from '@jest/globals';
import { findMallEntrances, SA_MALL_ENTRANCES } from '../src/services/maps/placesCategories';

describe('mall entrance catalogue honesty', () => {
  it('never marks catalogue coordinates as verified', () => {
    expect(SA_MALL_ENTRANCES.length).toBeGreaterThan(0);
    for (const row of SA_MALL_ENTRANCES) {
      expect(row.verified).toBe(false);
      expect(row.provenance).toBe('CURATED_CATALOGUE_UNVERIFIED');
    }
  });

  it('does not return every Johannesburg mall for a city-only query', () => {
    expect(findMallEntrances('Johannesburg')).toEqual([]);
  });

  it('returns listed gates when the mall name is typed', () => {
    const rows = findMallEntrances('Rosebank Mall');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.mallName === 'Rosebank Mall')).toBe(true);
    expect(rows.every((r) => r.verified === false)).toBe(true);
  });

  it('requires at least 3 characters', () => {
    expect(findMallEntrances('Ro')).toEqual([]);
  });
});
