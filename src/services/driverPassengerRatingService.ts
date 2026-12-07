/**
 * Driver → passenger ratings after COMPLETED trips.
 * Complements passenger submitTripRating; one rating per role per trip.
 */
import { db } from '../config/firebase';
import {
  assertTripId,
  assertValidRatingValue,
  createRatingRecordOnce,
  feedbackCategoriesFor,
  normalizeFeedback,
  normalizeOtherFeedback,
  normalizeRatingComment,
} from './ratingFeedbackCatalogue';

export const DRIVER_RATING_WINDOW_HOURS = 72;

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
  body: {
    tripId: string;
    rating: unknown;
    feedback?: unknown;
    improvements?: unknown;
    comment?: unknown;
    otherFeedback?: unknown;
  }
) {
  const rating = assertValidRatingValue(body.rating);
  const tripId = assertTripId(body.tripId);
  const normalized = normalizeFeedback('DRIVER_TO_PASSENGER', body.feedback, body.improvements);
  const comment = normalizeRatingComment(body.comment);
  const otherFeedback = normalizeOtherFeedback(body.otherFeedback);
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.driverUid !== driverUid) {
    throw Object.assign(new Error('Trip assignment mismatch.'), { status: 403 });
  }
  if (trip.passengerUid && trip.passengerUid === driverUid) {
    throw Object.assign(new Error('You cannot rate yourself.'), { status: 403 });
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
  const ratingId = `${tripId}_driver_${driverUid}`;
  const existing = await db.collection('tripRatings').doc(ratingId).get();
  if (existing.exists) {
    throw Object.assign(new Error('This passenger has already been rated for this trip.'), { status: 409 });
  }
  const record = {
    ratingId,
    tripId,
    driverUid,
    passengerUid: trip.passengerUid || null,
    rating,
    feedback: normalized.compliments,
    compliments: normalized.compliments,
    complimentIds: normalized.complimentIds,
    improvements: normalized.improvements,
    improvementIds: normalized.improvementIds,
    comment,
    ...(otherFeedback ? { otherFeedback } : {}),
    raterRole: 'DRIVER',
    createdAt: Date.now()
  };
  await createRatingRecordOnce(ratingId, record, 'This passenger has already been rated for this trip.');
  await tripSnap.ref.update({
    driverRating: record.rating,
    driverRatedAt: record.createdAt,
    updatedAt: record.createdAt
  });
  if (trip.passengerUid) {
    try {
      const { notifyRatingReceived } = await import('./notificationService');
      await notifyRatingReceived(tripId, String(trip.passengerUid), 'PASSENGER');
    } catch (err) {
      console.warn('[submitDriverPassengerRating] rating notification failed:', (err as Error)?.message);
    }
  }
  return record;
}

export function driverPassengerFeedbackCategories(): string[] {
  return feedbackCategoriesFor('DRIVER_TO_PASSENGER', 'POSITIVE').map((c) => c.label);
}
