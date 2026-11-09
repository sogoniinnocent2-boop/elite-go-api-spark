/**
 * Elite Go — complimentary waiting policy (server-authoritative).
 *
 * After driver marks ARRIVED, the passenger gets 3 minutes free.
 * Beyond that until trip starts (IN_PROGRESS), cancel, or leave: waiting is
 * billed at WAITING_RATE_ZAR_PER_MIN. Waiting pauses on IN_PROGRESS /
 * CANCELLED / COMPLETED. All money in integer cents.
 */

export const WAITING_COMPLIMENTARY_MS = 180_000;
/** Business rate: R2.50 per billable waiting minute. */
export const WAITING_RATE_ZAR_PER_MIN = 2.5;
/** 2.50 ZAR/min → 250 cents/min (authoritative integer store). */
export const WAITING_RATE_CENTS_PER_MIN = Math.round(WAITING_RATE_ZAR_PER_MIN * 100);

export type WaitingPhase =
  | 'NONE'
  | 'COMPLIMENTARY'
  | 'BILLABLE'
  | 'PAUSED'
  | 'FINALIZED';

export interface WaitingComputationInput {
  arrivedAt: number | null | undefined;
  /** Wall clock for live estimates; ignored when endedAt is set for billable window end. */
  now: number;
  /**
   * When waiting paused/ended (pinVerifiedAt/startedAt, cancelledAt, completedAt).
   * If omitted while still ARRIVED, uses [now].
   */
  endedAt?: number | null;
  /** True once charges were persisted and must not be recomputed for fare. */
  waitingFinalized?: boolean;
  /**
   * Idempotent reuse: if already stored and finalized, prefer these over recompute
   * when [preferStored] is true.
   */
  storedWaitingBillableMs?: number | null;
  storedWaitingChargesCents?: number | null;
  storedWaitingEndedAt?: number | null;
  storedWaitingStartedAt?: number | null;
  preferStored?: boolean;
}

export interface WaitingComputation {
  waitingComplimentaryMs: number;
  waitingBillableMs: number;
  waitingChargesCents: number;
  waitingRateCentsPerMin: number;
  waitingStartedAt: number | null;
  waitingEndedAt: number | null;
  /** When billable clock would/did begin (arrivedAt + complimentary). */
  billableStartsAt: number | null;
  remainingComplimentaryMs: number;
  phase: WaitingPhase;
}

/**
 * Half-up cents for fractional minutes: (billableMs / 60_000) * rateCents.
 */
export function waitingChargesFromBillableMs(
  billableMs: number,
  rateCentsPerMin: number = WAITING_RATE_CENTS_PER_MIN
): number {
  if (!Number.isFinite(billableMs) || billableMs <= 0) return 0;
  if (!Number.isInteger(rateCentsPerMin) || rateCentsPerMin < 0) {
    throw new Error(`[Waiting] rateCentsPerMin must be a non-negative integer, got ${rateCentsPerMin}`);
  }
  const ms = Math.floor(billableMs);
  // (ms * rate) / 60000 with half-up
  return Math.floor((ms * rateCentsPerMin + 30_000) / 60_000);
}

export function complimentaryEndsAt(arrivedAt: number): number {
  return arrivedAt + WAITING_COMPLIMENTARY_MS;
}

/**
 * Pure waiting calculation from arrival / end timestamps.
 */
export function computeWaiting(input: WaitingComputationInput): WaitingComputation {
  const complimentaryMs = WAITING_COMPLIMENTARY_MS;
  const rate = WAITING_RATE_CENTS_PER_MIN;
  const arrivedAt =
    typeof input.arrivedAt === 'number' && Number.isFinite(input.arrivedAt) && input.arrivedAt > 0
      ? Math.floor(input.arrivedAt)
      : null;

  if (arrivedAt == null) {
    return {
      waitingComplimentaryMs: complimentaryMs,
      waitingBillableMs: 0,
      waitingChargesCents: 0,
      waitingRateCentsPerMin: rate,
      waitingStartedAt: null,
      waitingEndedAt: null,
      billableStartsAt: null,
      remainingComplimentaryMs: complimentaryMs,
      phase: 'NONE',
    };
  }

  if (
    input.preferStored &&
    input.waitingFinalized &&
    typeof input.storedWaitingChargesCents === 'number' &&
    typeof input.storedWaitingBillableMs === 'number'
  ) {
    return {
      waitingComplimentaryMs: complimentaryMs,
      waitingBillableMs: Math.max(0, Math.floor(input.storedWaitingBillableMs)),
      waitingChargesCents: Math.max(0, Math.floor(input.storedWaitingChargesCents)),
      waitingRateCentsPerMin: rate,
      waitingStartedAt:
        typeof input.storedWaitingStartedAt === 'number'
          ? input.storedWaitingStartedAt
          : arrivedAt,
      waitingEndedAt:
        typeof input.storedWaitingEndedAt === 'number' ? input.storedWaitingEndedAt : null,
      billableStartsAt: complimentaryEndsAt(arrivedAt),
      remainingComplimentaryMs: 0,
      phase: 'FINALIZED',
    };
  }

  const billableStartsAt = complimentaryEndsAt(arrivedAt);
  const endCandidate =
    typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) && input.endedAt > 0
      ? Math.floor(input.endedAt)
      : Math.floor(input.now);
  // Waiting cannot end before arrival.
  const waitingEndedAt = Math.max(arrivedAt, endCandidate);
  const waitingStartedAt = arrivedAt;

  const remainingComplimentaryMs = Math.max(0, billableStartsAt - Math.min(waitingEndedAt, billableStartsAt));
  // Live remaining while still in complimentary window and not ended early:
  const liveNow = Math.floor(input.now);
  const stillOpen = typeof input.endedAt !== 'number' || input.endedAt == null;
  const liveRemainingComplimentary = stillOpen
    ? Math.max(0, billableStartsAt - liveNow)
    : 0;

  const billableMs = Math.max(0, waitingEndedAt - billableStartsAt);
  const charges = waitingChargesFromBillableMs(billableMs, rate);

  let phase: WaitingPhase;
  if (input.waitingFinalized) {
    phase = 'FINALIZED';
  } else if (!stillOpen) {
    phase = 'PAUSED';
  } else if (liveNow < billableStartsAt) {
    phase = 'COMPLIMENTARY';
  } else {
    phase = 'BILLABLE';
  }

  return {
    waitingComplimentaryMs: complimentaryMs,
    waitingBillableMs: billableMs,
    waitingChargesCents: charges,
    waitingRateCentsPerMin: rate,
    waitingStartedAt,
    waitingEndedAt: stillOpen ? null : waitingEndedAt,
    billableStartsAt,
    remainingComplimentaryMs: stillOpen ? liveRemainingComplimentary : remainingComplimentaryMs,
    phase,
  };
}

/** Firestore fields written when driver arrives (clock starts). */
export function waitingFieldsOnArrive(arrivedAt: number): Record<string, unknown> {
  return {
    waitingComplimentaryMs: WAITING_COMPLIMENTARY_MS,
    waitingRateCentsPerMin: WAITING_RATE_CENTS_PER_MIN,
    waitingBillableMs: 0,
    waitingChargesCents: 0,
    waitingStartedAt: arrivedAt,
    waitingEndedAt: null,
    waitingFinalized: false,
  };
}

/**
 * Fields to persist when waiting pauses (PIN start / cancel / complete).
 * Idempotent: if already finalized, returns null (caller should skip merge).
 */
export function waitingFieldsOnPause(
  data: FirebaseFirestore.DocumentData,
  endedAt: number
): Record<string, unknown> | null {
  if (data.waitingFinalized === true) {
    return null;
  }
  const computed = computeWaiting({
    arrivedAt: data.arrivedAt,
    now: endedAt,
    endedAt,
    waitingFinalized: false,
  });
  return {
    waitingComplimentaryMs: computed.waitingComplimentaryMs,
    waitingRateCentsPerMin: computed.waitingRateCentsPerMin,
    waitingBillableMs: computed.waitingBillableMs,
    waitingChargesCents: computed.waitingChargesCents,
    waitingStartedAt: computed.waitingStartedAt,
    waitingEndedAt: endedAt,
    waitingFinalized: true,
  };
}

/**
 * Resolve waiting charges for completion — never double-apply.
 */
export function resolveWaitingForCompletion(
  data: FirebaseFirestore.DocumentData,
  now: number
): WaitingComputation {
  return computeWaiting({
    arrivedAt: data.arrivedAt,
    now,
    endedAt:
      typeof data.waitingEndedAt === 'number'
        ? data.waitingEndedAt
        : typeof data.startedAt === 'number'
          ? data.startedAt
          : typeof data.pinVerifiedAt === 'number'
            ? data.pinVerifiedAt
            : now,
    waitingFinalized: data.waitingFinalized === true,
    storedWaitingBillableMs: data.waitingBillableMs,
    storedWaitingChargesCents: data.waitingChargesCents,
    storedWaitingEndedAt: data.waitingEndedAt,
    storedWaitingStartedAt: data.waitingStartedAt,
    preferStored: true,
  });
}

/** Public snapshot for API / client display (live recalc when not finalized). */
export function waitingSnapshotFromTrip(
  data: FirebaseFirestore.DocumentData,
  now = Date.now()
): WaitingComputation & { note: string } {
  const status = String(data.status || '');
  const finalized = data.waitingFinalized === true;
  let endedAt: number | null | undefined = undefined;
  if (finalized && typeof data.waitingEndedAt === 'number') {
    endedAt = data.waitingEndedAt;
  } else if (status === 'IN_PROGRESS' || status === 'COMPLETED') {
    endedAt =
      typeof data.waitingEndedAt === 'number'
        ? data.waitingEndedAt
        : typeof data.startedAt === 'number'
          ? data.startedAt
          : typeof data.pinVerifiedAt === 'number'
            ? data.pinVerifiedAt
            : now;
  } else if (status === 'CANCELLED') {
    endedAt =
      typeof data.waitingEndedAt === 'number'
        ? data.waitingEndedAt
        : typeof data.cancelledAt === 'number'
          ? data.cancelledAt
          : now;
  } else {
    endedAt = null; // still ARRIVED / open
  }

  const computed = computeWaiting({
    arrivedAt: data.arrivedAt,
    now,
    endedAt,
    waitingFinalized: finalized,
    storedWaitingBillableMs: data.waitingBillableMs,
    storedWaitingChargesCents: data.waitingChargesCents,
    storedWaitingEndedAt: data.waitingEndedAt,
    storedWaitingStartedAt: data.waitingStartedAt,
    preferStored: finalized,
  });

  return {
    ...computed,
    note:
      computed.phase === 'COMPLIMENTARY'
        ? 'Complimentary wait — charges begin after 3 minutes. Final amount is server-authoritative.'
        : computed.phase === 'BILLABLE'
          ? 'Waiting charges accruing. Final amount is server-authoritative.'
          : computed.phase === 'PAUSED' || computed.phase === 'FINALIZED'
            ? 'Waiting paused. Stored charges are server-authoritative.'
            : 'No waiting clock for this trip yet.',
  };
}
