import {
  DEFAULT_PICKUP_HOURS_PREFERENCES,
  PICKUP_HOURS_MESSAGES,
  decidePickupHoursDelivery,
  isDrivingNow,
  isInQuietHours,
  johannesburgClock,
  periodForMinutes,
  pickupDeliveryId,
  validatePickupHoursPreferences,
  type PickupDriverFacts,
  type PickupHoursPreferences,
} from '../src/services/pickupHoursPolicy';

// 2026-12-07 is a Monday. SAST is UTC+2 with no DST, so these are Johannesburg wall-clock times.
const sast = (hh: number, mm: number, day = 7) => Date.UTC(2026, 11, day, hh - 2, mm);

const enabledPrefs: PickupHoursPreferences = {
  ...DEFAULT_PICKUP_HOURS_PREFERENCES,
  enabled: true,
};

const parkedDriver: PickupDriverFacts = {
  isDriver: true,
  accountSuspended: false,
  verificationApproved: true,
  mandatoryRestActive: false,
  documentsEligible: true,
  hasActiveTrip: false,
  drivingNow: false,
};

function decide(
  nowMs: number,
  overrides: { prefs?: Partial<PickupHoursPreferences>; driver?: Partial<PickupDriverFacts>; quiet?: { startMin: number; endMin: number } | null; alreadySentForPeriod?: boolean } = {}
) {
  return decidePickupHoursDelivery({
    clock: johannesburgClock(nowMs),
    prefs: { ...enabledPrefs, ...(overrides.prefs ?? {}) },
    quiet: overrides.quiet ?? null,
    driver: { ...parkedDriver, ...(overrides.driver ?? {}) },
    alreadySentForPeriod: overrides.alreadySentForPeriod ?? false,
  });
}

describe('Elite Pickup Hours: clock and windows', () => {
  it('converts UTC instants to Johannesburg date, minutes and ISO weekday', () => {
    const clock = johannesburgClock(sast(7, 30));
    expect(clock.date).toBe('2026-12-07');
    expect(clock.minutes).toBe(7 * 60 + 30);
    expect(clock.isoWeekday).toBe(1); // Monday
  });

  it('maps the three windows exactly as specified', () => {
    expect(periodForMinutes(5 * 60)).toBe('MORNING');
    expect(periodForMinutes(11 * 60 + 59)).toBe('MORNING');
    expect(periodForMinutes(12 * 60)).toBe('AFTERNOON');
    expect(periodForMinutes(17 * 60 + 59)).toBe('AFTERNOON');
    expect(periodForMinutes(18 * 60)).toBe('EVENING');
    expect(periodForMinutes(21 * 60 + 59)).toBe('EVENING');
    expect(periodForMinutes(22 * 60)).toBeNull();
    expect(periodForMinutes(4 * 60 + 59)).toBeNull();
  });

  it('handles quiet hours that wrap midnight', () => {
    const quiet = { startMin: 22 * 60, endMin: 6 * 60 };
    expect(isInQuietHours(23 * 60, quiet)).toBe(true);
    expect(isInQuietHours(5 * 60, quiet)).toBe(true);
    expect(isInQuietHours(7 * 60, quiet)).toBe(false);
    expect(isInQuietHours(12 * 60, null)).toBe(false);
  });
});

describe('Elite Pickup Hours: preferences', () => {
  it('is opt-in by default', () => {
    expect(DEFAULT_PICKUP_HOURS_PREFERENCES.enabled).toBe(false);
  });

  it('accepts a valid preference document', () => {
    const result = validatePickupHoursPreferences({ enabled: true, workingDays: [1, 2, 3, 4, 5] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.enabled).toBe(true);
      expect(result.value.workingDays).toEqual([1, 2, 3, 4, 5]);
    }
  });

  it('rejects a preferred time outside its period window', () => {
    const result = validatePickupHoursPreferences({ enabled: true, preferredTimes: { MORNING: '13:00' } });
    expect(result.ok).toBe(false);
  });

  it('accepts a preferred time inside its window and normalises it', () => {
    const result = validatePickupHoursPreferences({ enabled: true, preferredTimes: { MORNING: '07:15' } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.preferredTimes.MORNING).toBe('07:15');
  });

  it('rejects enabling with no pickup periods selected', () => {
    const result = validatePickupHoursPreferences({
      enabled: true,
      periods: { MORNING: false, AFTERNOON: false, EVENING: false },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects invalid ISO weekdays', () => {
    expect(validatePickupHoursPreferences({ enabled: true, workingDays: [0, 8] }).ok).toBe(false);
  });

  it('rejects non-object bodies', () => {
    expect(validatePickupHoursPreferences('nope').ok).toBe(false);
    expect(validatePickupHoursPreferences([]).ok).toBe(false);
  });
});

describe('Elite Pickup Hours: delivery decisions', () => {
  it('sends the morning reminder when everything is eligible', () => {
    const decision = decide(sast(7, 30));
    expect(decision).toEqual({ action: 'SEND', period: 'MORNING', date: '2026-12-07' });
  });

  it('is skipped when the driver has not opted in', () => {
    expect(decide(sast(7, 30), { prefs: { enabled: false } })).toEqual({ action: 'SKIP', reason: 'DISABLED' });
  });

  it('is skipped for non-drivers', () => {
    expect(decide(sast(7, 30), { driver: { isDriver: false } })).toEqual({ action: 'SKIP', reason: 'NOT_DRIVER' });
  });

  it('is skipped outside every window', () => {
    expect(decide(sast(23, 0))).toEqual({ action: 'SKIP', reason: 'OUTSIDE_WINDOW' });
  });

  it('respects the driver preferred time', () => {
    const decision = decide(sast(7, 30), { prefs: { preferredTimes: { MORNING: '08:00' } } });
    expect(decision).toEqual({ action: 'SKIP', reason: 'BEFORE_PREFERRED_TIME' });
  });

  it('skips on non-working days', () => {
    expect(decide(sast(7, 30), { prefs: { workingDays: [2, 3, 4, 5, 6] } })).toEqual({ action: 'SKIP', reason: 'NOT_WORKING_DAY' });
  });

  it('skips a disabled period', () => {
    expect(decide(sast(7, 30), { prefs: { periods: { MORNING: false, AFTERNOON: true, EVENING: true } } })).toEqual({
      action: 'SKIP',
      reason: 'PERIOD_DISABLED',
    });
  });

  it('respects quiet hours', () => {
    expect(decide(sast(7, 30), { quiet: { startMin: 6 * 60, endMin: 8 * 60 } })).toEqual({ action: 'SKIP', reason: 'QUIET_HOURS' });
  });

  it('never sends twice for the same period', () => {
    expect(decide(sast(7, 30), { alreadySentForPeriod: true })).toEqual({ action: 'SKIP', reason: 'ALREADY_SENT' });
  });

  it('suppresses for suspension, unapproved accounts, mandatory rest and ineligible documents', () => {
    expect(decide(sast(7, 30), { driver: { accountSuspended: true } })).toEqual({ action: 'SKIP', reason: 'SUSPENDED' });
    expect(decide(sast(7, 30), { driver: { verificationApproved: false } })).toEqual({ action: 'SKIP', reason: 'NOT_APPROVED' });
    expect(decide(sast(7, 30), { driver: { mandatoryRestActive: true } })).toEqual({ action: 'SKIP', reason: 'MANDATORY_REST' });
    expect(decide(sast(7, 30), { driver: { documentsEligible: false } })).toEqual({
      action: 'SKIP',
      reason: 'DOCUMENTS_NOT_ELIGIBLE',
    });
  });

  it('postpones (never drops) while the driver has an active trip or is driving', () => {
    expect(decide(sast(7, 30), { driver: { hasActiveTrip: true } })).toEqual({
      action: 'POSTPONE',
      period: 'MORNING',
      date: '2026-12-07',
      reason: 'ACTIVE_TRIP',
    });
    expect(decide(sast(7, 30), { driver: { drivingNow: true } })).toEqual({
      action: 'POSTPONE',
      period: 'MORNING',
      date: '2026-12-07',
      reason: 'DRIVING',
    });
  });
});

describe('Elite Pickup Hours: driving detection', () => {
  const now = 1_000_000;
  it('treats a fresh fast fix as driving', () => {
    expect(isDrivingNow({ speedMps: 10, updatedAt: now - 10_000 }, now)).toBe(true);
  });
  it('ignores stale or slow or missing data', () => {
    expect(isDrivingNow({ speedMps: 10, updatedAt: now - 10 * 60_000 }, now)).toBe(false);
    expect(isDrivingNow({ speedMps: 1, updatedAt: now - 1_000 }, now)).toBe(false);
    expect(isDrivingNow(null, now)).toBe(false);
    expect(isDrivingNow({ speedMps: 'fast', updatedAt: now }, now)).toBe(false);
  });
});

describe('Elite Pickup Hours: copy and identifiers', () => {
  it('uses the approved exact titles', () => {
    expect(PICKUP_HOURS_MESSAGES.MORNING.title).toBe('Good Morning, Elite Driver!');
    expect(PICKUP_HOURS_MESSAGES.AFTERNOON.title).toBe('Good Afternoon, Elite Driver!');
    expect(PICKUP_HOURS_MESSAGES.EVENING.title).toBe('Good Evening, Elite Driver!');
  });

  it('builds deterministic idempotency ids per driver, date and period', () => {
    expect(pickupDeliveryId('uid1', '2026-12-07', 'MORNING')).toBe('uid1_2026-12-07_MORNING');
    expect(pickupDeliveryId('uid1', '2026-12-07', 'MORNING')).not.toBe(pickupDeliveryId('uid1', '2026-12-07', 'EVENING'));
  });
});
