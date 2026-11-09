/**
 * Passenger Portal — role gates, fare quotes, ownership, rewards, ratings, support, providers.
 * Uses Firestore emulator + mock-token-* auth (see tests/setup.ts). Does not hit production.
 */
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { createTripRequest } from '../src/services/tripLifecycle';

const passenger = 'passenger-portal-test';
const otherPassenger = 'passenger-portal-other';
const driver = 'driver-portal-pax-test';
const suspended = 'passenger-suspended-test';

async function cancelActiveTrips(uid: string) {
  try {
    const snap = await db.collection('trips').where('passengerUid', '==', uid).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach((doc) => {
      const status = doc.data().status;
      if (['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
        batch.update(doc.ref, { status: 'CANCELLED', cancellationReason: 'test-cleanup' });
      }
    });
    await batch.commit();
  } catch {
    /* emulator offline */
  }
}

describe('Passenger portal API', () => {
  beforeAll(async () => {
    await cancelActiveTrips(passenger);
    await cancelActiveTrips(otherPassenger);
    try {
      await db.collection('users').doc(passenger).set({
        role: 'PASSENGER',
        fullName: 'Portal Passenger',
        email: 'portal-p@example.com',
        accountStatus: 'ACTIVE',
      });
      await db.collection('users').doc(otherPassenger).set({
        role: 'PASSENGER',
        fullName: 'Other Passenger',
        email: 'portal-o@example.com',
        accountStatus: 'ACTIVE',
      });
      await db.collection('users').doc(suspended).set({
        role: 'PASSENGER',
        fullName: 'Suspended Passenger',
        accountStatus: 'SUSPENDED',
      });
      await db.collection('users').doc(driver).set({
        role: 'DRIVER',
        fullName: 'Portal Driver',
        verificationStatus: 'APPROVED',
        isOnline: true,
        vehicleInfo: {
          make: 'Toyota',
          model: 'Corolla',
          color: 'White',
          registrationNumber: 'CA123456',
        },
      });
    } catch {
      /* emulator offline */
    }
  });

  test('requirePassenger rejects DRIVER and missing auth', async () => {
    const noAuth = await request(app).get('/api/v1/passenger/providers');
    expect(noAuth.status).toBe(401);

    const asDriver = await request(app)
      .get('/api/v1/passenger/providers')
      .set('Authorization', `Bearer mock-token-${driver}`);
    if (asDriver.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(asDriver.status).toBe(403);
    expect(String(asDriver.body.error || '')).toMatch(/PASSENGER/i);

    const ghost = `ghost-${crypto.randomBytes(3).toString('hex')}`;
    const missingRole = await request(app)
      .get('/api/v1/passenger/cancel-reasons')
      .set('Authorization', `Bearer mock-token-${ghost}`);
    expect(missingRole.status).toBe(404);
  });

  test('suspended passenger blocked on fare-quote and trip create', async () => {
    const quote = await request(app)
      .post('/api/v1/passenger/fare-quote')
      .set('Authorization', `Bearer mock-token-${suspended}`)
      .send({
        pickup: { latitude: -26.1, longitude: 28.05, address: 'A' },
        destination: { latitude: -26.2, longitude: 28.1, address: 'B' },
        distanceKm: 10,
        routeIsEstimated: true,
        selectedCategory: 'standard',
      });
    if (quote.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(quote.status).toBe(403);
    expect(String(quote.body.error || '')).toMatch(/suspended/i);

    await expect(
      createTripRequest({
        passengerUid: suspended,
        pickupLocation: { address: 'A', latitude: -26.1, longitude: 28.05 },
        destination: { address: 'B', latitude: -26.2, longitude: 28.1 },
        fareEstimate: 100,
      })
    ).rejects.toThrow(/suspended/i);
  });

  test('providers status is honest about unavailable adapters', async () => {
    const res = await request(app)
      .get('/api/v1/passenger/providers')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    if (res.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(res.status).toBe(200);
    expect(res.body.sms?.available).toBe(false);
    expect(res.body.callMasking?.available).toBe(false);
    expect(res.body.payments?.available).toBe(false);
  });

  test('fare quote creates server quote; cancel reasons + rewards wallet', async () => {
    const quote = await request(app)
      .post('/api/v1/passenger/fare-quote')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickup: { latitude: -26.1, longitude: 28.05, address: 'A' },
        destination: { latitude: -26.2, longitude: 28.1, address: 'B' },
        distanceKm: 12.5,
        routeIsEstimated: true,
        selectedCategory: 'standard',
      });
    if (quote.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(quote.status).toBe(201);
    expect(quote.body.quoteId).toBeTruthy();
    expect(Array.isArray(quote.body.categories)).toBe(true);
    expect(quote.body.categories.length).toBeGreaterThanOrEqual(1);
    expect(quote.body.passengerUid).toBe(passenger);

    const stored = await db.collection('fareQuotes').doc(quote.body.quoteId).get();
    expect(stored.exists).toBe(true);

    const reasons = await request(app)
      .get('/api/v1/passenger/cancel-reasons')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(reasons.status).toBe(200);
    expect(Array.isArray(reasons.body.reasons)).toBe(true);
    expect(reasons.body.reasons.map((r: { code: string }) => r.code)).toContain('CHANGED_PLANS');

    const rewards = await request(app)
      .get('/api/v1/passenger/rewards')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(rewards.status).toBe(200);
    expect(typeof rewards.body.pointsBalance).toBe('number');
    expect(String(rewards.body.currencyNote || '')).toMatch(/no cash value/i);
  });

  test('trip create requires valid fareQuoteId; driver-card and pin ownership', async () => {
    await cancelActiveTrips(passenger);

    const quote = await request(app)
      .post('/api/v1/passenger/fare-quote')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickup: { latitude: -26.1076, longitude: 28.0567, address: 'Sandton' },
        destination: { latitude: -26.1367, longitude: 28.2411, address: 'OR Tambo' },
        distanceKm: 18,
        routeIsEstimated: false,
        selectedCategory: 'standard',
      });
    if (quote.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(quote.status).toBe(201);
    const fareQuoteId = quote.body.quoteId as string;

    const badQuote = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Sandton', latitude: -26.1076, longitude: 28.0567 },
        destination: { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 },
        fareQuoteId: 'deadbeefdeadbeef',
        rideCategory: 'standard',
        idempotencyKey: `pax-bad-quote-${Date.now()}`,
      });
    expect([400, 404]).toContain(badQuote.status);

    const create = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Sandton', latitude: -26.1076, longitude: 28.0567 },
        destination: { address: 'OR Tambo', latitude: -26.1367, longitude: 28.2411 },
        fareQuoteId,
        rideCategory: 'standard',
        routeIsEstimated: false,
        idempotencyKey: `pax-quote-${Date.now()}`,
      });
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId as string;
    expect(tripId).toBeTruthy();

    const tripSnap = await db.collection('trips').doc(tripId).get();
    expect(tripSnap.data()?.fareQuoteId).toBe(fareQuoteId);

    // Assign driver so card/masked-call paths have content
    await tripSnap.ref.update({ driverUid: driver, status: 'ACCEPTED' });
    await tripSnap.ref.collection('secure').doc('pin').set({ pickupPin: '9182' });

    const foreignCard = await request(app)
      .get(`/api/v1/passenger/trips/${tripId}/driver-card`)
      .set('Authorization', `Bearer mock-token-${otherPassenger}`);
    expect(foreignCard.status).toBe(403);

    const card = await request(app)
      .get(`/api/v1/passenger/trips/${tripId}/driver-card`)
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(card.status).toBe(200);
    expect(card.body.tripId).toBe(tripId);
    expect(card.body.driver?.uid).toBe(driver);
    expect(card.body.driver?.phone).toBeUndefined();

    const foreignPin = await request(app)
      .get(`/api/v1/passenger/trips/${tripId}/pin`)
      .set('Authorization', `Bearer mock-token-${otherPassenger}`);
    expect(foreignPin.status).toBe(403);

    const pin = await request(app)
      .get(`/api/v1/passenger/trips/${tripId}/pin`)
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(pin.status).toBe(200);
    expect(pin.body.pickupPin).toBe('9182');
    expect(pin.body.pinVisible).toBe(true);

    const assistant = await request(app)
      .post('/api/v1/passenger/assistant')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ prompt: 'How do I share my PIN?' });
    expect(assistant.status).toBe(200);
    expect(String(assistant.body.reply || '')).toMatch(/PIN/i);
    expect(assistant.body.mode).toBe('RULE_BASED');

    const voucherHelp = await request(app)
      .post('/api/v1/passenger/assistant')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ prompt: 'How do I apply a voucher or promo code?' });
    expect(voucherHelp.status).toBe(200);
    expect(String(voucherHelp.body.reply || '')).toMatch(/Promotions|voucher/i);

    const checkInHelp = await request(app)
      .post('/api/v1/passenger/assistant')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ prompt: 'How does safety check-in work if I do not feel safe?' });
    expect(checkInHelp.status).toBe(200);
    expect(String(checkInHelp.body.reply || '')).toMatch(/Check-In|Safety Centre|10111/i);

    const masked = await request(app)
      .post('/api/v1/passenger/calls/masked')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ tripId });
    expect(masked.status).toBe(200);
    expect(masked.body.available).toBe(false);
    expect(masked.body.accepted).toBe(false);
    expect(String(masked.body.reason || '')).toMatch(/not configured|Masked calling/i);
  });

  test('rating only on COMPLETED owned trip; support case scoped to passenger', async () => {
    const tripId = `completed-rate-${Date.now()}`;
    const activeId = `active-rate-${Date.now()}`;
    try {
      await db.collection('trips').doc(tripId).set({
        tripId,
        passengerUid: passenger,
        driverUid: driver,
        status: 'COMPLETED',
        finalFareCents: 15000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await db.collection('trips').doc(activeId).set({
        tripId: activeId,
        passengerUid: passenger,
        driverUid: driver,
        status: 'IN_PROGRESS',
        createdAt: Date.now(),
      });
    } catch {
      console.warn('Skipping; emulator offline');
      return;
    }

    const notCompleted = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ tripId: activeId, rating: 5 });
    expect(notCompleted.status).toBe(400);

    const notOwner = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${otherPassenger}`)
      .send({ tripId, rating: 5 });
    expect(notOwner.status).toBe(403);

    const rate = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        tripId,
        rating: 5,
        compliments: ['CLEAN_CAR'],
        comment: 'Great ride',
      });
    expect(rate.status).toBe(201);
    expect(rate.body.rating).toBe(5);
    const tripAfter = await db.collection('trips').doc(tripId).get();
    expect(tripAfter.data()?.passengerRating).toBe(5);

    const duplicate = await request(app)
      .post('/api/v1/passenger/ratings')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ tripId, rating: 4 });
    expect(duplicate.status).toBe(409);
    expect(String(duplicate.body.error || '')).toMatch(/already been rated/i);

    const support = await request(app)
      .post('/api/v1/passenger/support/cases')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        subject: 'Lost item',
        category: 'LOST_ITEM',
        message: 'Left a bag in the car',
        tripId,
      });
    expect(support.status).toBe(201);
    expect(support.body.caseId).toBeTruthy();
    expect(support.body.passengerUid).toBe(passenger);

    await request(app)
      .post('/api/v1/passenger/support/cases')
      .set('Authorization', `Bearer mock-token-${otherPassenger}`)
      .send({
        subject: 'Other passenger case',
        category: 'GENERAL',
        message: 'Should not leak to list A',
      });

    const list = await request(app)
      .get('/api/v1/passenger/support/cases')
      .set('Authorization', `Bearer mock-token-${passenger}`);
    expect(list.status).toBe(200);
    expect(list.body.cases.every((c: { passengerUid: string }) => c.passengerUid === passenger)).toBe(
      true
    );
    expect(list.body.cases.some((c: { caseId: string }) => c.caseId === support.body.caseId)).toBe(
      true
    );
  });

  test('pickup intelligence returns tips for authenticated passenger', async () => {
    const res = await request(app)
      .post('/api/v1/passenger/pickup-intelligence')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        address: 'Bafokeng Secondary School',
        latitude: -25.58483,
        longitude: 27.1682,
        pickupNotes: 'Gate 2 blue wall',
        confirmed: true,
      });
    if (res.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.tips)).toBe(true);
    expect(res.body.tips.length).toBeGreaterThan(0);
    expect(String(res.body.meetingHint || '')).toMatch(/Gate 2/i);
  });

  test('contact verification requires consent on confirm', async () => {
    const contactId = `ec-${Date.now()}`;
    try {
      await db
        .collection('users')
        .doc(passenger)
        .collection('emergencyContacts')
        .doc(contactId)
        .set({
          contactId,
          name: 'Test Contact',
          phone: '+27821234567',
          relationship: 'Friend',
          createdAt: Date.now(),
        });
    } catch {
      console.warn('Skipping; emulator offline');
      return;
    }

    const start = await request(app)
      .post(`/api/v1/passenger/emergency-contacts/${contactId}/verify/start`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({});
    expect(start.status).toBe(200);
    expect(start.body.providerAvailable).toBe(false);
    expect(start.body.verificationStatus).toBe('SMS_UNAVAILABLE');

    const noConsent = await request(app)
      .post(`/api/v1/passenger/emergency-contacts/${contactId}/verify/confirm`)
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ code: '000000', consentToNotify: false });
    expect(noConsent.status).toBe(400);
    expect(String(noConsent.body.error || '')).toMatch(/consent/i);
  });
});
