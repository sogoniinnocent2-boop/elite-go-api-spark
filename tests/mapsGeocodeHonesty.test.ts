/**
 * Geocode honesty rules. Upstream is mocked with payloads shaped like real Nominatim output
 * (captured 2026-12-10 for "69 Reitz Street, Potchefstroom": street-level way only, no house number 69).
 * This is a unit test of OUR handling — it is not proof of what the live provider returns in production.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  __clearMapsCachesForTests,
  geocodeSearch,
  normaliseAddressQuery,
  parseLeadingHouseNumber
} from '../src/services/maps/mapProxyService';

const REITZ_STREET_ONLY = [
  {
    osm_type: 'way',
    osm_id: 128124454,
    lat: '-26.7022490',
    lon: '27.0848720',
    class: 'highway',
    type: 'residential',
    addresstype: 'road',
    display_name: 'Reitz Street, Dassierand, Potchefstroom, North West, 2522, South Africa',
    address: { road: 'Reitz Street', suburb: 'Dassierand', city: 'Potchefstroom', postcode: '2522' }
  }
];

const REITZ_69_MAPPED = [
  {
    osm_type: 'node',
    osm_id: 999001,
    lat: '-26.7031',
    lon: '27.0861',
    class: 'place',
    type: 'house',
    addresstype: 'place',
    display_name: '69, Reitz Street, Dassierand, Potchefstroom, North West, 2522, South Africa',
    address: { house_number: '69', road: 'Reitz Street', city: 'Potchefstroom' }
  }
];

function mockUpstream(responses: Array<{ status?: number; json?: unknown }>) {
  const calls: string[] = [];
  const spy = jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: any) => {
    calls.push(String(input));
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return {
      status: next.status ?? 200,
      text: async () => JSON.stringify(next.json ?? [])
    } as any;
  }) as any);
  return { calls, spy };
}

describe('geocode query helpers', () => {
  it('expands trailing street-type abbreviations only', () => {
    expect(normaliseAddressQuery('69 Reitz St, Potchefstroom')).toBe('69 Reitz Street, Potchefstroom');
    expect(normaliseAddressQuery('12  Main   Rd')).toBe('12 Main Road');
    expect(normaliseAddressQuery('St Francis Bay')).toBe('St Francis Bay');
  });

  it('parses a leading house number and never invents one', () => {
    expect(parseLeadingHouseNumber('69 Reitz Street, Potchefstroom')).toEqual({
      houseNumber: '69',
      rest: 'Reitz Street, Potchefstroom'
    });
    expect(parseLeadingHouseNumber('No. 12a Main Road').houseNumber).toBe('12A');
    expect(parseLeadingHouseNumber('Reitz Street').houseNumber).toBeNull();
    expect(parseLeadingHouseNumber('N12 Highway').houseNumber).toBeNull();
  });
});

describe('geocodeSearch honesty', () => {
  const uidBase = `geo-honesty-${Date.now()}`;
  let n = 0;
  const uid = () => `${uidBase}-${n++}`;

  beforeEach(() => {
    __clearMapsCachesForTests();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('street-only match for a missing house number is flagged, not passed off as the property', async () => {
    mockUpstream([{ json: REITZ_STREET_ONLY }]);
    const r = await geocodeSearch(uid(), '69 Reitz Street, Potchefstroom, North West, South Africa');
    expect(r.state).toBe('RESULTS');
    expect(r.reason).toBe('HOUSE_NUMBER_NOT_ON_MAP');
    expect(r.needsPinConfirmation).toBe(true);
    expect(r.requestedHouseNumber).toBe('69');
    expect(r.fallback).toBe('STREET_ONLY');
    expect(r.message).toMatch(/69/);
    expect(r.predictions[0].precision).toBe('STREET');
    expect(r.predictions[0].houseNumberMatched).toBe(false);
    // coordinates are exactly what upstream returned — not altered, not the caller's position
    expect(r.predictions[0].lat).toBeCloseTo(-26.702249, 6);
    expect(r.predictions[0].lng).toBeCloseTo(27.084872, 6);
  });

  it('a genuinely mapped house number is an exact ADDRESS match with no pin warning', async () => {
    mockUpstream([{ json: REITZ_69_MAPPED }]);
    const r = await geocodeSearch(uid(), '69 Reitz St, Potchefstroom');
    expect(r.reason).toBe('OK');
    expect(r.needsPinConfirmation).toBe(false);
    expect(r.predictions[0].precision).toBe('ADDRESS');
    expect(r.predictions[0].houseNumberMatched).toBe(true);
  });

  it('a different mapped number is NOT treated as a match', async () => {
    const other = [{ ...REITZ_69_MAPPED[0], address: { ...REITZ_69_MAPPED[0].address, house_number: '96' } }];
    mockUpstream([{ json: other }]);
    const r = await geocodeSearch(uid(), '69 Reitz Street, Potchefstroom');
    expect(r.reason).toBe('HOUSE_NUMBER_NOT_ON_MAP');
    expect(r.needsPinConfirmation).toBe(true);
    expect(r.predictions[0].houseNumberMatched).toBe(false);
  });

  it('retries without the house number when the full address finds nothing (bounded, flagged)', async () => {
    const { calls } = mockUpstream([{ json: [] }, { json: REITZ_STREET_ONLY }]);
    const r = await geocodeSearch(uid(), '69 Reitz Street, Potchefstroom');
    expect(calls).toHaveLength(2);
    expect(decodeURIComponent(calls[1])).toContain('q=Reitz Street, Potchefstroom');
    expect(r.state).toBe('RESULTS');
    expect(r.needsPinConfirmation).toBe(true);
    expect(r.fallback).toBe('STREET_ONLY');
  });

  it('no match anywhere is EMPTY with a manual-pin message and zero predictions (no invented place)', async () => {
    const { calls } = mockUpstream([{ json: [] }]);
    const r = await geocodeSearch(uid(), '1 Nowhereville Lane, Atlantis');
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(r.state).toBe('EMPTY');
    expect(r.predictions).toEqual([]);
    expect(r.reason).toBe('NO_MATCH');
    expect(r.needsPinConfirmation).toBe(true);
    expect(r.message).toMatch(/pin/i);
  });

  it('upstream HTTP error is FAILED (not an empty success) and is not cached', async () => {
    mockUpstream([{ status: 503 }]);
    const q = '69 Reitz Street, Potchefstroom';
    const bad = await geocodeSearch(uid(), q);
    expect(bad.state).toBe('FAILED');
    expect(bad.reason).toBe('UPSTREAM_ERROR');
    expect(bad.predictions).toEqual([]);
    jest.restoreAllMocks();
    mockUpstream([{ json: REITZ_STREET_ONLY }]);
    const good = await geocodeSearch(uid(), q);
    expect(good.state).toBe('RESULTS');
    expect(good.cached).toBe(false);
  });

  it('network exception is FAILED, never a fabricated result', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const r = await geocodeSearch(uid(), '69 Reitz Street, Potchefstroom');
    expect(r.state).toBe('FAILED');
    expect(r.predictions).toEqual([]);
  });

  it('repeat query is served from cache with identical honesty flags', async () => {
    const { calls } = mockUpstream([{ json: REITZ_STREET_ONLY }]);
    const id = uid();
    await geocodeSearch(id, '69 Reitz Street, Potchefstroom');
    const again = await geocodeSearch(id, '69 Reitz Street, Potchefstroom');
    expect(calls).toHaveLength(1);
    expect(again.cached).toBe(true);
    expect(again.needsPinConfirmation).toBe(true);
  });
});
