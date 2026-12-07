/**
 * Scheduled activation must not inherit Ride Now 5-minute TTL.
 * Passenger cancel must allow SCHEDULED status.
 */
import {
  activateDueScheduledTrips,
  cancelTripTrusted,
  SCHEDULED_ACTIVATION_LEAD_MS,
} from '../src/services/tripLifecycle';
import { drainPendingNotifications } from '../src/services/notificationService';
import { db } from '../src/config/firebase';

const PREFIX = `sched-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

describe('Scheduled activation + cancel', () => {
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;

  afterAll(async () => {
    await drainPendingNotifications();
    await Promise.all([
      db.collection('trips').doc(`${PREFIX}-act`).delete().catch(() => {}),
      db.collection('trips').doc(`${PREFIX}-can`).delete().catch(() => {}),
      db.collection('users').doc(passenger).delete().catch(() => {}),
      db.collection('users').doc(driver).delete().catch(() => {}),
    ]);
  });

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Sched Passenger',
    });
    await db.collection('users').doc(driver).set({
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      fullName: 'Sched Driver',
      isOnline: true,
    });
  });

  it('activates due SCHEDULED trips without Ride Now expiresAt TTL', async () => {
    const tripId = `${PREFIX}-act`;
    const scheduledFor = Date.now() + Math.floor(SCHEDULED_ACTIVATION_LEAD_MS / 2);
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'STANDARD',
      scheduledFor,
      expiresAt: null,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 80,
      createdAt: Date.now(),
    });

    const result = await activateDueScheduledTrips(Date.now(), { passengerUid: passenger });
    expect(result.tripIds).toContain(tripId);

    const after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.status).toBe('REQUESTED');
    expect(after.expiresAt == null).toBe(true);
  });

  it('allows passenger cancel while SCHEDULED', async () => {
    const tripId = `${PREFIX}-can`;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'SHARE',
      scheduledFor: Date.now() + 3 * 60 * 60 * 1000,
      pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
      destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
      fareEstimate: 40,
      createdAt: Date.now(),
    });

    const res = await cancelTripTrusted(tripId, passenger, 'PASSENGER');
    expect(res.status).toBe('CANCELLED');
    const after = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(after.status).toBe('CANCELLED');
  });
});
