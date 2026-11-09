import {
  WAITING_COMPLIMENTARY_MS,
  WAITING_RATE_CENTS_PER_MIN,
  waitingChargesFromBillableMs,
  computeWaiting,
  waitingFieldsOnArrive,
  waitingFieldsOnPause,
  resolveWaitingForCompletion,
  waitingSnapshotFromTrip,
} from '../src/services/waitingPolicy';

describe('waitingPolicy pure helpers', () => {
  test('constants match 3-minute complimentary @ R2.50/min', () => {
    expect(WAITING_COMPLIMENTARY_MS).toBe(180_000);
    expect(WAITING_RATE_CENTS_PER_MIN).toBe(250);
  });

  test('waitingChargesFromBillableMs is half-up per fractional minute', () => {
    expect(waitingChargesFromBillableMs(0)).toBe(0);
    expect(waitingChargesFromBillableMs(60_000)).toBe(250); // exactly 1 min
    expect(waitingChargesFromBillableMs(30_000)).toBe(125); // 0.5 min → half-up 125
    expect(waitingChargesFromBillableMs(120_000)).toBe(500); // 2 min
    expect(waitingChargesFromBillableMs(90_000)).toBe(375); // 1.5 min
  });

  test('no arrivedAt → NONE / zero charges', () => {
    const w = computeWaiting({ arrivedAt: null, now: Date.now() });
    expect(w.phase).toBe('NONE');
    expect(w.waitingChargesCents).toBe(0);
    expect(w.waitingBillableMs).toBe(0);
  });

  test('within complimentary window → COMPLIMENTARY', () => {
    const arrivedAt = 1_000_000;
    const w = computeWaiting({ arrivedAt, now: arrivedAt + 60_000, endedAt: null });
    expect(w.phase).toBe('COMPLIMENTARY');
    expect(w.waitingBillableMs).toBe(0);
    expect(w.waitingChargesCents).toBe(0);
    expect(w.remainingComplimentaryMs).toBe(120_000);
    expect(w.waitingStartedAt).toBe(arrivedAt);
    expect(w.waitingEndedAt).toBeNull();
  });

  test('after complimentary until end → BILLABLE then PAUSED', () => {
    const arrivedAt = 1_000_000;
    const live = computeWaiting({
      arrivedAt,
      now: arrivedAt + WAITING_COMPLIMENTARY_MS + 60_000,
      endedAt: null,
    });
    expect(live.phase).toBe('BILLABLE');
    expect(live.waitingBillableMs).toBe(60_000);
    expect(live.waitingChargesCents).toBe(250);

    const paused = computeWaiting({
      arrivedAt,
      now: arrivedAt + WAITING_COMPLIMENTARY_MS + 60_000,
      endedAt: arrivedAt + WAITING_COMPLIMENTARY_MS + 60_000,
    });
    expect(paused.phase).toBe('PAUSED');
    expect(paused.waitingEndedAt).toBe(arrivedAt + WAITING_COMPLIMENTARY_MS + 60_000);
    expect(paused.waitingChargesCents).toBe(250);
  });

  test('preferStored finalized values are idempotent', () => {
    const arrivedAt = 1_000_000;
    const w = computeWaiting({
      arrivedAt,
      now: arrivedAt + 999_999,
      endedAt: arrivedAt + WAITING_COMPLIMENTARY_MS + 10_000,
      waitingFinalized: true,
      preferStored: true,
      storedWaitingBillableMs: 10_000,
      storedWaitingChargesCents: 42,
      storedWaitingEndedAt: arrivedAt + WAITING_COMPLIMENTARY_MS + 10_000,
      storedWaitingStartedAt: arrivedAt,
    });
    expect(w.phase).toBe('FINALIZED');
    expect(w.waitingChargesCents).toBe(42);
    expect(w.waitingBillableMs).toBe(10_000);
  });

  test('waitingFieldsOnArrive seeds policy fields', () => {
    const fields = waitingFieldsOnArrive(5_000);
    expect(fields.waitingComplimentaryMs).toBe(WAITING_COMPLIMENTARY_MS);
    expect(fields.waitingRateCentsPerMin).toBe(WAITING_RATE_CENTS_PER_MIN);
    expect(fields.waitingStartedAt).toBe(5_000);
    expect(fields.waitingFinalized).toBe(false);
  });

  test('waitingFieldsOnPause is idempotent when already finalized', () => {
    expect(
      waitingFieldsOnPause({ waitingFinalized: true, arrivedAt: 1 }, 2)
    ).toBeNull();

    const paused = waitingFieldsOnPause(
      { arrivedAt: 1_000_000, waitingFinalized: false },
      1_000_000 + WAITING_COMPLIMENTARY_MS + 120_000
    );
    expect(paused).not.toBeNull();
    expect(paused!.waitingFinalized).toBe(true);
    expect(paused!.waitingChargesCents).toBe(500);
  });

  test('resolveWaitingForCompletion prefers stored after PIN', () => {
    const data = {
      arrivedAt: 1_000_000,
      waitingFinalized: true,
      waitingBillableMs: 45_000,
      waitingChargesCents: 188,
      waitingEndedAt: 1_000_000 + WAITING_COMPLIMENTARY_MS + 45_000,
      waitingStartedAt: 1_000_000,
      startedAt: 1_000_000 + WAITING_COMPLIMENTARY_MS + 45_000,
    };
    const w = resolveWaitingForCompletion(data, Date.now());
    expect(w.waitingChargesCents).toBe(188);
    expect(w.phase).toBe('FINALIZED');
  });

  test('waitingSnapshotFromTrip live ARRIVED estimate', () => {
    const arrivedAt = Date.now() - 60_000;
    const snap = waitingSnapshotFromTrip({ status: 'ARRIVED', arrivedAt }, Date.now());
    expect(snap.phase).toBe('COMPLIMENTARY');
    expect(snap.note.toLowerCase()).toContain('complimentary');
  });
});
