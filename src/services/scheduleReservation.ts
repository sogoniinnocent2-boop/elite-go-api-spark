/**
 * Schedule reservation model — future commitments vs live dispatch.
 * Ride Now NOW bookings are unaffected; only bookingType=SCHEDULED (and SHARE/CITY products) use RESERVED.
 */

export const ASSIGNMENT_STATUSES = ['NONE', 'RESERVED', 'CONFIRMED', 'LIVE'] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

/** How early a reserved booking may enter live ACCEPTED / arrive. Default 45 minutes. */
export const SCHEDULE_LIVE_DISPATCH_LEAD_MS = Number(
  process.env.SCHEDULE_LIVE_DISPATCH_LEAD_MS || 45 * 60 * 1000
);

/** Earliest Arrive relative to scheduledFor (configurable pre-pickup window). */
export const SCHEDULE_EARLY_ARRIVE_MS = Number(
  process.env.SCHEDULE_EARLY_ARRIVE_MS || 30 * 60 * 1000
);

/** Default buffer between reserved jobs (pickup prep + travel slack). */
export const SCHEDULE_BUFFER_MS = Number(process.env.SCHEDULE_BUFFER_MS || 20 * 60 * 1000);

/** Fallback trip duration when distance unknown: 30 minutes. */
export const SCHEDULE_DEFAULT_DURATION_MS = 30 * 60 * 1000;

/** Heuristic: 2.5 min per km + 10 min base, capped. */
export function estimateDurationMs(distanceKm: number | null | undefined): number {
  if (typeof distanceKm === 'number' && distanceKm > 0) {
    const ms = (10 + distanceKm * 2.5) * 60 * 1000;
    return Math.min(6 * 60 * 60 * 1000, Math.max(15 * 60 * 1000, Math.round(ms)));
  }
  return SCHEDULE_DEFAULT_DURATION_MS;
}

export function tripWindow(data: {
  scheduledFor?: number | null;
  scheduleWindowStartMs?: number | null;
  scheduleWindowEndMs?: number | null;
  estimatedDurationMs?: number | null;
  distanceKm?: number | null;
  createdAt?: number | null;
}): { start: number; end: number } {
  const duration =
    typeof data.estimatedDurationMs === 'number' && data.estimatedDurationMs > 0
      ? data.estimatedDurationMs
      : estimateDurationMs(data.distanceKm);
  if (typeof data.scheduleWindowStartMs === 'number' && typeof data.scheduleWindowEndMs === 'number') {
    return {
      start: data.scheduleWindowStartMs - SCHEDULE_BUFFER_MS,
      end: data.scheduleWindowEndMs + duration + SCHEDULE_BUFFER_MS,
    };
  }
  const centre =
    typeof data.scheduledFor === 'number' && data.scheduledFor > 0
      ? data.scheduledFor
      : typeof data.createdAt === 'number'
        ? data.createdAt
        : Date.now();
  return {
    start: centre - SCHEDULE_BUFFER_MS,
    end: centre + duration + SCHEDULE_BUFFER_MS,
  };
}

export function windowsOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Future schedule commitment — accept should RESERVE, not go live ACCEPTED. */
export function isFutureScheduleReservation(
  data: FirebaseFirestore.DocumentData | Record<string, unknown>,
  now = Date.now()
): boolean {
  const bookingType = String(data.bookingType || '');
  const status = String(data.status || '');
  const scheduledFor = typeof data.scheduledFor === 'number' ? data.scheduledFor : null;
  if (bookingType !== 'SCHEDULED' && status !== 'SCHEDULED') return false;
  if (scheduledFor == null) return status === 'SCHEDULED';
  // Inside live dispatch lead → treat as live accept path.
  return scheduledFor > now + SCHEDULE_LIVE_DISPATCH_LEAD_MS;
}

export function canMarkArrivedForSchedule(
  data: FirebaseFirestore.DocumentData | Record<string, unknown>,
  now = Date.now()
): { ok: boolean; code?: string; message?: string; earliestArriveAt?: number } {
  const bookingType = String(data.bookingType || '');
  const scheduledFor = typeof data.scheduledFor === 'number' ? data.scheduledFor : null;
  if (bookingType !== 'SCHEDULED' || scheduledFor == null) {
    return { ok: true };
  }
  const earliest = scheduledFor - SCHEDULE_EARLY_ARRIVE_MS;
  if (now < earliest) {
    return {
      ok: false,
      code: 'TOO_EARLY_TO_ARRIVE',
      message: `You can mark arrived from ${new Date(earliest).toISOString()} (within the pre-pickup window).`,
      earliestArriveAt: earliest,
    };
  }
  return { ok: true, earliestArriveAt: earliest };
}

export type ConflictReason = 'LIVE_TRIP' | 'SCHEDULE_OVERLAP' | null;

export function evaluateDriverScheduleConflict(input: {
  candidate: {
    tripId: string;
    scheduledFor?: number | null;
    scheduleWindowStartMs?: number | null;
    scheduleWindowEndMs?: number | null;
    estimatedDurationMs?: number | null;
    distanceKm?: number | null;
    createdAt?: number | null;
  };
  existing: Array<{
    tripId: string;
    status: string;
    assignmentStatus?: string | null;
    bookingType?: string | null;
    scheduledFor?: number | null;
    scheduleWindowStartMs?: number | null;
    scheduleWindowEndMs?: number | null;
    estimatedDurationMs?: number | null;
    distanceKm?: number | null;
    createdAt?: number | null;
  }>;
  excludeTripId?: string;
}): { conflict: boolean; reason: ConflictReason; conflictingTripId?: string } {
  const candWin = tripWindow(input.candidate);
  for (const ex of input.existing) {
    if (input.excludeTripId && ex.tripId === input.excludeTripId) continue;
    const st = String(ex.status || '');
    if (st === 'ACCEPTED' || st === 'ARRIVED' || st === 'IN_PROGRESS') {
      return { conflict: true, reason: 'LIVE_TRIP', conflictingTripId: ex.tripId };
    }
    const assign = String(ex.assignmentStatus || '');
    const isReserved =
      assign === 'RESERVED' ||
      assign === 'CONFIRMED' ||
      (st === 'SCHEDULED' && !!ex.scheduledFor);
    // Only schedule-overlapping reserved/confirmed future commitments
    if (!isReserved && st !== 'SCHEDULED') continue;
    if (st === 'CANCELLED' || st === 'COMPLETED' || st === 'EXPIRED') continue;
    const exWin = tripWindow(ex);
    if (windowsOverlap(candWin, exWin)) {
      return { conflict: true, reason: 'SCHEDULE_OVERLAP', conflictingTripId: ex.tripId };
    }
  }
  return { conflict: false, reason: null };
}

/** Transparent cancel policy — disclosure only; no automatic fees. */
export const SCHEDULE_CANCEL_POLICY = {
  code: 'SCHEDULE_CANCEL_V1_NO_AUTO_FEE',
  passengerDisclosure:
    'You may cancel before the trip starts. Elite Go does not charge an automatic cancellation fee in this pilot. Cash paid to a driver is never held by Elite Go.',
  driverDisclosure:
    'Cancelling an accepted reservation releases the booking for rematch. Repeated late cancellations may affect eligibility later. No automatic fee is applied in this pilot.',
  rematchOnDriverCancel: true,
  autoFeeZar: 0,
};

export function cancelPolicySnapshot(role: 'PASSENGER' | 'DRIVER') {
  return {
    code: SCHEDULE_CANCEL_POLICY.code,
    disclosure:
      role === 'PASSENGER'
        ? SCHEDULE_CANCEL_POLICY.passengerDisclosure
        : SCHEDULE_CANCEL_POLICY.driverDisclosure,
    autoFeeZar: SCHEDULE_CANCEL_POLICY.autoFeeZar,
    rematchOnDriverCancel: SCHEDULE_CANCEL_POLICY.rematchOnDriverCancel,
  };
}
