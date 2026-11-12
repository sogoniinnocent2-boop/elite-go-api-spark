/**
 * Schedule financial transparency on matched offers + schedule centres.
 */
import { db } from '../src/config/firebase';
import { getMatchedOffers } from '../src/services/driverPortalService';
import { drainPendingNotifications } from '../src/services/notificationService';
import { driverScheduleCentre, passengerScheduleCentre } from '../src/services/scheduleCentreService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `sched-fin-${Date.now()}`;

describe('Schedule financial offer fields', () => {
  jest.setTimeout(60000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;
  const tripId = `${PREFIX}-std`;

  afterAll(async () => {
    await drainPendingNotifications();
  });

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Finance Pilot Passenger',
      firstName: 'Finance',
    });
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      fullName: 'Finance Pilot Driver',
      lastKnownLocation: { latitude: -25.6705, longitude: 27.2394, updatedAt: Date.now() },
    });
    const scheduledFor = Date.now() + 3 * 60 * 60 * 1000;
    await db.collection('trips').doc(tripId).set({
      passengerUid: passenger,
      status: 'SCHEDULED',
      bookingType: 'SCHEDULED',
      rideProduct: 'STANDARD',
      assignmentStatus: 'NONE',
      scheduledFor,
      pickupLocation: { address: 'Boitekong', latitude: -25.6705, longitude: 27.2394 },
      destination: { address: 'Mall', latitude: -25.6709, longitude: 27.242 },
      fareEstimate: 100,
      fareEstimateCents: 10000,
      commissionRatePercent: 10,
      paymentMethod: 'CASH',
      paymentStatus: 'UNPAID',
      bookingReference: 'EG-FINTEST1',
      createdAt: Date.now(),
    });
  });

  it('exposes payment method, cash collect and passenger display name on offers', async () => {
    const { offers } = await getMatchedOffers(driver);
    const row = offers.find((o) => o.tripId === tripId);
    expect(row).toBeTruthy();
    expect(row!.paymentMethod).toBe('CASH');
    expect(row!.paymentStatus).toBe('UNPAID');
    expect(row!.cashCollectZar).toBe(100);
    expect(row!.passengerDisplayName).toBe('Finance');
    expect(row!.currency).toBe('ZAR');
  });

  it('reports driver net separately from passenger fare on schedule centre', async () => {
    await db.collection('trips').doc(tripId).set(
      {
        driverUid: driver,
        assignmentStatus: 'RESERVED',
        reservedAt: Date.now(),
      },
      { merge: true }
    );
    const centre = await driverScheduleCentre(driver);
    const reserved = centre.reserved.find((r: any) => r.tripId === tripId);
    expect(reserved).toBeDefined();
    expect(reserved!.paymentMethod).toBe('CASH');
    expect(reserved!.estimatedDriverNetZar).toBe(90);
    expect(centre.expectedScheduledEarningsZar).toBeGreaterThanOrEqual(90);
    expect(centre.expectedPassengerFareZar).toBeGreaterThanOrEqual(100);
    expect(String(centre.expectedEarningsNote || '')).toMatch(/driver net/i);

    const pax = await passengerScheduleCentre(passenger);
    const upcoming = pax.upcoming.find((r: any) => r.tripId === tripId);
    expect(upcoming).toBeDefined();
    expect(upcoming!.paymentMethod).toBe('CASH');
    expect(upcoming!.currency).toBe('ZAR');
  });
});
