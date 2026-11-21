import {
  assertNoTeleportJump,
  assertNotOutdatedSample,
  validateLocationPing,
  DriverTripLocationError
} from '../../src/services/driverTripLocationService';

describe('driverTripLocationService validation', () => {
  const now = Date.UTC(2026, 10, 20, 12, 0, 0);

  it('accepts a fresh accurate fix', () => {
    const v = validateLocationPing(
      {
        latitude: -26.1076,
        longitude: 28.0567,
        accuracy: 12,
        heading: 90,
        speed: 8,
        clientTimestampMs: now - 1000
      },
      now
    );
    expect(v.latitude).toBeCloseTo(-26.1076);
    expect(v.accuracy).toBe(12);
    expect(v.clientTimestampMs).toBe(now - 1000);
  });

  it('rejects null island', () => {
    expect(() =>
      validateLocationPing({ latitude: 0, longitude: 0, accuracy: 10, clientTimestampMs: now }, now)
    ).toThrow(DriverTripLocationError);
  });

  it('rejects poor accuracy', () => {
    expect(() =>
      validateLocationPing(
        { latitude: -26.1, longitude: 28.05, accuracy: 120, clientTimestampMs: now },
        now
      )
    ).toThrow(/accuracy/i);
  });

  it('rejects teleport jumps', () => {
    expect(() =>
      assertNoTeleportJump(
        { latitude: -26.1, longitude: 28.05, updatedAt: now - 2000 },
        { latitude: -25.7, longitude: 28.2, updatedAt: now }
      )
    ).toThrow(/jump/i);
  });

  it('allows small movement', () => {
    expect(() =>
      assertNoTeleportJump(
        { latitude: -26.1076, longitude: 28.0567, updatedAt: now - 5000 },
        { latitude: -26.108, longitude: 28.057, updatedAt: now }
      )
    ).not.toThrow();
  });

  it('rejects outdated client timestamps', () => {
    expect(() =>
      assertNotOutdatedSample(
        { clientTimestampMs: now - 1000, updatedAt: now - 900 },
        { clientTimestampMs: now - 5000 }
      )
    ).toThrow(/Outdated/);
  });

  it('rejects older sequences', () => {
    expect(() =>
      assertNotOutdatedSample({ sequence: 10, clientTimestampMs: now }, { clientTimestampMs: now + 1, sequence: 9 })
    ).toThrow(/sequence/);
  });

  it('rejects duplicate sequences', () => {
    expect(() =>
      assertNotOutdatedSample({ sequence: 10 }, { clientTimestampMs: now, sequence: 10 })
    ).toThrow(/Duplicate/);
  });

  it('accepts newer sequences even if client clock drifts back slightly', () => {
    expect(() =>
      assertNotOutdatedSample(
        { sequence: 10, clientTimestampMs: now },
        { clientTimestampMs: now - 2000, sequence: 11 }
      )
    ).not.toThrow();
  });
});
