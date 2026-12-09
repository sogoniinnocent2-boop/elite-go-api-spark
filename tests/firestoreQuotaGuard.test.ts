import {
  _resetFirestoreQuotaGuardForTests,
  firestoreQuotaPauseRemainingMs,
  isFirestoreQuotaError,
  isFirestoreQuotaPaused,
  noteFirestoreQuotaExhausted,
} from '../src/platform/firestoreQuotaGuard';

describe('firestoreQuotaGuard', () => {
  beforeEach(() => {
    _resetFirestoreQuotaGuardForTests();
  });

  it('detects RESOURCE_EXHAUSTED / quota messages and gRPC code 8', () => {
    expect(isFirestoreQuotaError(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'))).toBe(true);
    expect(isFirestoreQuotaError({ code: 8, message: 'Quota exceeded' })).toBe(true);
    expect(isFirestoreQuotaError(new Error('permission-denied'))).toBe(false);
  });

  it('opens a pause window when quota is exhausted', () => {
    expect(isFirestoreQuotaPaused()).toBe(false);
    noteFirestoreQuotaExhausted(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'));
    expect(isFirestoreQuotaPaused()).toBe(true);
    expect(firestoreQuotaPauseRemainingMs()).toBeGreaterThan(0);
  });

  it('clears the pause after a successful Firestore operation', () => {
    const { noteFirestoreQuotaRecovered } = require('../src/platform/firestoreQuotaGuard');
    noteFirestoreQuotaExhausted(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'));
    expect(isFirestoreQuotaPaused()).toBe(true);
    noteFirestoreQuotaRecovered();
    expect(isFirestoreQuotaPaused()).toBe(false);
  });
});
