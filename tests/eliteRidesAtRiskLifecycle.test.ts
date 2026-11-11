/**
 * Elite Rides T-2 / AT_RISK lifecycle regression.
 * Isolated er-atrisk-* records; controlled relative clock via departureAt / holdExpiresAt.
 */
import {
  ELITE_RIDES_CONFIG,
  acceptSeatBooking,
  cancelPassengerBooking,
  createJourney,
  markUnconfirmedJourneysAtRisk,
  reconfirmJourney,
  rejectSeatBooking,
  releaseExpiredSeatHolds,
  requestSeatBooking,
  runEliteRidesMaintenance,
  updateJourneyStatus,
} from '../src/services/driverJourneyService';
import { db } from '../src/config/firebase';

const PREFIX = `er-atrisk-${Date.now()}`;
const driver = `${PREFIX}-driver`;
const HOUR = 60 * 60 * 1000;

async function seedDriver() {
  await db.collection('users').doc(driver).set({
    role: 'DRIVER',
    verificationStatus: 'APPROVED',
    fullName: 'ER AtRisk Driver',
  });
}

async function seedPassenger(uid: string) {
  await db.collection('users').doc(uid).set({
    role: 'PASSENGER',
    accountStatus: 'ACTIVE',
    fullName: `Passenger ${uid}`,
  });
}

async function publish(seats: number, hoursFromNow: number) {
  return createJourney(driver, {
    journeyType: 'LOCAL',
    origin: { address: 'Boitekong', latitude: -25.6205, longitude: 27.24 },
    destination: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.242 },
    departureAt: Date.now() + hoursFromNow * HOUR,
    totalSeats: seats,
    pricePerSeatZar: 25,
    publish: true,
    paymentMethods: ['CASH'],
  });
}

async function readJourney(id: string) {
  return (await db.collection('driver_journeys').doc(id).get()).data()!;
}

async function readBooking(id: string) {
  return (await db.collection('journey_bookings').doc(id).get()).data()!;
}

describe('Elite Rides AT_RISK / T-2 lifecycle', () => {
  beforeAll(async () => {
    await seedDriver();
  });

  it('1) +1h SEAT_HELD survives maintenance and driver can still accept', async () => {
    const p = `${PREFIX}-p1`;
    await seedPassenger(p);
    const journey = await publish(1, 1);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    expect(hold.status).toBe('SEAT_HELD');

    const first = await markUnconfirmedJourneysAtRisk(40);
    expect(first.journeysMarked).toBeGreaterThanOrEqual(1);

    const bookingAfter = await readBooking(String(hold.bookingId));
    expect(bookingAfter.status).toBe('SEAT_HELD');
    const journeyAfter = await readJourney(journey.journeyId);
    expect(journeyAfter.atRisk).toBe(true);
    expect(journeyAfter.reconfirmedAt).toBeFalsy();

    const accepted = await acceptSeatBooking(driver, String(hold.bookingId));
    expect(accepted.status).toBe('CONFIRMED');
    const j2 = await readJourney(journey.journeyId);
    expect(j2.reconfirmedAt).toBeTruthy();
    expect(j2.atRisk).toBe(false);
    expect(Number(j2.availableSeats)).toBe(0);
  });

  it('2) repeated maintenance does not strand holds or re-mutate terminal bookings', async () => {
    const p = `${PREFIX}-p2`;
    await seedPassenger(p);
    const journey = await publish(1, 1);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });

    await markUnconfirmedJourneysAtRisk(40);
    await markUnconfirmedJourneysAtRisk(40);
    await runEliteRidesMaintenance();

    const booking = await readBooking(String(hold.bookingId));
    expect(booking.status).toBe('SEAT_HELD');
    const rejected = await rejectSeatBooking(driver, String(hold.bookingId));
    expect(rejected.status).toBe('REJECTED');

    const beforeInv = await readJourney(journey.journeyId);
    expect(Number(beforeInv.availableSeats)).toBe(1);

    await markUnconfirmedJourneysAtRisk(40);
    await runEliteRidesMaintenance();

    const after = await readBooking(String(hold.bookingId));
    expect(after.status).toBe('REJECTED');
    const inv = await readJourney(journey.journeyId);
    expect(Number(inv.availableSeats)).toBe(1);
  });

  it('3) driver accepts a valid pending booking outside T-2 as ACCEPTED', async () => {
    const p = `${PREFIX}-p3`;
    await seedPassenger(p);
    const journey = await publish(2, 3);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    const accepted = await acceptSeatBooking(driver, String(hold.bookingId));
    expect(accepted.status).toBe('ACCEPTED');
    const j = await readJourney(journey.journeyId);
    expect(Number(j.availableSeats)).toBe(1);
    expect(Number(j.heldSeats)).toBe(0);
  });

  it('4) driver rejects pending hold and inventory restores', async () => {
    const p = `${PREFIX}-p4`;
    await seedPassenger(p);
    const journey = await publish(2, 1);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    await markUnconfirmedJourneysAtRisk(40);
    expect((await readBooking(String(hold.bookingId))).status).toBe('SEAT_HELD');
    await rejectSeatBooking(driver, String(hold.bookingId));
    const j = await readJourney(journey.journeyId);
    expect(Number(j.availableSeats)).toBe(2);
    expect(j.status === 'BOOKING_OPEN' || j.status === 'CONFIRMED').toBe(true);
  });

  it('5) genuine AT_RISK (from ACCEPTED) recovers via reconfirm → CONFIRMED', async () => {
    const p = `${PREFIX}-p5`;
    await seedPassenger(p);
    const journey = await publish(1, 3);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    const accepted = await acceptSeatBooking(driver, String(hold.bookingId));
    expect(accepted.status).toBe('ACCEPTED');

    // Move departure into T-2 without reconfirm (controlled clock via stored departureAt).
    await db.collection('driver_journeys').doc(journey.journeyId).update({
      departureAt: Date.now() + 60 * 60 * 1000,
      updatedAt: Date.now(),
    });

    const marked = await markUnconfirmedJourneysAtRisk(40);
    expect(marked.bookingsMarked).toBeGreaterThanOrEqual(1);
    const atRisk = await readBooking(String(hold.bookingId));
    expect(atRisk.status).toBe('AT_RISK');
    expect(atRisk.atRiskFrom).toBe('ACCEPTED');

    // Accept must not apply to AT_RISK (driver already accepted).
    await expect(acceptSeatBooking(driver, String(hold.bookingId))).rejects.toMatchObject({
      status: 409,
    });

    const reconfirmed = await reconfirmJourney(driver, journey.journeyId);
    expect(reconfirmed.status).toBe('CONFIRMED');
    expect(reconfirmed.atRisk).toBe(false);
    expect(reconfirmed.reconfirmedAt).toBeTruthy();

    const booking = await readBooking(String(hold.bookingId));
    expect(booking.status).toBe('CONFIRMED');
  });

  it('6) reconfirm does not confirm SEAT_HELD without driver accept', async () => {
    const p = `${PREFIX}-p6`;
    await seedPassenger(p);
    const journey = await publish(1, 1);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    await markUnconfirmedJourneysAtRisk(40);
    await reconfirmJourney(driver, journey.journeyId);

    const booking = await readBooking(String(hold.bookingId));
    expect(booking.status).toBe('SEAT_HELD');

    const accepted = await acceptSeatBooking(driver, String(hold.bookingId));
    expect(accepted.status).toBe('CONFIRMED');
  });

  it('7) expired seat hold cannot be accepted', async () => {
    const p = `${PREFIX}-p7`;
    await seedPassenger(p);
    const journey = await publish(1, 3);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    await db.collection('journey_bookings').doc(String(hold.bookingId)).update({
      holdExpiresAt: Date.now() - 1000,
    });
    const released = await releaseExpiredSeatHolds(40);
    expect(released).toBeGreaterThanOrEqual(1);
    expect((await readBooking(String(hold.bookingId))).status).toBe('EXPIRED');
    await expect(acceptSeatBooking(driver, String(hold.bookingId))).rejects.toMatchObject({
      status: 409,
    });
    const j = await readJourney(journey.journeyId);
    expect(Number(j.availableSeats)).toBe(1);
  });

  it('8) passenger cancel vs accept race cannot double-restore inventory', async () => {
    const p = `${PREFIX}-p8`;
    await seedPassenger(p);
    const journey = await publish(1, 3);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    const cancelled = await cancelPassengerBooking(p, String(hold.bookingId), 'RACE');
    expect(cancelled.status).toBe('CANCELLED');
    await expect(acceptSeatBooking(driver, String(hold.bookingId))).rejects.toMatchObject({
      status: 409,
    });
    const j = await readJourney(journey.journeyId);
    expect(Number(j.availableSeats)).toBe(1);
  });

  it('9) journey cancel cascades; accept cannot revive booking', async () => {
    const p = `${PREFIX}-p9`;
    await seedPassenger(p);
    const journey = await publish(1, 1);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    await updateJourneyStatus(driver, journey.journeyId, 'CANCELLED');
    expect((await readBooking(String(hold.bookingId))).status).toBe('CANCELLED');
    await expect(acceptSeatBooking(driver, String(hold.bookingId))).rejects.toMatchObject({
      status: 409,
    });
  });

  it('10) multiple maintenance executions are idempotent for journey atRisk flag', async () => {
    const journey = await publish(2, 1);
    const a = await markUnconfirmedJourneysAtRisk(40);
    expect(a.journeysMarked).toBeGreaterThanOrEqual(1);
    const mid = await readJourney(journey.journeyId);
    expect(mid.atRisk).toBe(true);
    const atRiskSince = mid.atRiskSince;

    const b = await markUnconfirmedJourneysAtRisk(40);
    // Second pass should not re-mark (journeysMarked counts only new marks).
    expect(b.journeysMarked).toBe(0);
    const again = await readJourney(journey.journeyId);
    expect(again.atRisk).toBe(true);
    expect(again.atRiskSince).toBe(atRiskSince);
  });

  it('11) last-seat inventory remains correct across hold + maintenance + reject', async () => {
    const p1 = `${PREFIX}-p11a`;
    const p2 = `${PREFIX}-p11b`;
    await seedPassenger(p1);
    await seedPassenger(p2);
    const journey = await publish(1, 1);
    const hold = await requestSeatBooking(p1, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    await expect(
      requestSeatBooking(p2, { journeyId: journey.journeyId, seatsRequested: 1 })
    ).rejects.toMatchObject({ status: 409 });

    await markUnconfirmedJourneysAtRisk(40);
    expect((await readBooking(String(hold.bookingId))).status).toBe('SEAT_HELD');

    await rejectSeatBooking(driver, String(hold.bookingId));
    const j = await readJourney(journey.journeyId);
    expect(Number(j.availableSeats)).toBe(1);

    const hold2 = await requestSeatBooking(p2, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    expect(hold2.status).toBe('SEAT_HELD');
    expect(Number((await readJourney(journey.journeyId)).availableSeats)).toBe(0);
  });

  it('12) T-2 reconfirm for legitimate ACCEPTED bookings remains intact', async () => {
    const p = `${PREFIX}-p12`;
    await seedPassenger(p);
    const journey = await publish(1, 3);
    const hold = await requestSeatBooking(p, {
      journeyId: journey.journeyId,
      seatsRequested: 1,
    });
    expect((await acceptSeatBooking(driver, String(hold.bookingId))).status).toBe('ACCEPTED');

    await db.collection('driver_journeys').doc(journey.journeyId).update({
      departureAt: Date.now() + 90 * 60 * 1000,
    });
    await markUnconfirmedJourneysAtRisk(40);
    expect((await readBooking(String(hold.bookingId))).status).toBe('AT_RISK');

    await reconfirmJourney(driver, journey.journeyId);
    expect((await readBooking(String(hold.bookingId))).status).toBe('CONFIRMED');
    const j = await readJourney(journey.journeyId);
    expect(j.status).toBe('CONFIRMED');
    expect(j.atRisk).toBe(false);
    expect(j.reconfirmedAt).toBeTruthy();
  });
});
