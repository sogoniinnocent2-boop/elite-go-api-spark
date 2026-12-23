import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

const passenger = 'passenger-trip-share';
const driver = 'driver-trip-share';
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

function randomHexToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

describe('Trip share links (public resolve)', () => {
  beforeAll(async () => {
    await requireFirestoreEmulator('tripShare.test.ts');
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      fullName: 'Share Passenger',
    });
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      fullName: 'Share Driver',
      vehicleInfo: {
        make: 'Toyota',
        model: 'Corolla',
        color: 'White',
        registrationNumber: 'CA 1-EGO',
      },
    });
  });

  test('share tokens are client secrets, not predictable ids', () => {
    const t1 = randomHexToken();
    const t2 = randomHexToken();
    expect(t1).toHaveLength(64);
    expect(t2).toHaveLength(64);
    expect(t1).not.toBe(t2);
  });

  test('resolve exposes only public fields; revoke and expiry are enforced', async () => {
    const contactId = `ec-share-${Date.now()}`;
    await db
      .collection('users')
      .doc(passenger)
      .collection('emergencyContacts')
      .doc(contactId)
      .set({
        contactId,
        name: 'Trusted Contact',
        phone: '+27820000000',
        relationship: 'Family',
      });

    // Seed an ACCEPTED trip directly — avoids flaky create/accept coupling with active-trip gates.
    const tripId = `trip-share-${Date.now()}`;
    await db.collection('trips').doc(tripId).set({
      tripId,
      passengerUid: passenger,
      driverUid: driver,
      status: 'ACCEPTED',
      pickupLocation: { address: 'Sandton', latitude: -26.1076, longitude: 28.0567 },
      destination: { address: 'Rosebank', latitude: -26.1467, longitude: 28.0436 },
      fareEstimateCents: 12000,
      createdAt: Date.now(),
      acceptedAt: Date.now(),
      lastLocationUpdatedAt: null,
    });

    const rawToken = randomHexToken();
    const gen = await request(app)
      .post('/api/v1/trips/share')
      .set(auth(passenger))
      .send({
        tripId,
        contactId,
        rawToken,
        idempotencyKey: `idem-${Date.now()}`,
      });
    if (gen.status !== 200) {
      // eslint-disable-next-line no-console
      console.error('trip share generate failed', { status: gen.status, body: gen.body });
    }
    expect(gen.status).toBe(200);
    const shareId = gen.body.shareId as string;
    expect(shareId).not.toBe(rawToken);

    const shareSnap = await db.collection('trip_shares').doc(shareId).get();
    expect(shareSnap.exists).toBe(true);
    expect((shareSnap.data() as any).tokenHash).toBeTruthy();
    expect((shareSnap.data() as any).rawToken).toBeUndefined();

    const resolve = await request(app)
      .get(`/api/v1/trips/share/resolve/${rawToken}`)
      .set('Accept', 'application/json');
    expect(resolve.status).toBe(200);
    expect(resolve.body.success).toBe(true);
    const trip = resolve.body.trip;
    expect(trip.status).toBeTruthy();
    expect(trip.driver?.displayName).toBe('Share');
    expect(trip.passengerUid).toBeUndefined();
    expect(trip.waiting?.waitingChargesCents).toBeUndefined();
    expect(trip.lastLocationUpdatedAt).not.toBeUndefined();
    expect(JSON.stringify(trip)).not.toMatch(/passengerUid|pickupPin|"phone"/i);

    const revoke = await request(app).delete(`/api/v1/trips/share/${shareId}`).set(auth(passenger));
    expect(revoke.status).toBe(200);

    const afterRevoke = await request(app).get(`/api/v1/trips/share/resolve/${rawToken}`);
    expect(afterRevoke.status).toBe(403);

    const rawToken2 = randomHexToken();
    const gen2 = await request(app)
      .post('/api/v1/trips/share')
      .set(auth(passenger))
      .send({
        tripId,
        contactId,
        rawToken: rawToken2,
        idempotencyKey: `idem2-${Date.now()}`,
      });
    expect(gen2.status).toBe(200);
    const shareId2 = gen2.body.shareId as string;

    await db.collection('trip_shares').doc(shareId2).update({ expiresAt: Date.now() - 1000 });
    const expired = await request(app).get(`/api/v1/trips/share/resolve/${rawToken2}`);
    expect(expired.status).toBe(403);
  });
});
