/**
 * Traveller privacy runtime matrix. Firestore emulator + synthetic identities only.
 * Prepared for the first runtime acceptance batch. Not executed while the RAM gate is closed.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { completeTripTrusted } from '../src/services/tripLifecycle';
import { requireFirestoreEmulator } from './helpers/requireEmulator';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { mintHttpFareQuote } from './helpers/mintHttpFareQuote';

const runId = Date.now();
const passenger = `traveller-pax-${runId}`;
const stranger = `traveller-stranger-${runId}`;
const driverA = `traveller-drv-a-${runId}`;
const driverB = `traveller-drv-b-${runId}`;
const adminUid = `traveller-admin-${runId}`;
const SYNTHETIC_PHONE = '0821234567';

const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

async function createBookedForOtherTrip(suffix: string) {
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
      bookedForOther: true,
      travellerName: 'Thandi Nkosi',
      travellerPhone: SYNTHETIC_PHONE,
      idempotencyKey: `traveller-${runId}-${suffix}`,
    });
  expect([200, 201]).toContain(create.status);
  const tripId = create.body.tripId as string;
  expect(tripId).toBeTruthy();
  expect(JSON.stringify(create.body)).not.toContain(SYNTHETIC_PHONE);
  return tripId;
}

async function contactExists(tripId: string) {
  return (await db.collection('trip_traveller_contacts').doc(tripId).get()).exists;
}

describe('Traveller privacy runtime', () => {
  beforeAll(async () => {
    await requireFirestoreEmulator('travellerPrivacyRuntime.test.ts');
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Traveller Owner',
      email: `${passenger}@example.com`,
    });
    await db.collection('users').doc(stranger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Traveller Stranger',
      email: `${stranger}@example.com`,
    });
    await seedCompliantEliteDriver(driverA, { isOnline: true, fullName: 'Driver A' });
    await seedCompliantEliteDriver(driverB, { isOnline: true, fullName: 'Driver B' });
    await db.collection('admin_users').doc(adminUid).set({
      role: 'OPERATIONS_ADMIN',
      isActive: true,
      status: 'ACTIVE',
    });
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

  test('create stores the private phone off the trip and GET never returns it', async () => {
    const tripId = await createBookedForOtherTrip('create');
    const contact = await db.collection('trip_traveller_contacts').doc(tripId).get();
    expect(contact.exists).toBe(true);
    expect(contact.data()?.travellerPhone).toBe(SYNTHETIC_PHONE);

    const trip = await db.collection('trips').doc(tripId).get();
    expect(trip.data()?.travellerPhone).toBeUndefined();
    expect(trip.data()?.travellerPhoneLast4).toBe('4567');

    const asPassenger = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(passenger));
    expect(asPassenger.status).toBe(200);
    expect(asPassenger.body.bookedForOther).toBe(true);
    expect(asPassenger.body.travellerName).toBe('Thandi Nkosi');
    expect(asPassenger.body.travellerPhoneLast4).toBe('4567');
    expect(asPassenger.body.travellerPhone).toBeUndefined();
    expect(JSON.stringify(asPassenger.body)).not.toContain(SYNTHETIC_PHONE);

    const asStranger = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(stranger));
    expect(asStranger.status).toBe(403);
    expect(JSON.stringify(asStranger.body)).not.toContain(SYNTHETIC_PHONE);

    const unassigned = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(driverA));
    expect(unassigned.status).toBe(403);

    await request(app).post(`/api/v1/trips/${tripId}/cancel`).set(auth(passenger)).send({ reasonCode: 'test-cleanup' });
  });

  test('assigned driver sees last4 only; reassignment revokes the previous driver', async () => {
    const tripId = await createBookedForOtherTrip('assign');
    const accept = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(driverA)).send({});
    expect(accept.status).toBe(200);

    const asDriverA = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(driverA));
    expect(asDriverA.status).toBe(200);
    expect(asDriverA.body.travellerPhone).toBeUndefined();
    expect(JSON.stringify(asDriverA.body)).not.toContain(SYNTHETIC_PHONE);

    await db.collection('trips').doc(tripId).set({ driverUid: driverB, updatedAt: Date.now() }, { merge: true });

    const revoked = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(driverA));
    expect(revoked.status).toBe(403);

    const asDriverB = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(driverB));
    expect(asDriverB.status).toBe(200);
    expect(JSON.stringify(asDriverB.body)).not.toContain(SYNTHETIC_PHONE);

    await request(app).post(`/api/v1/trips/${tripId}/cancel`).set(auth(passenger)).send({ reasonCode: 'test-cleanup' });
  });

  test('cancel deletes the private contact and retry stays deleted', async () => {
    const tripId = await createBookedForOtherTrip('cancel');
    expect(await contactExists(tripId)).toBe(true);

    const cancel = await request(app)
      .post(`/api/v1/trips/${tripId}/cancel`)
      .set(auth(passenger))
      .send({ reasonCode: 'PASSENGER_CHANGED_MIND' });
    expect(cancel.status).toBe(200);
    expect(await contactExists(tripId)).toBe(false);

    const retry = await request(app)
      .post(`/api/v1/trips/${tripId}/cancel`)
      .set(auth(passenger))
      .send({ reasonCode: 'PASSENGER_CHANGED_MIND' });
    expect([200, 409]).toContain(retry.status);
    expect(await contactExists(tripId)).toBe(false);

    const after = await request(app).get(`/api/v1/trips/${tripId}`).set(auth(passenger));
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body)).not.toContain(SYNTHETIC_PHONE);
    expect(await contactExists(tripId)).toBe(false);
  });

  test('complete deletes the private contact', async () => {
    const tripId = await createBookedForOtherTrip('complete');
    const accept = await request(app).post(`/api/v1/trips/${tripId}/accept`).set(auth(driverA)).send({});
    expect(accept.status).toBe(200);
    await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
    await completeTripTrusted(tripId, driverA);
    expect(await contactExists(tripId)).toBe(false);
    const receiptTrip = await db.collection('trips').doc(tripId).get();
    expect(receiptTrip.data()?.status).toBe('COMPLETED');
    expect(receiptTrip.data()?.paymentStatus).not.toBe('CASH_COLLECTED');
  });

  test('expire deletes the private contact', async () => {
    const tripId = await createBookedForOtherTrip('expire');
    await db.collection('trips').doc(tripId).set({ expiresAt: Date.now() - 1000 }, { merge: true });
    const expire = await request(app).post(`/api/v1/trips/${tripId}/expire`).set(auth(passenger)).send({});
    expect(expire.status).toBe(200);
    expect(expire.body.expired).toBe(true);
    expect(await contactExists(tripId)).toBe(false);
  });

  test('admin cancel deletes the private contact', async () => {
    const tripId = await createBookedForOtherTrip('admin');
    const intervene = await request(app)
      .post(`/api/v1/admin/trips/${tripId}/intervention`)
      .set(auth(adminUid))
      .send({ action: 'CANCEL', note: 'synthetic admin cancel' });
    expect(intervene.status).toBe(200);
    expect(await contactExists(tripId)).toBe(false);
    const trip = await db.collection('trips').doc(tripId).get();
    expect(trip.data()?.status).toBe('CANCELLED');
  });
});
