import { createHash } from 'crypto';
import { createMemoryDb } from '../src/taxi/db';
import {
  cashLabel,
  isAuditedBoardingException,
  isElectronicPaymentLabel,
} from '../src/taxi/domain';
import { COL } from '../src/taxi/engine';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';
import * as taxi from '../src/taxi/engine';
import { recordBoardingException } from '../src/taxi/journey';
import * as passenger from '../src/taxi/passengerServices';

/** SAST wall clock (UTC+2, no daylight saving), truncated to the minute. */
function sastWallClock(ms: number) {
  const shifted = new Date(ms + 2 * 60 * 60 * 1000);
  return {
    travelDate: shifted.toISOString().slice(0, 10),
    departureTime: shifted.toISOString().slice(11, 16),
  };
}

function seats(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    number: String(index + 1),
    row: 1,
    status: 'AVAILABLE',
  }));
}

async function seedDeparture(
  db: ReturnType<typeof createMemoryDb>,
  departureId: string,
  serviceType: 'LOCAL' | 'LONG_DISTANCE',
  when: { travelDate: string; departureTime: string },
  capacity = 2
) {
  await db.set(COL.departures, departureId, {
    departureId,
    serviceType,
    status: 'PUBLISHED',
    operatorUid: 'driver-1',
    operatorName: 'Thabo Mokoena',
    driverVerified: true,
    vehicleLabel: 'Toyota Quantum',
    vehicleRegistration: 'ABC123GP',
    origin: 'Rustenburg',
    destination: 'Johannesburg',
    farePerPassengerCents: 25000,
    currency: 'ZAR',
    ...when,
    acceptedSeatCount: 0,
    seats: seats(capacity),
  });
}

describe('taxi seat-booking matrix', () => {
  it('keeps seat fares cash-only even if the client asks for a card', async () => {
    const db = createMemoryDb();
    const when = sastWallClock(Date.now() + 40 * 60 * 1000);
    await seedDeparture(db, 'dep_cash', 'LOCAL', when, 2);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_cash',
      passengerName: 'Amina',
      seatCount: 1,
      paymentMethod: 'CARD',
      paymentStatus: 'PAID',
    });
    expect(created.cashStatus).toBe('FARE_DUE');
    expect(isElectronicPaymentLabel(created.cashLabel)).toBe(false);
    expect(created.cashLabel.toLowerCase()).not.toContain('paid');
    const stored = await db.get(COL.bookings, created.bookingId);
    expect(stored!.paymentMethod).toBe('CASH');
    expect(stored!.paymentStatus).toBe('UNPAID_CASH_TO_DRIVER');

    await seedDeparture(db, 'dep_ld_cash', 'LONG_DISTANCE', when, 2);
    const hold = await taxi.holdDepartureSeats(db, 'passenger-b', 'dep_ld_cash', ['1'], [{ fullName: 'Bongani' }]);
    expect(hold.cashLabel).toBe(cashLabel('CASH_AWAITING'));
    expect(isElectronicPaymentLabel(hold.cashLabel)).toBe(false);
    const ld = await db.get(COL.bookings, hold.bookingId);
    expect(ld!.cashStatus).toBe('CASH_AWAITING');
    expect(ld!.paymentMethod).toBeUndefined();
  });

  it('blocks boarding until cash is recorded, unless an audited exception is stored', async () => {
    const db = createMemoryDb();
    const token = 'secret-token';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const { vehicleId: boardVehicle } = await seedCompliantTaxiOperator(db, 'driver-1', { services: ['LONG_DISTANCE'] });
    await db.set(COL.departures, 'dep_board', {
      vehicleId: boardVehicle,
      serviceType: 'LONG_DISTANCE',
      departureId: 'dep_board',
      operatorUid: 'driver-1',
      status: 'PUBLISHED',
      origin: 'Rustenburg',
      destination: 'Johannesburg',
    });
    await db.set(COL.bookings, 'bkg_board', {
      bookingId: 'bkg_board',
      departureId: 'dep_board',
      passengerUid: 'passenger-a',
      operatorUid: 'driver-1',
      tokenHash,
      status: 'AWAITING_CASH_AT_BOARDING',
      cashStatus: 'CASH_AWAITING',
      origin: 'Rustenburg',
      destination: 'Johannesburg',
    });

    await expect(taxi.scanTicket(db, 'driver-1', 'bkg_board', token)).rejects.toMatchObject({ code: 'CASH_OUTSTANDING' });

    const booking = await db.get(COL.bookings, 'bkg_board');
    if (!booking) throw new Error('missing booking');
    booking.boardingException = { authorised: true };
    await db.set(COL.bookings, 'bkg_board', booking);
    expect(isAuditedBoardingException(booking!.boardingException)).toBe(false);
    await expect(taxi.scanTicket(db, 'driver-1', 'bkg_board', token)).rejects.toMatchObject({ code: 'CASH_OUTSTANDING' });

    await expect(recordBoardingException(db, 'ops-1', 'bkg_board', 'short')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    const recorded = await recordBoardingException(db, 'ops-1', 'bkg_board', 'Rank marshal authorised boarding before the cash receipt');
    expect(isAuditedBoardingException(recorded.boardingException)).toBe(true);
    expect(recorded.note).toMatch(/does not mark the cash as received/i);
    const after = await db.get(COL.bookings, 'bkg_board');
    expect(after!.cashStatus).toBe('CASH_AWAITING');
    const logs = await db.list(COL.audit);
    expect(logs.some((row) => row.data.action === 'BOARDING_EXCEPTION' && row.data.actorUid === 'ops-1' && row.data.details.bookingId === 'bkg_board')).toBe(true);

    const boarded = await taxi.scanTicket(db, 'driver-1', 'bkg_board', token);
    expect(boarded.status).toBe('BOARDED');
    expect(boarded.boardingReceipt.cashStatus).toBe('CASH_AWAITING');
    expect(boarded.boardingReceipt.independentlyVerified).toBe(false);
    expect(isElectronicPaymentLabel(boarded.boardingReceipt.cashLabel)).toBe(false);
  });

  it('closes new bookings 10 minutes before departure and still allows an earlier request', async () => {
    const db = createMemoryDb();
    await seedDeparture(db, 'dep_closed', 'LONG_DISTANCE', sastWallClock(Date.now() + 4 * 60 * 1000), 2);
    await seedDeparture(db, 'dep_local_closed', 'LOCAL', sastWallClock(Date.now() + 4 * 60 * 1000), 2);
    await expect(
      taxi.holdDepartureSeats(db, 'passenger-a', 'dep_closed', ['1'], [{ fullName: 'Amina' }])
    ).rejects.toMatchObject({ code: 'REQUESTS_CLOSED' });
    await expect(
      passenger.createLocalRequest(db, 'passenger-a', {
        departureId: 'dep_local_closed',
        passengerName: 'Amina',
        seatCount: 1,
      })
    ).rejects.toMatchObject({ code: 'REQUESTS_CLOSED' });

    await seedDeparture(db, 'dep_open', 'LONG_DISTANCE', sastWallClock(Date.now() + 40 * 60 * 1000), 2);
    const hold = await taxi.holdDepartureSeats(db, 'passenger-a', 'dep_open', ['1'], [{ fullName: 'Amina' }]);
    expect(hold.status).toBe('SEATS_HELD');
  });

  it('closes passenger cancellation 15 minutes before departure and frees the seat before that', async () => {
    const db = createMemoryDb();
    const closedWhen = sastWallClock(Date.now() + 12 * 60 * 1000);
    await seedDeparture(db, 'dep_cancel_closed', 'LONG_DISTANCE', closedWhen, 2);
    await db.set(COL.bookings, 'bkg_late', {
      bookingId: 'bkg_late',
      departureId: 'dep_cancel_closed',
      passengerUid: 'passenger-a',
      operatorUid: 'driver-1',
      serviceType: 'LONG_DISTANCE',
      status: 'AWAITING_CASH_AT_BOARDING',
      cashStatus: 'CASH_AWAITING',
      seatNumbers: ['1'],
    });
    const dep = await db.get(COL.departures, 'dep_cancel_closed');
    if (!dep) throw new Error('missing departure');
    dep.seats = dep.seats.map((seat: { number: string }) =>
      seat.number === '1' ? { ...seat, status: 'BOOKED', bookingId: 'bkg_late' } : seat
    );
    await db.set(COL.departures, 'dep_cancel_closed', dep);
    await expect(taxi.cancelBooking(db, 'passenger-a', 'bkg_late', { reason: 'Too late' })).rejects.toMatchObject({
      code: 'CANCEL_CLOSED',
    });
    const stillHeld = await db.get(COL.departures, 'dep_cancel_closed');
    expect(stillHeld!.seats.find((seat: { number: string }) => seat.number === '1').status).toBe('BOOKED');

    await seedDeparture(db, 'dep_cancel_open', 'LONG_DISTANCE', sastWallClock(Date.now() + 40 * 60 * 1000), 1);
    const hold = await taxi.holdDepartureSeats(db, 'passenger-a', 'dep_cancel_open', ['1'], [{ fullName: 'Amina' }]);
    const cancelled = await taxi.cancelBooking(db, 'passenger-a', hold.bookingId, { reason: 'Changed plans' });
    expect(cancelled.status).toBe('CANCELLED');
    const freed = await db.get(COL.departures, 'dep_cancel_open');
    expect(freed!.seats[0].status).toBe('AVAILABLE');
    expect(freed!.seats[0].bookingId).toBeNull();
    expect(freed!.seats[0].holdBookingId).toBeNull();
    const rebooked = await taxi.holdDepartureSeats(db, 'passenger-b', 'dep_cancel_open', ['1'], [{ fullName: 'Bongani' }]);
    expect(rebooked.status).toBe('SEATS_HELD');
  });

  it('refuses a request that would exceed capacity and a second hold of the same seat', async () => {
    const db = createMemoryDb();
    const when = sastWallClock(Date.now() + 40 * 60 * 1000);
    await seedDeparture(db, 'dep_cap', 'LOCAL', when, 2);
    await expect(
      passenger.createLocalRequest(db, 'passenger-a', {
        departureId: 'dep_cap',
        passengerName: 'Amina',
        seatCount: 3,
      })
    ).rejects.toMatchObject({ code: 'CAPACITY' });
    const dep = await db.get(COL.departures, 'dep_cap');
    expect(dep!.seats.every((seat: { status: string }) => seat.status === 'AVAILABLE')).toBe(true);
    expect(Number(dep!.acceptedSeatCount || 0)).toBe(0);

    await seedDeparture(db, 'dep_seat', 'LONG_DISTANCE', when, 2);
    await taxi.holdDepartureSeats(db, 'passenger-a', 'dep_seat', ['1'], [{ fullName: 'Amina' }]);
    await expect(
      taxi.holdDepartureSeats(db, 'passenger-b', 'dep_seat', ['1'], [{ fullName: 'Bongani' }])
    ).rejects.toMatchObject({ code: 'SEAT_UNAVAILABLE' });
    const other = await taxi.holdDepartureSeats(db, 'passenger-b', 'dep_seat', ['2'], [{ fullName: 'Bongani' }]);
    expect(other.status).toBe('SEATS_HELD');
    await expect(
      taxi.holdDepartureSeats(db, 'passenger-c', 'dep_seat', ['2'], [{ fullName: 'Carla' }])
    ).rejects.toMatchObject({ code: 'TAXI_FULL' });
    const held = await db.get(COL.departures, 'dep_seat');
    expect(held!.seats.filter((seat: { status: string }) => seat.status === 'TEMPORARILY_HELD')).toHaveLength(2);
  });
});
