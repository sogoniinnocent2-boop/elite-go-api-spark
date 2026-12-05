/**
 * Driver → passenger ratings after COMPLETED trips.
 * Complements passenger submitTripRating; one rating per role per trip.
 */
import { db } from '../config/firebase';

export const DRIVER_RATING_WINDOW_HOURS = 72;

const FEEDBACK_CATEGORIES = [
  'Polite passenger',
  'Ready on time',
  'Clear directions',
  'Respectful',
  'Clean ride'
] as const;

export function driverRatingWindowOpen(completedAtMs: number | null | undefined, nowMs = Date.now()): boolean {
  if (completedAtMs == null || completedAtMs <= 0) return true;
  return nowMs - completedAtMs <= DRIVER_RATING_WINDOW_HOURS * 60 * 60 * 1000;
}

/** Hide counterpart scores until both submitted or the rating window closes. */
export function mutualRatingsVisible(trip: Record<string, any>, nowMs = Date.now()): boolean {
  const hasPassenger = typeof trip.passengerRating === 'number';
  const hasDriver = typeof trip.driverRating === 'number';
  if (hasPassenger && hasDriver) return true;
  return !driverRatingWindowOpen(Number(trip.completedAt) || null, nowMs);
}

export async function submitDriverPassengerRating(
  driverUid: string,
  body: { tripId: string; rating: number; feedback?: string[]; comment?: string }
) {
  if (!Number.isFinite(body.rating) || body.rating < 1 || body.rating > 5) {
    throw Object.assign(new Error('Rating must be between 1 and 5.'), { status: 400 });
  }
  const tripSnap = await db.collection('trips').doc(body.tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.driverUid !== driverUid) {
    throw Object.assign(new Error('Trip assignment mismatch.'), { status: 403 });
  }
  if (trip.status !== 'COMPLETED') {
    throw Object.assign(new Error('Only completed trips can be rated.'), { status: 400 });
  }
  if (!driverRatingWindowOpen(Number(trip.completedAt) || null)) {
    throw Object.assign(new Error('The rating window for this trip has closed.'), { status: 400 });
  }
  if (typeof trip.driverRating === 'number') {
    throw Object.assign(new Error('This passenger has already been rated for this trip.'), { status: 409 });
  }
  const ratingId = `${body.tripId}_driver_${driverUid}`;
  const existing = await db.collection('tripRatings').doc(ratingId).get();
  if (existing.exists) {
    throw Object.assign(new Error('This passenger has already been rated for this trip.'), { status: 409 });
  }
  const feedback = Array.isArray(body.feedback)
    ? body.feedback.filter((f) => typeof f === 'string' && f.trim()).slice(0, 8)
    : [];
  const record = {
    ratingId,
    tripId: body.tripId,
    driverUid,
    passengerUid: trip.passengerUid || null,
    rating: Math.round(body.rating),
    feedback,
    compliments: feedback,
    comment: body.comment ? String(body.comment).slice(0, 500) : null,
    raterRole: 'DRIVER',
    createdAt: Date.now()
  };
  await db.collection('tripRatings').doc(ratingId).set(record);
  await tripSnap.ref.update({
    driverRating: record.rating,
    driverRatedAt: record.createdAt,
    updatedAt: record.createdAt
  });
  if (trip.passengerUid) {
    try {
      const { notifyRatingReceived } = await import('./notificationService');
      await notifyRatingReceived(body.tripId, String(trip.passengerUid), 'PASSENGER');
    } catch (err) {
      console.warn('[submitDriverPassengerRating] rating notification failed:', (err as Error)?.message);
    }
  }
  return record;
}

export function driverPassengerFeedbackCategories(): string[] {
  return [...FEEDBACK_CATEGORIES];
}
