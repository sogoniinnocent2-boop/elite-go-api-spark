/**
 * Soft-idempotent trip transitions (M8.2).
 * Safe retries return current authoritative state when the same actor already completed
 * the requested transition. Never bypasses ownership, PIN, or invalid stages.
 */

export type SoftIdempotentResult = {
  success: true;
  replayed: true;
  status: string;
  tripId: string;
  passengerUid: string | null;
  assignmentStatus?: string | null;
  liveDispatch?: boolean;
  note: string;
};

const LIVE_ACCEPTED = new Set(['ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED']);
const POST_ARRIVE = new Set(['ARRIVED', 'IN_PROGRESS', 'COMPLETED']);
const POST_START = new Set(['IN_PROGRESS', 'COMPLETED']);

/** Same driver already holds the trip past accept. */
export function softAcceptIfAlreadyAssigned(
  tripId: string,
  driverUid: string,
  data: FirebaseFirestore.DocumentData
): SoftIdempotentResult | null {
  if (data.driverUid !== driverUid) return null;
  const status = String(data.status || '');
  const assignment = String(data.assignmentStatus || '');
  if (LIVE_ACCEPTED.has(status) || assignment === 'RESERVED' || assignment === 'LIVE') {
    return {
      success: true,
      replayed: true,
      status,
      tripId,
      passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
      assignmentStatus: data.assignmentStatus ?? null,
      liveDispatch: assignment === 'LIVE' || status === 'ACCEPTED' || status === 'ARRIVED' || status === 'IN_PROGRESS',
      note: 'Accept already applied for this driver — returning current trip state.',
    };
  }
  return null;
}

export function softArriveIfAlreadyArrived(
  tripId: string,
  driverUid: string,
  data: FirebaseFirestore.DocumentData
): SoftIdempotentResult | null {
  if (data.driverUid !== driverUid) return null;
  const status = String(data.status || '');
  if (!POST_ARRIVE.has(status)) return null;
  return {
    success: true,
    replayed: true,
    status,
    tripId,
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
    note: 'Arrive already applied — returning current trip state.',
  };
}

/** PIN start already completed — do not re-check PIN or re-notify. */
export function softStartIfAlreadyInProgress(
  tripId: string,
  driverUid: string,
  data: FirebaseFirestore.DocumentData
): SoftIdempotentResult | null {
  if (data.driverUid !== driverUid) return null;
  const status = String(data.status || '');
  if (!POST_START.has(status)) return null;
  return {
    success: true,
    replayed: true,
    status,
    tripId,
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
    note: 'Trip already started — returning current trip state without re-validating PIN.',
  };
}

export function softCompleteIfAlreadyCompleted(
  tripId: string,
  driverUid: string,
  data: FirebaseFirestore.DocumentData
): SoftIdempotentResult | null {
  if (data.driverUid !== driverUid) return null;
  if (String(data.status || '') !== 'COMPLETED') return null;
  return {
    success: true,
    replayed: true,
    status: 'COMPLETED',
    tripId,
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
    note: 'Trip already completed — no duplicate financial posting.',
  };
}

export function softCancelIfAlreadyCancelled(
  tripId: string,
  actorUid: string,
  role: 'PASSENGER' | 'DRIVER',
  data: FirebaseFirestore.DocumentData
): SoftIdempotentResult | null {
  if (String(data.status || '') !== 'CANCELLED') return null;
  const ownerOk =
    role === 'PASSENGER'
      ? data.passengerUid === actorUid
      : data.driverUid === actorUid || data.cancelledBy === 'DRIVER';
  if (!ownerOk && data.cancelledByActorUid !== actorUid && data.cancelAudit?.actorUid !== actorUid) {
    // Still cancelled — if actor was the canceller per audit, allow soft replay.
    const auditActor = data.cancelAudit && typeof data.cancelAudit === 'object'
      ? (data.cancelAudit as { actorUid?: string }).actorUid
      : null;
    if (auditActor !== actorUid) return null;
  }
  if (role === 'PASSENGER' && data.passengerUid !== actorUid) return null;
  if (role === 'DRIVER' && data.driverUid !== actorUid && data.previousDriverUid !== actorUid) {
    const auditActor = data.cancelAudit && typeof data.cancelAudit === 'object'
      ? (data.cancelAudit as { actorUid?: string }).actorUid
      : null;
    if (auditActor !== actorUid) return null;
  }
  return {
    success: true,
    replayed: true,
    status: 'CANCELLED',
    tripId,
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
    note: 'Trip already cancelled — returning current state.',
  };
}

/** Navigation target derived from authoritative status — pickup before start, drop-off after. */
export function navigationTargetForStatus(status: string): 'PICKUP' | 'DROPOFF' | 'NONE' {
  const s = String(status || '').toUpperCase();
  if (s === 'ACCEPTED' || s === 'ARRIVED' || s === 'REQUESTED' || s === 'SCHEDULED') return 'PICKUP';
  if (s === 'IN_PROGRESS') return 'DROPOFF';
  return 'NONE';
}
