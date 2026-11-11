/**
 * Booking conversation fabric + Ride Now send rejection.
 */
import { createTripRequest } from '../src/services/tripLifecycle';
import {
  openOrGetConversation,
  sendMessage,
  listMessages,
} from '../src/services/bookingConversationService';
import { db } from '../src/config/firebase';

const PREFIX = `conv-${Date.now()}`;

describe('Booking conversation + service separation guards', () => {
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Conv Passenger',
    });
    await db.collection('users').doc(driver).set({
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      fullName: 'Conv Driver',
      vehicleInfo: { make: 'Toyota', model: 'Corolla', color: 'Silver', registrationNumber: 'NW123' },
    });
  });

  it('rejects rideCategory send on Ride Now trip create', async () => {
    await expect(
      createTripRequest({
        passengerUid: passenger,
        pickupLocation: { address: 'A', latitude: -25.6, longitude: 27.2 },
        destination: { address: 'B', latitude: -25.67, longitude: 27.24 },
        fareEstimate: 50,
        rideCategory: 'send',
      } as any)
    ).rejects.toMatchObject({ code: 'USE_ELITE_COURIER' });
  });

  it('opens Elite Request conversation and exchanges messages', async () => {
    const bookingId = `${PREFIX}-eb`;
    await db.collection('journey_bookings').doc(bookingId).set({
      bookingReference: 'EB-TEST',
      passengerUid: passenger,
      driverUid: driver,
      status: 'CONFIRMED',
      seatsRequested: 1,
    });

    const open = await openOrGetConversation(driver, 'ELITE_REQUEST', bookingId);
    expect(open.conversationId).toBeTruthy();
    expect(open.calling.available).toBe(false);

    const sent = await sendMessage(driver, open.conversationId, 'See you at the pickup point');
    expect(sent.body).toContain('pickup');

    const listed = await listMessages(passenger, open.conversationId);
    expect(listed.messages.length).toBeGreaterThanOrEqual(1);
    expect(listed.messages[0].body).toContain('pickup');
  });

  it('passenger Elite Request driver card authorises ownership and hides call', async () => {
    const { getEliteRequestDriverCard } = await import('../src/services/bookingConversationService');
    const bookingId = `${PREFIX}-card`;
    await db.collection('journey_bookings').doc(bookingId).set({
      bookingReference: 'EB-CARD',
      passengerUid: passenger,
      driverUid: driver,
      status: 'CONFIRMED',
      seatsRequested: 1,
    });
    const card = await getEliteRequestDriverCard(passenger, bookingId);
    expect(card.driver?.uid).toBe(driver);
    expect(card.contactAllowed).toBe(true);
    expect(card.calling.available).toBe(false);

    await expect(getEliteRequestDriverCard(`${PREFIX}-other`, bookingId)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('different Elite Request bookings get different conversation ids', async () => {
    const a = `${PREFIX}-a`;
    const b = `${PREFIX}-b`;
    for (const id of [a, b]) {
      await db.collection('journey_bookings').doc(id).set({
        bookingReference: `EB-${id.slice(-4)}`,
        passengerUid: passenger,
        driverUid: driver,
        status: 'CONFIRMED',
        seatsRequested: 1,
      });
    }
    const ca = await openOrGetConversation(passenger, 'ELITE_REQUEST', a);
    const cb = await openOrGetConversation(passenger, 'ELITE_REQUEST', b);
    expect(ca.conversationId).not.toBe(cb.conversationId);
  });

  it('rejects Ride Now serviceType against Elite Request booking id', async () => {
    const bookingId = `${PREFIX}-mix`;
    await db.collection('journey_bookings').doc(bookingId).set({
      bookingReference: 'EB-MIX',
      passengerUid: passenger,
      driverUid: driver,
      status: 'CONFIRMED',
      seatsRequested: 1,
    });
    await expect(openOrGetConversation(passenger, 'RIDE_NOW', bookingId)).rejects.toMatchObject({
      status: 404,
    });
  });
});
