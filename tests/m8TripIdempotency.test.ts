/**
 * M8.2 soft-idempotent trip transitions + navigation target + stuck detection (pure).
 */
import {
  softAcceptIfAlreadyAssigned,
  softArriveIfAlreadyArrived,
  softStartIfAlreadyInProgress,
  softCompleteIfAlreadyCompleted,
  softCancelIfAlreadyCancelled,
  navigationTargetForStatus,
} from '../src/services/tripTransitionIdempotency';
import { evaluateStuckTrip, stuckTripThresholdsMs } from '../src/services/stuckTripDetectionService';
import { assertNotOutdatedSample, validateLocationPing } from '../src/services/driverTripLocationService';
import { LIVE_CHARGING_ENABLED } from '../src/platform/liveGates';

describe('M8 LIVE_CHARGING_ENABLED', () => {
  it('remains false', () => {
    expect(LIVE_CHARGING_ENABLED).toBe(false);
  });
});

describe('M8 soft idempotency', () => {
  it('replays accept for same assigned driver', () => {
    const r = softAcceptIfAlreadyAssigned('t1', 'd1', {
      driverUid: 'd1',
      status: 'ACCEPTED',
      assignmentStatus: 'LIVE',
      passengerUid: 'p1',
    });
    expect(r?.replayed).toBe(true);
    expect(r?.status).toBe('ACCEPTED');
  });

  it('does not soft-accept for a different driver', () => {
    expect(
      softAcceptIfAlreadyAssigned('t1', 'd2', {
        driverUid: 'd1',
        status: 'ACCEPTED',
        passengerUid: 'p1',
      })
    ).toBeNull();
  });

  it('replays arrive when already ARRIVED/IN_PROGRESS', () => {
    expect(softArriveIfAlreadyArrived('t1', 'd1', { driverUid: 'd1', status: 'ARRIVED', passengerUid: 'p1' })?.replayed).toBe(
      true
    );
    expect(
      softArriveIfAlreadyArrived('t1', 'd1', { driverUid: 'd1', status: 'IN_PROGRESS', passengerUid: 'p1' })?.replayed
    ).toBe(true);
  });

  it('replays PIN start when already IN_PROGRESS without requiring PIN again', () => {
    const r = softStartIfAlreadyInProgress('t1', 'd1', {
      driverUid: 'd1',
      status: 'IN_PROGRESS',
      passengerUid: 'p1',
    });
    expect(r?.replayed).toBe(true);
  });

  it('does not soft-start when still ARRIVED', () => {
    expect(
      softStartIfAlreadyInProgress('t1', 'd1', { driverUid: 'd1', status: 'ARRIVED', passengerUid: 'p1' })
    ).toBeNull();
  });

  it('replays complete without duplicate finance side effects marker', () => {
    const r = softCompleteIfAlreadyCompleted('t1', 'd1', {
      driverUid: 'd1',
      status: 'COMPLETED',
      passengerUid: 'p1',
    });
    expect(r?.replayed).toBe(true);
    expect(r?.note).toMatch(/no duplicate financial/i);
  });

  it('rejects soft-complete for wrong driver', () => {
    expect(
      softCompleteIfAlreadyCompleted('t1', 'other', {
        driverUid: 'd1',
        status: 'COMPLETED',
        passengerUid: 'p1',
      })
    ).toBeNull();
  });

  it('replays cancel for passenger owner', () => {
    const r = softCancelIfAlreadyCancelled('t1', 'p1', 'PASSENGER', {
      status: 'CANCELLED',
      passengerUid: 'p1',
      driverUid: 'd1',
    });
    expect(r?.replayed).toBe(true);
  });
});

describe('M8 navigation target', () => {
  it('targets pickup before start and drop-off after', () => {
    expect(navigationTargetForStatus('ACCEPTED')).toBe('PICKUP');
    expect(navigationTargetForStatus('ARRIVED')).toBe('PICKUP');
    expect(navigationTargetForStatus('IN_PROGRESS')).toBe('DROPOFF');
    expect(navigationTargetForStatus('COMPLETED')).toBe('NONE');
    expect(navigationTargetForStatus('CANCELLED')).toBe('NONE');
  });
});

describe('M8 stuck trip detection', () => {
  it('flags long-lived ACCEPTED trips', () => {
    const now = Date.now();
    const thresholds = stuckTripThresholdsMs();
    const flag = evaluateStuckTrip(
      {
        status: 'ACCEPTED',
        updatedAt: now - thresholds.ACCEPTED - 1000,
        driverUid: 'd1',
        passengerUid: 'p1',
      },
      'stuck1',
      now
    );
    expect(flag?.recoveryEligibility).toBe('REVIEW_ONLY');
    expect(flag?.status).toBe('ACCEPTED');
  });

  it('does not flag fresh trips', () => {
    const now = Date.now();
    expect(
      evaluateStuckTrip(
        { status: 'ACCEPTED', updatedAt: now - 60_000, driverUid: 'd1', passengerUid: 'p1' },
        'fresh',
        now
      )
    ).toBeNull();
  });
});

describe('M8 location concurrency helpers', () => {
  it('rejects outdated GPS samples', () => {
    expect(() =>
      assertNotOutdatedSample(
        { clientTimestampMs: 2000, sequence: 5 },
        { clientTimestampMs: 1000, sequence: 4 }
      )
    ).toThrow(/Outdated/);
  });

  it('rejects invalid coordinates', () => {
    expect(() => validateLocationPing({ latitude: 0, longitude: 0, accuracy: 10 })).toThrow(/Null-island/);
  });
});
