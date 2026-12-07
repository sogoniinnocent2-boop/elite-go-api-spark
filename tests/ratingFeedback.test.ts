/**
 * Rating feedback catalogue + passenger/driver rating validation.
 * Firestore emulator + mock-token-* auth. Does not hit production.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  assertValidRatingValue,
  feedbackCategoriesFor,
  normalizeFeedback,
  normalizeOtherFeedback,
  normalizeRatingComment,
  RATING_COMMENT_MAX_LENGTH,
  RATING_OTHER_FEEDBACK_MAX_LENGTH,
  RATING_FEEDBACK_CATALOGUE,
  resolveFeedbackCategory,
} from '../src/services/ratingFeedbackCatalogue';

const passenger = 'rating-fb-passenger';
const otherPassenger = 'rating-fb-other-passenger';
const driver = 'rating-fb-driver';
const otherDriver = 'rating-fb-other-driver';

describe('Rating feedback catalogue', () => {
  test('canonical IDs are unique per direction and labels resolve back to the same entry', () => {
    const ids = RATING_FEEDBACK_CATALOGUE.map((c) => `${c.direction}:${c.id}`);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of RATING_FEEDBACK_CATALOGUE) {
      expect(resolveFeedbackCategory(entry.direction, entry.id)?.id).toBe(entry.id);
      expect(resolveFeedbackCategory(entry.direction, entry.label)?.id).toBe(entry.id);
    }
  });

  test('legacy client labels and aliases remain accepted', () => {
    for (const legacy of [
      'Friendly driver',
      'Safe driving',
      'Clean vehicle',
      'Professional service',
      'Good communication',
      'On-time arrival',
    ]) {
      expect(resolveFeedbackCategory('PASSENGER_TO_DRIVER', legacy)?.tone).toBe('POSITIVE');
    }
    for (const legacy of ['Polite passenger', 'Ready on time', 'Clear directions', 'Respectful', 'Clean ride']) {
      expect(resolveFeedbackCategory('DRIVER_TO_PASSENGER', legacy)?.tone).toBe('POSITIVE');
    }
    expect(resolveFeedbackCategory('PASSENGER_TO_DRIVER', 'CLEAN_CAR')?.id).toBe('CLEAN_VEHICLE');
  });

  test('categories are scoped to their rating direction', () => {
    expect(resolveFeedbackCategory('DRIVER_TO_PASSENGER', 'SAFE_DRIVING')).toBeNull();
    expect(resolveFeedbackCategory('PASSENGER_TO_DRIVER', 'READY_ON_TIME')).toBeNull();
    expect(feedbackCategoriesFor('PASSENGER_TO_DRIVER', 'IMPROVEMENT').length).toBeGreaterThan(0);
    expect(feedbackCategoriesFor('DRIVER_TO_PASSENGER', 'IMPROVEMENT').length).toBeGreaterThan(0);
  });

  test('normalizeFeedback splits tone, dedupes, rejects unsupported values', () => {
    const out = normalizeFeedback(
      'PASSENGER_TO_DRIVER',
      ['SAFE_DRIVING', 'Safe driving', 'LATE_ARRIVAL'],
      ['ROUTE_CHOICE']
    );
    expect(out.complimentIds).toEqual(['SAFE_DRIVING']);
    expect(out.compliments).toEqual(['Safe driving']);
    expect(out.improvementIds).toEqual(['LATE_ARRIVAL', 'ROUTE_CHOICE']);
    expect(() => normalizeFeedback('PASSENGER_TO_DRIVER', ['MADE_UP_CATEGORY'])).toThrow(/Unsupported/);
    expect(() => normalizeFeedback('PASSENGER_TO_DRIVER', 'SAFE_DRIVING')).toThrow(/list/);
    const many = feedbackCategoriesFor('PASSENGER_TO_DRIVER').map((c) => c.id);
    expect(many.length).toBeGreaterThan(8);
    expect(() => normalizeFeedback('PASSENGER_TO_DRIVER', many)).toThrow(/at most/);
  });

  test('rating must be an integer 1–5', () => {
    expect(assertValidRatingValue(1)).toBe(1);
    expect(assertValidRatingValue(5)).toBe(5);
    for (const bad of [0, 6, 4.5, NaN, null, undefined, 'abc']) {
      expect(() => assertValidRatingValue(bad as unknown)).toThrow(/whole number/);
    }
  });

  test('comment is trimmed, optional, and length-limited (never auto-generated)', () => {
    expect(normalizeRatingComment(undefined)).toBeNull();
    expect(normalizeRatingComment('   ')).toBeNull();
    expect(normalizeRatingComment('  Great ride  ')).toBe('Great ride');
    expect(normalizeRatingComment('x'.repeat(RATING_COMMENT_MAX_LENGTH))).toHaveLength(RATING_COMMENT_MAX_LENGTH);
    expect(() => normalizeRatingComment('x'.repeat(RATING_COMMENT_MAX_LENGTH + 1))).toThrow(/characters/);
    expect(() => normalizeRatingComment({ text: 'x' })).toThrow(/text/);
  });

  test('other feedback is optional, trimmed and length-limited', () => {
    expect(normalizeOtherFeedback(undefined)).toBeNull();
    expect(normalizeOtherFeedback('  ')).toBeNull();
    expect(normalizeOtherFeedback('  Music too loud ')).toBe('Music too loud');
    expect(() => normalizeOtherFeedback('x'.repeat(RATING_OTHER_FEEDBACK_MAX_LENGTH + 1))).toThrow(/characters/);
    expect(() => normalizeOtherFeedback(42)).toThrow(/text/);
  });
});

describe('Rating submission API', () => {
  let emulator = true;

  beforeAll(async () => {
    try {
      await db.collection('users').doc(passenger).set({
        role: 'PASSENGER',
        fullName: 'Rating Passenger',
        accountStatus: 'ACTIVE',
      });
      await db.collection('users').doc(otherPassenger).set({
        role: 'PASSENGER',
        fullName: 'Other Rating Passenger',
        accountStatus: 'ACTIVE',
      });
      for (const uid of [driver, otherDriver]) {
        await db.collection('users').doc(uid).set({
          role: 'DRIVER',
          fullName: 'Rating Driver',
          verificationStatus: 'APPROVED',
          accountStatus: 'ACTIVE',
        });
      }
    } catch {
      emulator = false;
    }
  });

  async function seedCompletedTrip(suffix: string, extra: Record<string, unknown> = {}) {
    const tripId = `rating-fb-${suffix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    await db.collection('trips').doc(tripId).set({
      tripId,
      passengerUid: passenger,
      driverUid: driver,
      status: 'COMPLETED',
      completedAt: Date.now() - 60_000,
      createdAt: Date.now() - 600_000,
      updatedAt: Date.now(),
      ...extra,
    });
    return tripId;
  }

  test('passenger rating: validation, tone split, compliments mirror, no safety incident, duplicate 409', async () => {
    if (!emulator) return;
    const tripId = await seedCompletedTrip('pax');
    const auth = `Bearer mock-token-${passenger}`;

    const fractional = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 4.5 });
    expect(fractional.status).toBe(400);

    const unsupported = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 5, compliments: ['NOT_A_REAL_CATEGORY'] });
    expect(unsupported.status).toBe(400);
    expect(String(unsupported.body.error)).toMatch(/Unsupported feedback category/);

    const tooLong = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 5, comment: 'x'.repeat(RATING_COMMENT_MAX_LENGTH + 1) });
    expect(tooLong.status).toBe(400);

    const notOwner = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${otherPassenger}`)
      .send({ tripId, rating: 3 });
    expect(notOwner.status).toBe(403);

    // Nothing was persisted by rejected attempts.
    expect((await db.collection('tripRatings').doc(`${tripId}_${passenger}`).get()).exists).toBe(false);

    const ok = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({
        tripId,
        rating: 2,
        compliments: ['Clean vehicle'],
        improvements: ['LATE_ARRIVAL', 'DRIVING_STYLE'],
        comment: '  Arrived late.  ',
      });
    expect(ok.status).toBe(201);
    expect(ok.body.rating).toBe(2);
    expect(ok.body.complimentIds).toEqual(['CLEAN_VEHICLE']);
    expect(ok.body.improvementIds).toEqual(['LATE_ARRIVAL', 'DRIVING_STYLE']);
    expect(ok.body.comment).toBe('Arrived late.');

    const stored = (await db.collection('tripRatings').doc(`${tripId}_${passenger}`).get()).data();
    expect(stored?.raterRole).toBe('PASSENGER');
    expect(stored?.compliments).toEqual(['Clean vehicle']);
    expect(stored?.improvements).toEqual(['Late arrival', 'Driving style']);

    const mirror = (await db.collection('driverCompliments').doc(`${tripId}_${passenger}`).get()).data();
    expect(mirror?.compliments).toEqual(['Clean vehicle']);

    const incidents = await db.collection('safety_incidents').where('tripId', '==', tripId).get();
    expect(incidents.size).toBe(0);

    const dup = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 5 });
    expect(dup.status).toBe(409);
    const after = (await db.collection('tripRatings').doc(`${tripId}_${passenger}`).get()).data();
    expect(after?.rating).toBe(2);
  });

  test('passenger rating: improvements-only low rating never mirrors into driver compliments', async () => {
    if (!emulator) return;
    const tripId = await seedCompletedTrip('pax-low');
    const res = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ tripId, rating: 1, improvements: ['UNPROFESSIONAL_CONDUCT'] });
    expect(res.status).toBe(201);
    const mirror = await db.collection('driverCompliments').doc(`${tripId}_${passenger}`).get();
    expect(mirror.exists).toBe(false);
  });

  test('passenger rating: optional other feedback is validated and stored privately', async () => {
    if (!emulator) return;
    const tripId = await seedCompletedTrip('pax-other');
    const auth = `Bearer mock-token-${passenger}`;
    const tooLong = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 4, otherFeedback: 'x'.repeat(RATING_OTHER_FEEDBACK_MAX_LENGTH + 1) });
    expect(tooLong.status).toBe(400);
    const ok = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 4, compliments: ['FRIENDLY_DRIVER'], otherFeedback: '  Helped with luggage ' });
    expect(ok.status).toBe(201);
    const stored = (await db.collection('tripRatings').doc(`${tripId}_${passenger}`).get()).data();
    expect(stored?.otherFeedback).toBe('Helped with luggage');
    const mirror = (await db.collection('driverCompliments').doc(`${tripId}_${passenger}`).get()).data();
    expect(mirror?.compliments).toEqual(['Friendly driver']);
    expect(mirror?.otherFeedback).toBeUndefined();
  });

  test('driver rating: assignment, categories, window, duplicate', async () => {
    if (!emulator) return;
    const tripId = await seedCompletedTrip('drv');
    const auth = `Bearer mock-token-${driver}`;

    const wrongDriver = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', `Bearer mock-token-${otherDriver}`)
      .send({ tripId, rating: 5 });
    expect(wrongDriver.status).toBe(403);

    const crossDirection = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 5, feedback: ['SAFE_DRIVING'] });
    expect(crossDirection.status).toBe(400);

    const missingTrip = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', auth)
      .send({ rating: 5 });
    expect(missingTrip.status).toBe(400);

    const ok = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 3, feedback: ['Ready on time'], improvements: ['PICKUP_POINT_UNCLEAR'] });
    expect(ok.status).toBe(201);
    expect(ok.body.feedback).toEqual(['Ready on time']);
    expect(ok.body.improvementIds).toEqual(['PICKUP_POINT_UNCLEAR']);
    const trip = (await db.collection('trips').doc(tripId).get()).data();
    expect(trip?.driverRating).toBe(3);

    const dup = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', auth)
      .send({ tripId, rating: 1 });
    expect(dup.status).toBe(409);

    const expiredTrip = await seedCompletedTrip('drv-expired', { completedAt: Date.now() - 73 * 3600 * 1000 });
    const expired = await request(app)
      .post('/api/v1/driver/ratings')
      .set('Authorization', auth)
      .send({ tripId: expiredTrip, rating: 4 });
    expect(expired.status).toBe(400);
    expect(String(expired.body.error)).toMatch(/window/i);
  });
});
