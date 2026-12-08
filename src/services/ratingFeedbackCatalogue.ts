/**
 * Canonical rating feedback catalogue shared by passenger → driver and driver → passenger ratings.
 *
 * Backward compatibility: earlier clients sent free-text labels ("Safe driving", "Polite passenger")
 * or ad-hoc IDs ("CLEAN_CAR"). Those remain accepted through `aliases` and resolve to a canonical ID.
 * Stored `compliments` / `feedback` arrays keep human labels so existing readers (admin table,
 * driver compliments panel) render unchanged; canonical IDs are stored alongside.
 *
 * Feedback categories are not safety reports. Safety concerns use the Safety Centre only.
 */
import { db } from '../config/firebase';

export type RatingDirection = 'PASSENGER_TO_DRIVER' | 'DRIVER_TO_PASSENGER';
export type FeedbackTone = 'POSITIVE' | 'IMPROVEMENT';

export interface FeedbackCategory {
  id: string;
  label: string;
  direction: RatingDirection;
  tone: FeedbackTone;
  aliases?: string[];
}

export const RATING_COMMENT_MAX_LENGTH = 500;
export const RATING_MAX_CATEGORIES = 8;

export const RATING_FEEDBACK_CATALOGUE: readonly FeedbackCategory[] = [
  // Passenger → driver: positive
  { id: 'SAFE_DRIVING', label: 'Safe driving', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  { id: 'FRIENDLY_DRIVER', label: 'Friendly driver', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  {
    id: 'CLEAN_VEHICLE',
    label: 'Clean vehicle',
    direction: 'PASSENGER_TO_DRIVER',
    tone: 'POSITIVE',
    aliases: ['CLEAN_CAR'],
  },
  { id: 'PROFESSIONAL_SERVICE', label: 'Professional service', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  { id: 'GOOD_COMMUNICATION', label: 'Good communication', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  { id: 'ON_TIME_ARRIVAL', label: 'On-time arrival', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  { id: 'SMOOTH_RIDE', label: 'Smooth ride', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  { id: 'GREAT_NAVIGATION', label: 'Great navigation', direction: 'PASSENGER_TO_DRIVER', tone: 'POSITIVE' },
  // Passenger → driver: improvement areas
  { id: 'PICKUP_EXPERIENCE', label: 'Pickup experience', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'ROUTE_CHOICE', label: 'Route choice', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'DRIVING_STYLE', label: 'Driving style', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'VEHICLE_COMFORT', label: 'Vehicle comfort', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'VEHICLE_CLEANLINESS', label: 'Vehicle cleanliness', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'DRIVER_COMMUNICATION', label: 'Communication', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'LATE_ARRIVAL', label: 'Late arrival', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },
  { id: 'UNPROFESSIONAL_CONDUCT', label: 'Unprofessional conduct', direction: 'PASSENGER_TO_DRIVER', tone: 'IMPROVEMENT' },

  // Driver → passenger: positive
  { id: 'POLITE_PASSENGER', label: 'Polite passenger', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  { id: 'READY_ON_TIME', label: 'Ready on time', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  { id: 'CLEAR_DIRECTIONS', label: 'Clear directions', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  { id: 'RESPECTFUL', label: 'Respectful', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  { id: 'CLEAN_RIDE', label: 'Clean ride', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  { id: 'CORRECT_PICKUP_POINT', label: 'Correct pickup point', direction: 'DRIVER_TO_PASSENGER', tone: 'POSITIVE' },
  // Driver → passenger: improvement areas
  { id: 'PICKUP_POINT_UNCLEAR', label: 'Pickup point unclear', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
  { id: 'KEPT_DRIVER_WAITING', label: 'Kept me waiting', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
  { id: 'PASSENGER_COMMUNICATION', label: 'Communication', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
  { id: 'WRONG_PICKUP_LOCATION', label: 'Wrong pickup location', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
  { id: 'DISRESPECTFUL_BEHAVIOUR', label: 'Disrespectful behaviour', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
  { id: 'LEFT_VEHICLE_UNTIDY', label: 'Left the vehicle untidy', direction: 'DRIVER_TO_PASSENGER', tone: 'IMPROVEMENT' },
] as const;

function key(value: string): string {
  return value.trim().toUpperCase().replace(/[\s-]+/g, '_');
}

const LOOKUP: Record<RatingDirection, Map<string, FeedbackCategory>> = {
  PASSENGER_TO_DRIVER: new Map(),
  DRIVER_TO_PASSENGER: new Map(),
};

for (const entry of RATING_FEEDBACK_CATALOGUE) {
  const map = LOOKUP[entry.direction];
  map.set(key(entry.id), entry);
  map.set(key(entry.label), entry);
  for (const alias of entry.aliases || []) map.set(key(alias), entry);
}

export function feedbackCategoriesFor(direction: RatingDirection, tone?: FeedbackTone): FeedbackCategory[] {
  return RATING_FEEDBACK_CATALOGUE.filter((c) => c.direction === direction && (!tone || c.tone === tone));
}

export function resolveFeedbackCategory(direction: RatingDirection, raw: unknown): FeedbackCategory | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return LOOKUP[direction].get(key(raw)) || null;
}

export interface NormalizedFeedback {
  complimentIds: string[];
  compliments: string[];
  improvementIds: string[];
  improvements: string[];
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Resolves submitted category values (IDs, aliases or legacy labels) against the catalogue.
 * Unsupported values are rejected; duplicates collapse; tone is taken from the catalogue.
 */
export function normalizeFeedback(direction: RatingDirection, ...lists: unknown[]): NormalizedFeedback {
  const seen = new Set<string>();
  const positives: FeedbackCategory[] = [];
  const improvements: FeedbackCategory[] = [];
  for (const list of lists) {
    if (list == null) continue;
    if (!Array.isArray(list)) throw badRequest('Feedback categories must be a list.');
    for (const raw of list) {
      if (typeof raw === 'string' && !raw.trim()) continue;
      const entry = resolveFeedbackCategory(direction, raw);
      if (!entry) throw badRequest(`Unsupported feedback category: ${String(raw).slice(0, 40)}`);
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      (entry.tone === 'POSITIVE' ? positives : improvements).push(entry);
    }
  }
  if (seen.size > RATING_MAX_CATEGORIES) {
    throw badRequest(`Select at most ${RATING_MAX_CATEGORIES} feedback categories.`);
  }
  return {
    complimentIds: positives.map((c) => c.id),
    compliments: positives.map((c) => c.label),
    improvementIds: improvements.map((c) => c.id),
    improvements: improvements.map((c) => c.label),
  };
}

export function assertValidRatingValue(rating: unknown): number {
  const n = typeof rating === 'string' && rating.trim() !== '' ? Number(rating) : rating;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 5) {
    throw badRequest('Rating must be a whole number from 1 to 5.');
  }
  return n;
}

export function normalizeRatingComment(comment: unknown): string | null {
  if (comment == null) return null;
  if (typeof comment !== 'string') throw badRequest('Comment must be text.');
  const trimmed = comment.trim();
  if (!trimmed) return null;
  if (trimmed.length > RATING_COMMENT_MAX_LENGTH) {
    throw badRequest(`Comment must be ${RATING_COMMENT_MAX_LENGTH} characters or fewer.`);
  }
  return trimmed;
}

export const RATING_OTHER_FEEDBACK_MAX_LENGTH = 200;

/** Optional free text behind the "Other" option. Private to the rating record; never a compliment. */
export function normalizeOtherFeedback(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw badRequest('Other feedback must be text.');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > RATING_OTHER_FEEDBACK_MAX_LENGTH) {
    throw badRequest(`Other feedback must be ${RATING_OTHER_FEEDBACK_MAX_LENGTH} characters or fewer.`);
  }
  return trimmed;
}

/**
 * Writes the rating with Firestore `create`, so concurrent duplicate submissions cannot overwrite
 * the first record; the loser receives 409.
 */
export async function createRatingRecordOnce(
  ratingId: string,
  record: Record<string, unknown>,
  duplicateMessage: string
): Promise<void> {
  try {
    await db.collection('tripRatings').doc(ratingId).create(record);
  } catch (err: any) {
    const code = err?.code;
    if (code === 6 || code === 'already-exists' || /already exists/i.test(String(err?.message || ''))) {
      throw Object.assign(new Error(duplicateMessage), { status: 409 });
    }
    throw err;
  }
}

export function assertTripId(tripId: unknown): string {
  if (typeof tripId !== 'string' || !tripId.trim() || tripId.includes('/')) {
    throw badRequest('A valid tripId is required.');
  }
  return tripId.trim();
}
