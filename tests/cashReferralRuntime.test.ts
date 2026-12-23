/**
 * Cash collection versus completion, and referral eligibility.
 * Emulator + synthetic identities only. Prepared; not executed while the RAM gate is closed.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { acceptTripRequest, completeTripTrusted, createTripRequest } from '../src/services/tripLifecycle';
import { createFareQuote } from '../src/services/fareQuoteService';
import { referralPaymentEligibility } from '../src/services/growth/referralPaymentEligibility';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

const runId = Date.now();
const passenger = `cash-pax-${runId}`;
const driver = `cash-drv-${runId}`;
const stranger = `cash-stranger-${runId}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

describe('Cash and referral runtime', () => {
  beforeAll(async () => {
    await requireFirestoreEmulator('cashReferralRuntime.test.ts');
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Cash Passenger',
    });
    await seedCompliantEliteDriver(driver, { isOnline: true, fullName: 'Cash Driver' });
    await seedCompliantEliteDriver(stranger, { isOnline: true, fullName: 'Cash Stranger' });
  });

  afterEach(async () => {
    const snap = await db.collection('trips').where('passengerUid', '==', passenger).get();
    for (const doc of snap.docs) {
      const status = String(doc.data().status || '');
      if (['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
        await request(app).post(`/api/v1/trips/${doc.id}/cancel`).set(auth(passenger)).send({ reasonCode: 'test-cleanup' });
      }
    }
  });

  test('COMPLETED cash is not collected until the assigned driver confirms', async () => {
    const quote = await createFareQuote({
      passengerUid: passenger,
      pickup: { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 },
      destination: { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 },
      distanceKm: 8,
      routeIsEstimated: true,
    });
    const trip = await createTripRequest({
      passengerUid: passenger,
      pickupLocation: { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 },
      destination: { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 },
      fareQuoteId: quote.quoteId,
      rideCategory: 'standard',
      paymentMethod: 'CASH',
    } as any);
    const tripId = trip.tripId as string;
    await acceptTripRequest(tripId, driver);
    await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
    await completeTripTrusted(tripId, driver);

    const completed = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(completed.status).toBe('COMPLETED');
    expect(completed.paymentStatus).not.toBe('CASH_COLLECTED');
    expect(referralPaymentEligibility(completed, tripId)).toMatchObject({
      ok: false,
      skipReason: 'AWAITING_CASH_COLLECTION',
    });

    const receipt = await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(passenger));
    expect(receipt.status).toBe(200);
    expect(receipt.body.payment.confirmation.state).toBe('CASH_DUE');

    const history = await request(app).get('/api/v1/passenger/trips?limit=10').set(auth(passenger));
    expect(history.status).toBe(200);
    const row = (history.body.trips as Record<string, unknown>[]).find((t) => t.tripId === tripId);
    expect(row).toBeTruthy();
    expect(row?.status).toBe('COMPLETED');
    expect(row?.cashCollectionStatus === 'COLLECTED').toBe(false);

    expect((await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(stranger)).send({})).status).toBe(403);

    const confirm = await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(driver)).send({});
    expect(confirm.status).toBe(200);
    const replay = await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(driver)).send({});
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const collected = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(collected.paymentStatus).toBe('CASH_COLLECTED');
    expect(collected.cashCollectedByUid).toBe(driver);
    expect(collected.cashCollectedAt).toBeTruthy();
    expect(referralPaymentEligibility(collected, tripId)).toMatchObject({ ok: true, reason: 'cash_collected' });
  });

  test('cancelled trip history records actor and time', async () => {
    const pickupLocation = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
    const destination = { address: 'Rosebank Mall', latitude: -26.146, longitude: 28.043 };
    const create = await request(app)
      .post('/api/v1/trips')
      .set(auth(passenger))
      .send({
        pickupLocation,
        destination,
        fareQuoteId: await mintHttpFareQuote(app, passenger, pickupLocation, destination),
        routeIsEstimated: false,
        paymentMethod: 'CASH',
        idempotencyKey: `cash-cancel-${runId}`,
      });
    expect([200, 201]).toContain(create.status);
    const tripId = create.body.tripId as string;
    const cancel = await request(app)
      .post(`/api/v1/trips/${tripId}/cancel`)
      .set(auth(passenger))
      .send({ reasonCode: 'PASSENGER_CHANGED_MIND' });
    expect(cancel.status).toBe(200);

    const history = await request(app).get('/api/v1/passenger/trips?limit=20').set(auth(passenger));
    const row = (history.body.trips as Record<string, unknown>[]).find((t) => t.tripId === tripId);
    expect(row?.status).toBe('CANCELLED');
    expect(row?.cancelledBy).toBeTruthy();
    expect(row?.cancelledAt).toBeTruthy();
  });
});
