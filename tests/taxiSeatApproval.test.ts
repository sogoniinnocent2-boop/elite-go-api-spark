import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function seedLongDistance(db = createMemoryDb()) {
  const admin = 'admin-1';
  const driver = 'driver-1';
  await taxi.registerOperator(db, driver, {
    fullName: 'Thabo Mokoena',
    phone: '0710000000',
    email: 'thabo@example.com',
    saIdNumber: '8001015009087',
    servicesRequested: 'LONG_DISTANCE',
    licenceNumber: 'L1',
    prdpNumber: 'P1',
    licenceExpiry: '2099-12-31',
    prdpExpiry: '2099-12-31',
    operatingLicenceNumber: 'OL1',
    declarationAccepted: true,
    isTermsAccepted: true,
    isPrivacyAcknowledged: true,
    termsVersion: '1.0',
    privacyVersion: '1.0',
  });
  await taxi.reviewOperator(db, admin, driver, {
    documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
    servicesApproved: ['LONG_DISTANCE'],
  });
  const vehicle = await taxi.addVehicle(db, driver, {
    registration: 'ABC123GP', year: '2019',
    capacity: 15,
    makeModel: 'Toyota Quantum',
    serviceType: 'LONG_DISTANCE',
  });
  await taxi.recordInspection(db, admin, {
    vehicleId: vehicle.vehicleId,
    outcome: 'PASS',
    defects: [],
  });
  const sub = await taxi.acceptMembershipTerms(db, driver, 'INDEPENDENT');
  await taxi.recordExternalPayment(db, admin, sub.subscriptionId, 'EFT-SEAT-1');
  const route = await taxi.publishRoute(db, admin, {
    origin: 'Rustenburg',
    destination: 'Johannesburg',
    serviceType: 'LONG_DISTANCE',
    farePerPassengerCents: 25000,
    reservationsEnabled: true,
  });
  const departure = await taxi.publishDeparture(db, driver, {
    routeId: route.routeId,
    vehicleId: vehicle.vehicleId,
    travelDate: TRAVEL_DATE,
    departureTime: '06:00',
    estimatedArrivalTime: '08:30',
  });
  return { db, admin, driver, departure, route };
}

describe('Elite Taxi seat booking approval', () => {
  it('LD hold → submit → accept → cash → board; passenger confirm does not mint QR', async () => {
    const { db, driver, departure } = await seedLongDistance();
    const passengerA = 'passenger-a';

    const hold = await taxi.holdDepartureSeats(db, passengerA, departure.departureId, ['2'], [
      { fullName: 'Amina Naidoo', phone: '0720000000' },
    ]);
    expect(hold.status).toBe('SEATS_HELD');

    const submitted = await taxi.confirmBooking(db, passengerA, hold.bookingId, { luggageCount: 1 });
    expect(submitted.status).toBe('PENDING_APPROVAL');
    expect(submitted.qrPayload).toBeNull();
    expect(submitted.reference).toBeNull();

    const inbox = await passenger.driverInbox(db, driver);
    expect(inbox.pendingApproval.some((row: any) => row.bookingId === hold.bookingId)).toBe(true);

    await expect(taxi.scanTicket(db, driver, hold.bookingId, 'no-token')).rejects.toMatchObject({
      code: 'INVALID_TICKET',
    });

    const accepted = await taxi.acceptHeldBooking(db, driver, hold.bookingId);
    expect(accepted.status).toBe('AWAITING_CASH_AT_BOARDING');
    expect(accepted.reference).toBeTruthy();
    expect(accepted.qrPayload).toContain(hold.bookingId);
    const replay = await taxi.acceptHeldBooking(db, driver, hold.bookingId);
    expect(replay.replayed).toBe(true);
    expect(replay.qrPayload).toBeTruthy();

    const dep = await db.get(COL.departures, departure.departureId);
    expect(dep!.seats.find((s: any) => s.number === '2')?.status).toBe('BOOKED');

    const token = JSON.parse(String(accepted.qrPayload)).t;
    await expect(taxi.scanTicket(db, driver, hold.bookingId, token)).rejects.toMatchObject({ code: 'CASH_OUTSTANDING' });
    await taxi.reportCash(db, driver, hold.bookingId, true);
    const boarded = await taxi.scanTicket(db, driver, hold.bookingId, token);
    expect(boarded.status).toBe('BOARDED');
  });

  it('rejects illegal self-confirm ticket mint (passenger cannot jump to cash/QR)', async () => {
    const { db, departure } = await seedLongDistance();
    const hold = await taxi.holdDepartureSeats(db, 'passenger-a', departure.departureId, ['3'], [
      { fullName: 'Self Confirmer' },
    ]);
    const submitted = await taxi.confirmBooking(db, 'passenger-a', hold.bookingId);
    expect(submitted.status).toBe('PENDING_APPROVAL');
    expect(submitted.qrPayload).toBeNull();

    await expect(taxi.acceptHeldBooking(db, 'passenger-a', hold.bookingId)).rejects.toMatchObject({
      code: 'NOT_YOUR_BOOKING',
    });

    const booking = await db.get(COL.bookings, hold.bookingId);
    expect(booking!.status).toBe('PENDING_APPROVAL');
    expect(booking!.ticketToken).toBeFalsy();
    expect(booking!.tokenHash).toBeFalsy();
  });

  it('driver decline releases seat holds and removes inbox item', async () => {
    const { db, driver, departure } = await seedLongDistance();
    const hold = await taxi.holdDepartureSeats(db, 'passenger-a', departure.departureId, ['4'], [
      { fullName: 'Declined Rider' },
    ]);
    await taxi.confirmBooking(db, 'passenger-a', hold.bookingId);
    const declined = await taxi.declineHeldBooking(db, driver, hold.bookingId, 'Full load already');
    expect(declined.status).toBe('DECLINED');
    const dep = await db.get(COL.departures, departure.departureId);
    expect(dep!.seats.find((s: any) => s.number === '4')?.status).toBe('AVAILABLE');
    const inbox = await passenger.driverInbox(db, driver);
    expect(inbox.pendingApproval.some((row: any) => row.bookingId === hold.bookingId)).toBe(false);
  });

  it('searchDepartures matches origin/destination as case-insensitive contains', async () => {
    const { db } = await seedLongDistance();
    const partial = await taxi.searchDepartures(db, {
      origin: 'rusten',
      destination: 'johan',
      travelDate: TRAVEL_DATE,
      passengers: 1,
      serviceType: 'LONG_DISTANCE',
    });
    expect(partial.departures).toHaveLength(1);
    expect(partial.departures[0].origin).toBe('Rustenburg');
    expect(partial.departures[0].destination).toBe('Johannesburg');

    const exact = await taxi.searchDepartures(db, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      travelDate: TRAVEL_DATE,
      passengers: 1,
    });
    expect(exact.departures).toHaveLength(1);

    const miss = await taxi.searchDepartures(db, {
      origin: 'Cape Town',
      destination: 'Johannesburg',
      travelDate: TRAVEL_DATE,
      passengers: 1,
    });
    expect(miss.departures).toHaveLength(0);
  });
});
