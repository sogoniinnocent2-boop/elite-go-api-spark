import {
  canMarkArrivedForSchedule,
  evaluateDriverScheduleConflict,
  isFutureScheduleReservation,
  SCHEDULE_EARLY_ARRIVE_MS,
  SCHEDULE_LIVE_DISPATCH_LEAD_MS,
  windowsOverlap,
  estimateDurationMs,
} from '../src/services/scheduleReservation';

describe('scheduleReservation', () => {
  const now = Date.UTC(2026, 10, 12, 10, 0, 0);

  it('estimates duration from distance', () => {
    expect(estimateDurationMs(40)).toBeGreaterThan(15 * 60 * 1000);
    expect(estimateDurationMs(null)).toBe(30 * 60 * 1000);
  });

  it('detects window overlap', () => {
    expect(windowsOverlap({ start: 0, end: 10 }, { start: 5, end: 15 })).toBe(true);
    expect(windowsOverlap({ start: 0, end: 10 }, { start: 10, end: 20 })).toBe(false);
  });

  it('treats far-future SCHEDULED as reservation', () => {
    expect(
      isFutureScheduleReservation(
        {
          bookingType: 'SCHEDULED',
          status: 'SCHEDULED',
          scheduledFor: now + SCHEDULE_LIVE_DISPATCH_LEAD_MS + 60_000,
        },
        now
      )
    ).toBe(true);
  });

  it('treats near-pickup SCHEDULED as live path', () => {
    expect(
      isFutureScheduleReservation(
        {
          bookingType: 'SCHEDULED',
          status: 'SCHEDULED',
          scheduledFor: now + Math.floor(SCHEDULE_LIVE_DISPATCH_LEAD_MS / 2),
        },
        now
      )
    ).toBe(false);
  });

  it('blocks arrive hours before pickup', () => {
    const scheduledFor = now + 3 * 60 * 60 * 1000;
    const gate = canMarkArrivedForSchedule(
      { bookingType: 'SCHEDULED', scheduledFor },
      now
    );
    expect(gate.ok).toBe(false);
    expect(gate.code).toBe('TOO_EARLY_TO_ARRIVE');
    expect(gate.earliestArriveAt).toBe(scheduledFor - SCHEDULE_EARLY_ARRIVE_MS);
  });

  it('allows arrive inside early window', () => {
    const scheduledFor = now + Math.floor(SCHEDULE_EARLY_ARRIVE_MS / 2);
    expect(canMarkArrivedForSchedule({ bookingType: 'SCHEDULED', scheduledFor }, now).ok).toBe(true);
  });

  it('conflicts on live trip', () => {
    const result = evaluateDriverScheduleConflict({
      candidate: { tripId: 'new', scheduledFor: now + 2 * 60 * 60 * 1000 },
      existing: [{ tripId: 'live', status: 'ACCEPTED' }],
    });
    expect(result.conflict).toBe(true);
    expect(result.reason).toBe('LIVE_TRIP');
  });

  it('conflicts on overlapping reserved schedules but not distant ones', () => {
    const overlap = evaluateDriverScheduleConflict({
      candidate: {
        tripId: 'a',
        scheduledFor: now + 2 * 60 * 60 * 1000,
        estimatedDurationMs: 30 * 60 * 1000,
      },
      existing: [
        {
          tripId: 'b',
          status: 'SCHEDULED',
          assignmentStatus: 'RESERVED',
          scheduledFor: now + 2 * 60 * 60 * 1000 + 10 * 60 * 1000,
          estimatedDurationMs: 30 * 60 * 1000,
        },
      ],
    });
    expect(overlap.conflict).toBe(true);
    expect(overlap.reason).toBe('SCHEDULE_OVERLAP');

    const distant = evaluateDriverScheduleConflict({
      candidate: {
        tripId: 'a',
        scheduledFor: now + 2 * 60 * 60 * 1000,
        estimatedDurationMs: 30 * 60 * 1000,
      },
      existing: [
        {
          tripId: 'c',
          status: 'SCHEDULED',
          assignmentStatus: 'RESERVED',
          scheduledFor: now + 8 * 60 * 60 * 1000,
          estimatedDurationMs: 30 * 60 * 1000,
        },
      ],
    });
    expect(distant.conflict).toBe(false);
  });
});
