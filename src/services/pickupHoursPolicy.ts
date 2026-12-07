/**
 * ELITE PICKUP HOURS — pure policy (no Firestore access; unit-testable).
 *
 * Decides whether a single driver should receive a pickup-hours reminder right now.
 * The scheduler (pickupHoursService) gathers the facts; this module only decides.
 *
 * Local time is always Africa/Johannesburg, regardless of server timezone.
 */

export const PICKUP_TIME_ZONE = 'Africa/Johannesburg';

export const PICKUP_PERIODS = ['MORNING', 'AFTERNOON', 'EVENING'] as const;
export type PickupPeriod = (typeof PICKUP_PERIODS)[number];

/** Start-inclusive, end-exclusive minute windows in Johannesburg local time. */
export const PICKUP_PERIOD_WINDOWS: Record<PickupPeriod, { startMin: number; endMin: number }> = {
  MORNING: { startMin: 5 * 60, endMin: 12 * 60 },       // 05:00–11:59
  AFTERNOON: { startMin: 12 * 60, endMin: 18 * 60 },    // 12:00–17:59
  EVENING: { startMin: 18 * 60, endMin: 22 * 60 },      // 18:00–21:59
};

export interface JohannesburgClock {
  /** YYYY-MM-DD in Johannesburg. */
  date: string;
  /** Minutes since local midnight. */
  minutes: number;
  /** ISO weekday: Monday = 1 … Sunday = 7. */
  isoWeekday: number;
}

const WEEKDAY_TO_ISO: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function isValidPickupTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function clockInTimeZone(nowMs: number, timeZone: string = PICKUP_TIME_ZONE): JohannesburgClock {
  const tz = isValidPickupTimeZone(timeZone) ? timeZone.trim() : PICKUP_TIME_ZONE;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: hour * 60 + Number(get('minute')),
    isoWeekday: WEEKDAY_TO_ISO[get('weekday')] ?? 0,
  };
}

export function johannesburgClock(nowMs: number): JohannesburgClock {
  return clockInTimeZone(nowMs, PICKUP_TIME_ZONE);
}

export function periodForMinutes(minutes: number): PickupPeriod | null {
  for (const period of PICKUP_PERIODS) {
    const w = PICKUP_PERIOD_WINDOWS[period];
    if (minutes >= w.startMin && minutes < w.endMin) return period;
  }
  return null;
}

/** "HH:mm" → minutes since midnight, or null when malformed. */
export function parseHhMm(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatHhMm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export interface PickupHoursPreferences {
  /** Master switch. False = "No pickup-hours notifications". */
  enabled: boolean;
  periods: Record<PickupPeriod, boolean>;
  /** ISO weekdays (1 = Monday … 7 = Sunday) the driver wants reminders on. */
  workingDays: number[];
  /** Optional driver-chosen send time per period, "HH:mm", inside that period's window. */
  preferredTimes: Partial<Record<PickupPeriod, string>>;
  /** Optional IANA timezone override (defaults to Africa/Johannesburg). */
  timeZone?: string;
}

/**
 * Opt-in by default: reminders start only after the driver switches them on in
 * "My Elite Working Hours". All periods are pre-selected so one switch is enough.
 */
export const DEFAULT_PICKUP_HOURS_PREFERENCES: PickupHoursPreferences = {
  enabled: false,
  periods: { MORNING: true, AFTERNOON: true, EVENING: true },
  workingDays: [1, 2, 3, 4, 5, 6, 7],
  preferredTimes: {},
  timeZone: PICKUP_TIME_ZONE,
};

export type PreferenceValidation =
  | { ok: true; value: PickupHoursPreferences }
  | { ok: false; errors: string[] };

/**
 * Validates a full preference document from a client or admin. Unknown keys are ignored.
 * Missing fields fall back to the current value so partial PUTs stay safe.
 */
export function validatePickupHoursPreferences(
  input: unknown,
  current: PickupHoursPreferences = DEFAULT_PICKUP_HOURS_PREFERENCES
): PreferenceValidation {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Body must be an object.'] };
  }
  const src = input as Record<string, unknown>;
  const next: PickupHoursPreferences = {
    enabled: current.enabled,
    periods: { ...current.periods },
    workingDays: [...current.workingDays],
    preferredTimes: { ...current.preferredTimes },
    timeZone: current.timeZone ?? PICKUP_TIME_ZONE,
  };

  const rawTz = src.timeZone ?? src.timezone;
  if (rawTz !== undefined) {
    if (!isValidPickupTimeZone(rawTz)) errors.push('timeZone must be a valid IANA timezone (e.g., Africa/Johannesburg).');
    else next.timeZone = rawTz.trim();
  }

  if (src.enabled !== undefined) {
    if (typeof src.enabled !== 'boolean') errors.push('enabled must be true or false.');
    else next.enabled = src.enabled;
  }

  if (src.periods !== undefined) {
    if (!src.periods || typeof src.periods !== 'object') {
      errors.push('periods must be an object of booleans.');
    } else {
      const p = src.periods as Record<string, unknown>;
      for (const period of PICKUP_PERIODS) {
        if (p[period] === undefined) continue;
        if (typeof p[period] !== 'boolean') errors.push(`periods.${period} must be true or false.`);
        else next.periods[period] = p[period] as boolean;
      }
    }
  }

  if (src.workingDays !== undefined) {
    const days = src.workingDays;
    if (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
      errors.push('workingDays must be ISO weekdays 1 (Monday) to 7 (Sunday).');
    } else {
      next.workingDays = [...new Set(days as number[])].sort((a, b) => a - b);
    }
  }

  if (src.preferredTimes !== undefined) {
    if (!src.preferredTimes || typeof src.preferredTimes !== 'object') {
      errors.push('preferredTimes must be an object keyed by period.');
    } else {
      const times = src.preferredTimes as Record<string, unknown>;
      const cleaned: Partial<Record<PickupPeriod, string>> = {};
      for (const period of PICKUP_PERIODS) {
        const raw = times[period];
        if (raw === undefined || raw === null || raw === '') continue;
        const minutes = parseHhMm(raw);
        const w = PICKUP_PERIOD_WINDOWS[period];
        if (minutes === null || minutes < w.startMin || minutes >= w.endMin) {
          errors.push(`preferredTimes.${period} must be HH:mm inside that period's window.`);
        } else {
          cleaned[period] = formatHhMm(minutes);
        }
      }
      next.preferredTimes = cleaned;
    }
  }

  if (next.enabled && !PICKUP_PERIODS.some((p) => next.periods[p])) {
    errors.push('Choose at least one pickup period, or turn pickup-hours notifications off.');
  }
  if (next.enabled && next.workingDays.length === 0) {
    errors.push('Choose at least one working day.');
  }

  return errors.length ? { ok: false, errors } : { ok: true, value: next };
}

export interface PickupQuietHours {
  startMin: number;
  endMin: number;
}

/** Quiet hours in Johannesburg minutes; wraps midnight. Null when not configured. */
export function isInQuietHours(minutes: number, quiet: PickupQuietHours | null): boolean {
  if (!quiet) return false;
  const { startMin, endMin } = quiet;
  if (startMin === endMin) return false;
  if (startMin < endMin) return minutes >= startMin && minutes < endMin;
  return minutes >= startMin || minutes < endMin;
}

export interface PickupDriverFacts {
  isDriver: boolean;
  accountSuspended: boolean;
  /** Verification approved so the driver is allowed to receive trips at all. */
  verificationApproved: boolean;
  /** Has ACCEPTED / ARRIVED / IN_PROGRESS trip. */
  hasActiveTrip: boolean;
  /** Mandatory rest currently in force (users.mandatoryRestUntilMs in the future). */
  mandatoryRestActive: boolean;
  /** Fresh GPS speed above the driving threshold. */
  drivingNow: boolean;
  /** No EXPIRED mandatory document or disc reasons from the eligibility evaluation. */
  documentsEligible: boolean;
}

export type PickupDecision =
  | { action: 'SEND'; period: PickupPeriod; date: string }
  | { action: 'POSTPONE'; period: PickupPeriod; date: string; reason: 'ACTIVE_TRIP' | 'DRIVING' }
  | { action: 'SKIP'; reason: PickupSkipReason };

export type PickupSkipReason =
  | 'NOT_DRIVER'
  | 'DISABLED'
  | 'OUTSIDE_WINDOW'
  | 'PERIOD_DISABLED'
  | 'NOT_WORKING_DAY'
  | 'BEFORE_PREFERRED_TIME'
  | 'QUIET_HOURS'
  | 'SUSPENDED'
  | 'NOT_APPROVED'
  | 'MANDATORY_REST'
  | 'DOCUMENTS_NOT_ELIGIBLE'
  | 'ALREADY_SENT';

export function sendMinutesFor(period: PickupPeriod, prefs: PickupHoursPreferences): number {
  const preferred = parseHhMm(prefs.preferredTimes[period]);
  return preferred ?? PICKUP_PERIOD_WINDOWS[period].startMin;
}

/**
 * Ordered gates. Hard suppressions (suspension, rest, documents) never postpone; trip/driving
 * conditions postpone so the reminder can still arrive later in the same period.
 */
export function decidePickupHoursDelivery(input: {
  clock: JohannesburgClock;
  prefs: PickupHoursPreferences;
  quiet: PickupQuietHours | null;
  driver: PickupDriverFacts;
  alreadySentForPeriod: boolean;
}): PickupDecision {
  const { clock, prefs, quiet, driver } = input;
  if (!driver.isDriver) return { action: 'SKIP', reason: 'NOT_DRIVER' };
  if (!prefs.enabled) return { action: 'SKIP', reason: 'DISABLED' };

  const period = periodForMinutes(clock.minutes);
  if (!period) return { action: 'SKIP', reason: 'OUTSIDE_WINDOW' };
  if (!prefs.periods[period]) return { action: 'SKIP', reason: 'PERIOD_DISABLED' };
  if (!prefs.workingDays.includes(clock.isoWeekday)) return { action: 'SKIP', reason: 'NOT_WORKING_DAY' };
  if (clock.minutes < sendMinutesFor(period, prefs)) return { action: 'SKIP', reason: 'BEFORE_PREFERRED_TIME' };
  if (isInQuietHours(clock.minutes, quiet)) return { action: 'SKIP', reason: 'QUIET_HOURS' };
  if (driver.accountSuspended) return { action: 'SKIP', reason: 'SUSPENDED' };
  if (!driver.verificationApproved) return { action: 'SKIP', reason: 'NOT_APPROVED' };
  if (driver.mandatoryRestActive) return { action: 'SKIP', reason: 'MANDATORY_REST' };
  if (input.alreadySentForPeriod) return { action: 'SKIP', reason: 'ALREADY_SENT' };
  if (!driver.documentsEligible) return { action: 'SKIP', reason: 'DOCUMENTS_NOT_ELIGIBLE' };
  if (driver.hasActiveTrip) return { action: 'POSTPONE', period, date: clock.date, reason: 'ACTIVE_TRIP' };
  if (driver.drivingNow) return { action: 'POSTPONE', period, date: clock.date, reason: 'DRIVING' };
  return { action: 'SEND', period, date: clock.date };
}

/** Driving threshold: 4 m/s (~14 km/h) with a fresh GPS fix is treated as moving. */
export const DRIVING_SPEED_THRESHOLD_MPS = 4;
export const DRIVING_FRESHNESS_MS = 2 * 60 * 1000;

export function isDrivingNow(
  lastKnown: { speedMps?: unknown; updatedAt?: unknown } | null | undefined,
  nowMs: number
): boolean {
  if (!lastKnown) return false;
  const speed = typeof lastKnown.speedMps === 'number' ? lastKnown.speedMps : null;
  const updatedAt = typeof lastKnown.updatedAt === 'number' ? lastKnown.updatedAt : null;
  if (speed === null || updatedAt === null) return false;
  if (nowMs - updatedAt > DRIVING_FRESHNESS_MS) return false;
  return speed >= DRIVING_SPEED_THRESHOLD_MPS;
}

/**
 * Approved content (Section 1.1–1.3). Title and message are exact copy from the product brief;
 * the message is the push body, and the same text is stored in the inbox.
 */
export const PICKUP_HOURS_MESSAGES: Record<
  PickupPeriod,
  { title: string; message: string; action: 'Open Driver Dashboard' }
> = {
  MORNING: {
    title: 'Good Morning, Elite Driver!',
    message:
      'Good morning, Elite Driver!\n\nA new day brings new opportunities with Elite Go. Make sure your vehicle is ready, your required documents are up to date, and your account is eligible to receive trips.\n\nWhen you are ready, go online and check for available ride opportunities in your area.\n\nDrive safely. Your safety and the safety of your passengers always come first.\n\nElite Go (TEC)',
    action: 'Open Driver Dashboard',
  },
  AFTERNOON: {
    title: 'Good Afternoon, Elite Driver!',
    message:
      'Good afternoon, Elite Driver!\n\nYour afternoon with Elite Go is here. If you are available to work, check your driver status, vehicle readiness, and trip opportunities.\n\nStay professional, remain alert, and remember that every passenger deserves an excellent journey.\n\nElite Go (TEC)',
    action: 'Open Driver Dashboard',
  },
  EVENING: {
    title: 'Good Evening, Elite Driver!',
    message:
      'Good evening, Elite Driver!\n\nEvening ride opportunities may be available in your area. Check your availability and ensure your vehicle is ready before going online.\n\nPlease drive carefully, remain alert, and never work when you are tired.\n\nYour safety matters to Elite Go.\n\nElite Go (TEC)',
    action: 'Open Driver Dashboard',
  },
};

/** Idempotent claim id: one delivery per driver, local date and period. */
export function pickupDeliveryId(uid: string, date: string, period: PickupPeriod): string {
  return `${uid}_${date}_${period}`;
}

/** Idempotency key shared with the notification service so retries never double-send. */
export function pickupIdempotencyKey(uid: string, date: string, period: PickupPeriod): string {
  return `PICKUP_HOURS-${uid}-${date}-${period}`;
}
