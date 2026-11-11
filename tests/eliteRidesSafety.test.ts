/**
 * Elite Rides marketplace safety — real driverJourneyService against emulator Firestore.
 * Isolated er-safety-* UIDs; does not touch live device pilot accounts.
 */
import {
  ELITE_RIDES_CONFIG,
  acceptSeatBooking,
  cancelPassengerBooking,
  createJourney,
  rejectSeatBooking,
  requestSeatBooking,
  updateJourneyStatus,
} from '../src/services/driverJourneyService';
import { db } from '../src/config/firebase';

const PREFIX = `er-safety-${Date.now()}`;
const driver = `${PREFIX}-driver`;
const passenger = `${PREFIX}-passenger`;
const passengerB = `${PREFIX}-passenger-b`;

async function seedUsers() {
  await db.collection('users').doc(driver).set({
    role: 'DRIVER',
    verificationStatus: 'APPROVED',
    fullName: 'ER Safety Driver',
  });
  await db.collection('users').doc(passenger).set({
    role: 'PASSENGER',
    accountStatus: 'ACTIVE',
    fullName: 'ER Safety Passenger',
  });
  await db.collection('users').doc(passengerB).set({
    role: 'PASSENGER',
    accountStatus: 'ACTIVE',
    fullName: 'ER Safety Passenger B',
  });
}

async function publishLocal(seats = 2, hoursFromNow = 3) {
  return createJourney(driver, {
    journeyType: 'LOCAL',
    origin: { address: 'Boitekong', latitude: -25.6205, longitude: 27.24 },
    destination: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.242 },
    departureAt: Date.now() + hoursFromNow * 60 * 60 * 1000,
    totalSeats: seats,
    pricePerSeatZar: 25,
    publish: true,
    paymentMethods: ['CASH'],
  });
}

describe('Elite Rides marketplace safety', () => {
  beforeAll(async () => {
    await seedUsers();
  });

  it('exports search radius cap used by Android', () => {
    expect(ELITE_RIDES_CONFIG.maxSearchRadiusKm).toBe(80);
    expect(ELITE_RIDES_CONFIG.seatHoldMs).toBe(5 * 60 * 1000);
  });

  it('blocks self-booking on own journey', async () => {
    const journey = await publishLocal(2, 3);
    await expect(
      requestSeatBooking(driver, { journeyId: journey.journeyId, seatsRequested: 1 })
    ).rejects.toMatchObject({ status: 403, code: 'SELF_BOOKING_FORBIDDEN' });
  });

  it('blocks duplicate active booking for same passenger/journey', async () => {
    const journey = await publishLocal(3, 3);
    const first = await requestSeatBooking(passenger, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
      idempotencyKey: `${PREFIX}-dup-a`,
    });
    expect(first.status).toBe('SEAT_HELD');
    await expect(
      requestSeatBooking(passenger, {
        journeyId: journey.journeyId,
        seatsRequested: 1,
        idempotencyKey: `${PREFIX}-dup-b`,
      })
    ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_ACTIVE_BOOKING' });
  });

  it('replays identical idempotency key without double hold', async () => {
    const journey = await publishLocal(2, 3);
    const key = `${PREFIX}-idem-1`;
    const a = await requestSeatBooking(passengerB, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
      idempotencyKey: key,
    });
    const b = await requestSeatBooking(passengerB, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
      idempotencyKey: key,
    });
    expect(b.bookingId).toBe(a.bookingId);
    const j = await db.collection('driver_journeys').doc(journey.journeyId).get();
    expect(Number(j.data()?.availableSeats)).toBe(1);
  });

  it('last seat: second passenger loses when inventory is gone', async () => {
    const journey = await publishLocal(1, 3);
    const p1 = `${PREFIX}-last-a`;
    const p2 = `${PREFIX}-last-b`;
    await db.collection('users').doc(p1).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    await db.collection('users').doc(p2).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    await requestSeatBooking(p1, { journeyId: journey.journeyId, seatsRequested: 1 });
    await expect(
      requestSeatBooking(p2, { journeyId: journey.journeyId, seatsRequested: 1 })
    ).rejects.toMatchObject({ status: 409 });
  });

  it('reject restores seats', async () => {
    const journey = await publishLocal(2, 3);
    const p = `${PREFIX}-rej`;
    await db.collection('users').doc(p).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    const hold = await requestSeatBooking(p, { journeyId: journey.journeyId, seatsRequested: 1 });
    await rejectSeatBooking(driver, String(hold.bookingId));
    const j = await db.collection('driver_journeys').doc(journey.journeyId).get();
    expect(Number(j.data()?.availableSeats)).toBe(2);
    expect(j.data()?.status).toBe('BOOKING_OPEN');
  });

  it('passenger cancel restores seats from SEAT_HELD', async () => {
    const journey = await publishLocal(2, 3);
    const p = `${PREFIX}-pcancel`;
    await db.collection('users').doc(p).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    const hold = await requestSeatBooking(p, { journeyId: journey.journeyId, seatsRequested: 1 });
    const cancelled = await cancelPassengerBooking(p, String(hold.bookingId), 'TEST');
    expect(cancelled.status).toBe('CANCELLED');
    const again = await cancelPassengerBooking(p, String(hold.bookingId), 'TEST');
    expect(again.status).toBe('CANCELLED');
    const j = await db.collection('driver_journeys').doc(journey.journeyId).get();
    expect(Number(j.data()?.availableSeats)).toBe(2);
  });

  it('cannot accept after journey cancelled', async () => {
    const journey = await publishLocal(2, 3);
    const p = `${PREFIX}-after-cancel`;
    await db.collection('users').doc(p).set({ role: 'PASSENGER', accountStatus: 'ACTIVE' });
    const hold = await requestSeatBooking(p, { journeyId: journey.journeyId, seatsRequested: 1 });
    await updateJourneyStatus(driver, journey.journeyId, 'CANCELLED');
    const booking = await db.collection('journey_bookings').doc(String(hold.bookingId)).get();
    expect(booking.data()?.status).toBe('CANCELLED');
    // Cascade already cancelled the hold; accept must still fail (409).
    await expect(acceptSeatBooking(driver, String(hold.bookingId))).rejects.toMatchObject({
      status: 409,
    });
  });

  it('unapproved driver cannot publish', async () => {
    const pending = `${PREFIX}-pending-drv`;
    await db.collection('users').doc(pending).set({
      role: 'DRIVER',
      verificationStatus: 'PENDING',
    });
    await expect(
      createJourney(pending, {
        journeyType: 'LOCAL',
        origin: { address: 'A', latitude: -25.62, longitude: 27.24 },
        destination: { address: 'B', latitude: -25.67, longitude: 27.242 },
        departureAt: Date.now() + 3 * 60 * 60 * 1000,
        totalSeats: 2,
        pricePerSeatZar: 25,
        publish: true,
      })
    ).rejects.toMatchObject({ status: 403, code: 'DRIVER_NOT_APPROVED' });
  });
});
