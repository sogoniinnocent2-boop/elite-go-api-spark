/**
 * M8.10 — Conservative stuck-trip detection (flag only; no auto complete/cancel/finance).
 */
import { db } from '../config/firebase';

export type StuckTripFlag = {
  tripId: string;
  status: string;
  driverUid: string | null;
  passengerUid: string | null;
  lastStatusUpdateAt: number | null;
  lastDriverLocationAt: number | null;
  durationInStateMs: number;
  reason: string;
  recoveryEligibility: 'REVIEW_ONLY';
};

/** Defaults documented for ops — override via env (ms). */
export function stuckTripThresholdsMs() {
  return {
    ACCEPTED: Number(process.env.STUCK_TRIP_ACCEPTED_MS) || 3 * 60 * 60 * 1000, // 3h
    ARRIVED: Number(process.env.STUCK_TRIP_ARRIVED_MS) || 90 * 60 * 1000, // 90m
    IN_PROGRESS: Number(process.env.STUCK_TRIP_IN_PROGRESS_MS) || 6 * 60 * 60 * 1000, // 6h
  };
}

export function evaluateStuckTrip(
  data: FirebaseFirestore.DocumentData,
  tripId: string,
  now = Date.now()
): StuckTripFlag | null {
  const status = String(data.status || '');
  const thresholds = stuckTripThresholdsMs();
  const threshold =
    status === 'ACCEPTED'
      ? thresholds.ACCEPTED
      : status === 'ARRIVED'
        ? thresholds.ARRIVED
        : status === 'IN_PROGRESS'
          ? thresholds.IN_PROGRESS
          : null;
  if (threshold == null) return null;

  const lastStatusUpdateAt =
    typeof data.updatedAt === 'number'
      ? data.updatedAt
      : typeof data.startedAt === 'number'
        ? data.startedAt
        : typeof data.arrivedAt === 'number'
          ? data.arrivedAt
          : typeof data.acceptedAt === 'number'
            ? data.acceptedAt
            : typeof data.createdAt === 'number'
              ? data.createdAt
              : null;
  if (lastStatusUpdateAt == null) return null;
  const duration = now - lastStatusUpdateAt;
  if (duration < threshold) return null;

  const locAt =
    typeof data.driverLocationUpdatedAt === 'number'
      ? data.driverLocationUpdatedAt
      : data.driverLocation && typeof data.driverLocation.updatedAt === 'number'
        ? data.driverLocation.updatedAt
        : null;

  return {
    tripId,
    status,
    driverUid: typeof data.driverUid === 'string' ? data.driverUid : null,
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : null,
    lastStatusUpdateAt,
    lastDriverLocationAt: locAt,
    durationInStateMs: duration,
    reason: `Trip remained in ${status} for ${Math.round(duration / 60000)} minutes (threshold ${Math.round(threshold / 60000)}m).`,
    recoveryEligibility: 'REVIEW_ONLY',
  };
}

/** Scan recent active trips — detection only; never mutates trip/finance state. */
export async function listStuckTripsForReview(limitN = 50): Promise<StuckTripFlag[]> {
  const statuses = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'] as const;
  const flags: StuckTripFlag[] = [];
  const now = Date.now();
  for (const status of statuses) {
    const snap = await db
      .collection('trips')
      .where('status', '==', status)
      .orderBy('updatedAt', 'asc')
      .limit(limitN)
      .get()
      .catch(async () =>
        db.collection('trips').where('status', '==', status).limit(limitN).get()
      );
    for (const doc of snap.docs) {
      const flag = evaluateStuckTrip(doc.data(), doc.id, now);
      if (flag) flags.push(flag);
    }
  }
  return flags.sort((a, b) => b.durationInStateMs - a.durationInStateMs).slice(0, limitN);
}
