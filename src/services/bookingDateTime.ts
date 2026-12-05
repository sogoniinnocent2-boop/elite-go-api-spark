/**
 * Shared booking date/time foundation (UTC storage, Africa/Johannesburg display).
 * Product lifecycles stay separate — this only validates and presents appointment times.
 */

export const SA_TIME_ZONE = 'Africa/Johannesburg';

export type BookingTiming = 'NOW' | 'SCHEDULED';

export type BookingDateTimeDisplay = {
  timing: BookingTiming;
  timingLabel: string;
  zoneId: string;
  requestedAtMs: number | null;
  scheduledForMs: number | null;
  dateLabel: string | null;
  timeLabel: string | null;
  dateTimeLabel: string | null;
  summaryLine: string;
};

const DATE_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: SA_TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: SA_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function resolveBookingTiming(input: {
  bookingType?: unknown;
  scheduledForMs?: number | null;
}): BookingTiming {
  const bookingType = String(input.bookingType || '').toUpperCase();
  if (bookingType === 'SCHEDULED') return 'SCHEDULED';
  if (typeof input.scheduledForMs === 'number' && input.scheduledForMs > 0) return 'SCHEDULED';
  return 'NOW';
}

export function formatBookingDateTime(input: {
  bookingType?: unknown;
  scheduledForMs?: number | null;
  requestedAtMs?: number | null;
  zoneId?: string;
}): BookingDateTimeDisplay {
  const zoneId = input.zoneId || SA_TIME_ZONE;
  const timing = resolveBookingTiming({
    bookingType: input.bookingType,
    scheduledForMs: input.scheduledForMs,
  });
  const requestedAtMs =
    typeof input.requestedAtMs === 'number' && input.requestedAtMs > 0 ? input.requestedAtMs : null;
  const scheduledForMs =
    typeof input.scheduledForMs === 'number' && input.scheduledForMs > 0 ? input.scheduledForMs : null;
  const anchor =
    timing === 'SCHEDULED'
      ? scheduledForMs
      : requestedAtMs || scheduledForMs;

  if (!anchor) {
    const dateTimeLabel = timing === 'NOW' ? 'Immediate · ASAP' : 'Scheduled · time pending';
    return {
      timing,
      timingLabel: timing,
      zoneId,
      requestedAtMs,
      scheduledForMs,
      dateLabel: null,
      timeLabel: null,
      dateTimeLabel,
      summaryLine: timing === 'NOW' ? `NOW · ${dateTimeLabel}` : `SCHEDULED · ${dateTimeLabel} (${zoneId})`,
    };
  }

  const dateLabel = DATE_FMT.format(new Date(anchor));
  const timeLabel = TIME_FMT.format(new Date(anchor));
  const dateTimeLabel = `${dateLabel} · ${timeLabel}`;
  return {
    timing,
    timingLabel: timing,
    zoneId,
    requestedAtMs,
    scheduledForMs,
    dateLabel,
    timeLabel,
    dateTimeLabel,
    summaryLine:
      timing === 'NOW'
        ? `NOW · ${dateTimeLabel}`
        : `SCHEDULED · ${dateTimeLabel} (${zoneId})`,
  };
}

/** Minimum advance notice by product (ms). */
export function minimumAdvanceNoticeMs(product: string): number {
  switch (String(product || '').toUpperCase()) {
    case 'SCHEDULED':
      return 30 * 60 * 1000;
    case 'CITY_TO_CITY':
      return 2 * 60 * 60 * 1000;
    case 'ELITE_SEND':
    case 'ELITE_COURIER':
      return 20 * 60 * 1000;
    case 'SHARE':
      return 15 * 60 * 1000;
    default:
      return 0;
  }
}

export function validateScheduledAppointment(input: {
  product: string;
  scheduledForMs: number;
  nowMs?: number;
  skewMs?: number;
}): { ok: boolean; code?: string; message?: string } {
  const now = typeof input.nowMs === 'number' ? input.nowMs : Date.now();
  const skew = typeof input.skewMs === 'number' ? input.skewMs : 60_000;
  const scheduled = Number(input.scheduledForMs);
  if (!Number.isFinite(scheduled) || scheduled <= 0) {
    return { ok: false, code: 'SCHEDULE_INVALID', message: 'A valid future date and time is required.' };
  }
  if (scheduled < now - skew) {
    return { ok: false, code: 'SCHEDULE_IN_PAST', message: 'Past dates and times cannot be booked.' };
  }
  const minLead = minimumAdvanceNoticeMs(input.product);
  if (minLead > 0 && scheduled < now + minLead - skew) {
    const mins = Math.ceil(minLead / 60000);
    return {
      ok: false,
      code: 'SCHEDULE_TOO_SOON',
      message: `This product requires at least ${mins} minutes advance notice.`,
    };
  }
  return { ok: true };
}

export function distinctTimestampFields(trip: Record<string, unknown>) {
  return {
    requestedAt: typeof trip.createdAt === 'number' ? trip.createdAt : null,
    scheduledFor: typeof trip.scheduledFor === 'number' ? trip.scheduledFor : null,
    confirmedAt: typeof trip.acceptedAt === 'number' ? trip.acceptedAt : null,
    dispatchedAt: typeof trip.dispatchedAt === 'number' ? trip.dispatchedAt : null,
    arrivedAt: typeof trip.arrivedAt === 'number' ? trip.arrivedAt : null,
    collectedAt: typeof trip.startedAt === 'number' ? trip.startedAt : null,
    completedAt: typeof trip.completedAt === 'number' ? trip.completedAt : null,
    cancelledAt: typeof trip.cancelledAt === 'number' ? trip.cancelledAt : null,
  };
}
