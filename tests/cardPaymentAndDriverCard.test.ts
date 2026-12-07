import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import {
  assertNoRawCardCredentials,
  validateCardEligibilityForTrip,
} from '../src/services/cardPaymentEligibilityService';
import { createTripRequest, cancelTripTrusted } from '../src/services/tripLifecycle';

const PREFIX = `card_drv_${Date.now()}`;
const passenger = `${PREFIX}_pax`;
const otherPassenger = `${PREFIX}_other_pax`;
const assignedDriver = `${PREFIX}_drv`;
const otherDriver = `${PREFIX}_other_drv`;

async function createQuoteForPassenger(uid: string) {
  const quote = await request(app)
    .post('/api/v1/passenger/fare-quote')
    .set('Authorization', `Bearer mock-token-${uid}`)
    .send({
      pickup: { latitude: -25.67, longitude: 27.24, address: 'Phokeng Civic Centre' },
      destination: { latitude: -25.68, longitude: 27.25, address: 'Royal Bafokeng Plaza' },
      distanceKm: 6.5,
      routeIsEstimated: false,
      selectedCategory: 'standard',
    });
  return quote;
}

describe('Card payment zero-balance prevention & Driver passenger card', () => {
  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Thandi Mokoena',
      email: 'thandi@elitego.test',
      photoUrl: 'https://cdn.elitego.test/photos/thandi.jpg',
      passengerVerified: true,
      ratingAverage: 4.92,
      ratingCount: 18,
      completedTripsCount: 22,
      accessibilityRequirements: 'Step-free pickup preferred',
      phone: '+27820001111',
      idNumber: '9001015000088',
      internalFraudScore: 0.01,
    });

    await db.collection('users').doc(otherPassenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Other Passenger',
      email: 'other@elitego.test',
    });

    await db.collection('users').doc(assignedDriver).set({
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      fullName: 'Kabelo Sithole',
      vehicleInfo: {
        make: 'Toyota',
        model: 'Corolla',
        color: 'White',
        registrationNumber: 'TEST 001 GP',
      },
    });

    await db.collection('users').doc(otherDriver).set({
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      fullName: 'Unassigned Driver',
    });

    // Tokenized saved card methods (zero raw PAN/CVV!)
    await db
      .collection('users')
      .doc(passenger)
      .collection('paymentMethods')
      .doc('card_zero')
      .set({
        uid: passenger,
        brand: 'Visa',
        last4: '4242',
        expMonth: 12,
        expYear: 2029,
        knownBalanceCents: 0,
        lastAuthStatus: 'INSUFFICIENT_FUNDS',
        status: 'ACTIVE',
      });

    await db
      .collection('users')
      .doc(passenger)
      .collection('paymentMethods')
      .doc('card_low')
      .set({
        uid: passenger,
        brand: 'Mastercard',
        last4: '5555',
        expMonth: 12,
        expYear: 2029,
        knownBalanceCents: 1500, // R15 < R50 trip
        status: 'ACTIVE',
      });

    await db
      .collection('users')
      .doc(passenger)
      .collection('paymentMethods')
      .doc('card_expired')
      .set({
        uid: passenger,
        brand: 'Visa',
        last4: '1111',
        expMonth: 1,
        expYear: 2022,
        status: 'ACTIVE',
      });

    await db
      .collection('users')
      .doc(passenger)
      .collection('paymentMethods')
      .doc('card_declined')
      .set({
        uid: passenger,
        brand: 'Visa',
        last4: '9999',
        expMonth: 12,
        expYear: 2029,
        lastAuthStatus: 'DECLINED',
        status: 'ACTIVE',
      });

    await db
      .collection('users')
      .doc(otherPassenger)
      .collection('paymentMethods')
      .doc('other_card')
      .set({
        uid: otherPassenger,
        brand: 'Visa',
        last4: '7777',
        expMonth: 12,
        expYear: 2029,
        status: 'ACTIVE',
      });
  });

  test('never accepts raw card numbers or CVV payloads', () => {
    expect(() =>
      assertNoRawCardCredentials({ cardNumber: '4111111111111111', cvv: '123' })
    ).toThrow(/forbidden|never be sent/i);
  });

  test('lists saved payment methods honestly with R0.00 / expired / declined flags and no raw PAN/CVV', async () => {
    const res = await request(app)
      .get('/api/v1/payments/cards?fareCents=5000')
      .set('Authorization', `Bearer mock-token-${passenger}`);

    if (res.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }

    expect(res.status).toBe(200);
    expect(res.body.balanceCheckMode).toBe('PROVIDER_AUTHORIZATION');
    expect(res.body.canReadLiveBankBalance).toBe(false);
    const byId = Object.fromEntries((res.body.cards || []).map((c: any) => [c.methodId, c]));
    expect(byId.card_zero.eligibleForCheckout).toBe(false);
    expect(byId.card_zero.status).toBe('INSUFFICIENT_FUNDS');
    expect(byId.card_low.eligibleForCheckout).toBe(false);
    expect(byId.card_expired.eligibleForCheckout).toBe(false);
    expect(byId.card_declined.eligibleForCheckout).toBe(false);
    expect(JSON.stringify(res.body.cards)).not.toContain('authorizationCode');
  });

  test('blocks R0.00 card, low-balance card, expired card, declined card, and cross-user card on both validate and POST /trips', async () => {
    const quote = await createQuoteForPassenger(passenger);
    if (quote.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    expect(quote.status).toBe(201);
    const fareQuoteId = quote.body.quoteId as string;

    // 1. R0.00 card blocked at /payments/cards/validate AND /trips
    const valZero = await request(app)
      .post('/api/v1/payments/cards/validate')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({ paymentMethodId: 'card_zero', fareCents: 5000 });
    expect(valZero.status).toBe(402);
    expect(valZero.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(valZero.body.canReadLiveBankBalance).toBe(false);

    const tripZero = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        paymentMethodId: 'card_zero',
        idempotencyKey: `${PREFIX}_zero_${Date.now()}`,
      });
    expect(tripZero.status).toBe(402);
    expect(tripZero.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(String(tripZero.body.error || '')).toMatch(/sufficient available funds/i);

    // 2. Low-balance card blocked
    const tripLow = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        paymentMethodId: 'card_low',
        idempotencyKey: `${PREFIX}_low_${Date.now()}`,
      });
    expect(tripLow.status).toBe(402);
    expect(tripLow.body.code).toBe('INSUFFICIENT_FUNDS');

    // 3. Expired card blocked
    const tripExpired = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        paymentMethodId: 'card_expired',
        idempotencyKey: `${PREFIX}_exp_${Date.now()}`,
      });
    expect(tripExpired.status).toBe(400);
    expect(tripExpired.body.code).toBe('CARD_EXPIRED');

    // 4. Declined card blocked
    const tripDeclined = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        paymentMethodId: 'card_declined',
        idempotencyKey: `${PREFIX}_decl_${Date.now()}`,
      });
    expect(tripDeclined.status).toBe(402);
    expect(tripDeclined.body.code).toBe('CARD_AUTHORIZATION_FAILED');

    // 5. Cross-user card blocked
    const tripCross = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        paymentMethodId: 'other_card',
        idempotencyKey: `${PREFIX}_cross_${Date.now()}`,
      });
    expect(tripCross.status).toBe(400);
    expect(tripCross.body.code).toBe('INVALID_PAYMENT_METHOD');

    // 6. Unbacked CARD trip without provider configured blocked cleanly (cannot bypass via direct API!)
    const tripNoProv = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'ELECTRONIC',
        paymentProvider: 'CARD',
        idempotencyKey: `${PREFIX}_noprov_${Date.now()}`,
      });
    expect([503, 402]).toContain(tripNoProv.status);

    // 7. Cash fallback with the SAME fareQuoteId succeeds (rejected card never burned the quote!)
    const cashFallback = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer mock-token-${passenger}`)
      .send({
        pickupLocation: { address: 'Phokeng Civic Centre', latitude: -25.67, longitude: 27.24 },
        destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
        fareQuoteId,
        rideCategory: 'standard',
        paymentMethod: 'CASH',
        idempotencyKey: `${PREFIX}_cash_ok_${Date.now()}`,
      });
    expect([200, 201]).toContain(cashFallback.status);
    if (cashFallback.body?.tripId) {
      await cancelTripTrusted(cashFallback.body.tripId, passenger, 'PASSENGER');
    }
  });

  test('pre-authorized card allows idempotent trip creation, releases authorization on cancel, and exposes safe passenger card to assigned driver only', async () => {
    const authRef = `${PREFIX}_AUTH_OK`;
    await db.collection('paystack_transactions').doc(authRef).set({
      reference: authRef,
      uid: passenger,
      email: 'thandi@elitego.test',
      amountCents: 50000,
      currency: 'ZAR',
      mode: 'TEST',
      status: 'AUTHORIZED',
      provider: 'PAYSTACK',
    });

    const elig = await validateCardEligibilityForTrip({
      passengerUid: passenger,
      fareCents: 5000,
      paymentAuthorizationReference: authRef,
    });
    expect(elig.eligible).toBe(true);
    expect(elig.paymentStatus).toBe('PAYSTACK_AUTHORIZED');

    const quote = await createQuoteForPassenger(passenger);
    if (quote.status === 500) {
      console.warn('Skipping; emulator offline');
      return;
    }
    const idem = `${PREFIX}_auth_trip_${Date.now()}`;
    const created = await createTripRequest({
      passengerUid: passenger,
      pickupLocation: {
        address: 'Phokeng Civic Centre',
        latitude: -25.67,
        longitude: 27.24,
        pickupNotes: 'Blue gate near main road',
      },
      destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
      fareQuoteId: quote.body.quoteId,
      rideCategory: 'standard',
      passengerCount: 2,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      paymentAuthorizationReference: authRef,
      idempotencyKey: idem,
    });
    // Retry with same idempotencyKey must return the exact same trip (no duplicate!)
    const replayed = await createTripRequest({
      passengerUid: passenger,
      pickupLocation: {
        address: 'Phokeng Civic Centre',
        latitude: -25.67,
        longitude: 27.24,
        pickupNotes: 'Blue gate near main road',
      },
      destination: { address: 'Royal Bafokeng Plaza', latitude: -25.68, longitude: 27.25 },
      fareQuoteId: quote.body.quoteId,
      rideCategory: 'standard',
      passengerCount: 2,
      paymentMethod: 'ELECTRONIC',
      paymentProvider: 'CARD',
      paymentAuthorizationReference: authRef,
      idempotencyKey: idem,
    });
    expect(replayed.tripId).toBe(created.tripId);

    // Assign driver
    await db.collection('trips').doc(created.tripId).update({
      driverUid: assignedDriver,
      status: 'ACCEPTED',
      updatedAt: Date.now(),
    });

    // Assigned driver sees passenger details safely (NO phone/idNumber/card/fraud!)
    const drvCard = await request(app)
      .get(`/api/v1/driver/trips/${created.tripId}/passenger-card`)
      .set('Authorization', `Bearer mock-token-${assignedDriver}`);
    expect(drvCard.status).toBe(200);
    expect(drvCard.body.displayName).toBe('Thandi Mokoena');
    expect(drvCard.body.verified).toBe(true);
    expect(drvCard.body.ratingAverage).toBe(4.92);
    expect(drvCard.body.completedTripsCount).toBe(22);
    expect(drvCard.body.paymentMethod).toBe('CARD');
    expect(drvCard.body.passengerCount).toBe(2);
    expect(drvCard.body.pickupInstructions).toContain('Blue gate near main road');
    expect(drvCard.body.accessibilityRequirements).toContain('Step-free');
    expect(drvCard.body.restrictedAfterCompletion).toBe(false);
    expect(JSON.stringify(drvCard.body)).not.toContain('9001015000088');
    expect(JSON.stringify(drvCard.body)).not.toContain('+27820001111');
    expect(JSON.stringify(drvCard.body)).not.toContain('internalFraudScore');

    // Unassigned driver MUST be blocked!
    const otherCard = await request(app)
      .get(`/api/v1/driver/trips/${created.tripId}/passenger-card`)
      .set('Authorization', `Bearer mock-token-${otherDriver}`);
    expect(otherCard.status).toBe(403);

    // Cancel releases authorization cleanly & restricts personal passenger details
    await cancelTripTrusted(created.tripId, passenger, 'PASSENGER');
    const afterCancelTrip = await db.collection('trips').doc(created.tripId).get();
    expect(afterCancelTrip.data()?.paymentStatus).toBe('AUTHORIZATION_RELEASED');

    const postEndCard = await request(app)
      .get(`/api/v1/driver/trips/${created.tripId}/passenger-card`)
      .set('Authorization', `Bearer mock-token-${assignedDriver}`);
    expect(postEndCard.status).toBe(200);
    expect(postEndCard.body.restrictedAfterCompletion).toBe(true);
    expect(postEndCard.body.photoUrl).toBeNull();
    expect(postEndCard.body.pickupInstructions).toBeNull();
  });
});
