import {
  REJECTED_TRIPS_CANDIDATE_LOOKUP_MAX,
  candidateTripIdsForRejectionLookup,
  rejectedIdSetFromSnapshots,
} from '../src/services/rejectedTripsBounds';

describe('rejectedTripsBounds', () => {
  test('candidate ids are unique, capped, and scoped to provided offer pool', () => {
    expect(REJECTED_TRIPS_CANDIDATE_LOOKUP_MAX).toBe(250);
    const ids = candidateTripIdsForRejectionLookup(['t1', 't1', '', 't2', 't3'], 2);
    expect(ids).toEqual(['t1', 't2']);
  });

  test('only existing rejected docs under the caller count — missing is not rejected', () => {
    const set = rejectedIdSetFromSnapshots([
      { id: 't1', exists: true },
      { id: 't2', exists: false },
    ]);
    expect(set.has('t1')).toBe(true);
    expect(set.has('t2')).toBe(false);
  });

  test('lookup never invents foreign driver rejection ids', () => {
    // Pure helper only sees snaps the caller fetched under their own uid path.
    const foreign = rejectedIdSetFromSnapshots([{ id: 'other-driver-trip', exists: false }]);
    expect(foreign.size).toBe(0);
  });
});
