import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

async function seedDriverWithDeparture(db: ReturnType<typeof createMemoryDb>) {
  await taxi.registerOperator(db, 'fleet-a', {
    accountKind: 'FLEET_OWNER',
    fullName: 'Fleet A',
    businessName: 'Fleet A',
    companyRegistration: 'K1',
    phone: '0710000001',
    email: 'fleet-a@example.com',
    saIdNumber: '8505055002083',
    servicesRequested: ['LOCAL'],
    ...EXPLICIT_TAXI_CONSENT,
  });
  await taxi.reviewOperator(db, 'admin', 'fleet-a', {
    documents: { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' },
    servicesApproved: ['LOCAL'],
  });
  await taxi.registerOperator(db, 'driver-a', {
    accountKind: 'INDEPENDENT_DRIVER',
    fullName: 'Driver A',
    phone: '0730000001',
    email: 'driver-a@example.com',
    saIdNumber: '8001015009087',
    dateOfBirth: '1980-01-01',
    licenceNumber: 'L1',
    licenceCode: 'C1',
    licenceExpiry: '2028-01-01',
    prdpNumber: 'P1',
    prdpCategory: 'P',
    prdpExpiry: '2028-01-01',
    servicesRequested: ['LOCAL'],
    ...EXPLICIT_TAXI_CONSENT,
  });
  await taxi.reviewOperator(db, 'admin', 'driver-a', {
    documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
    servicesApproved: ['LOCAL'],
  });
  const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
    email: 'driver-a@example.com',
    servicesRequested: ['LOCAL'],
    clientRequestId: 'pc-invite',
  });
  await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
  const vehicle = await taxi.addVehicle(db, 'fleet-a', {
    registration: 'EGTCANCEL',
    capacity: 15,
    makeModel: 'Toyota Quantum',
    colour: 'White',
    year: '2019',
  });
  await taxi.submitVehicleDocuments(db, 'fleet-a', vehicle.vehicleId, { licenceDisc: true, roadworthy: true });
  await taxi.pilotRecordVehicleInspection(db, 'fleet-a', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
  await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
  const sub = await taxi.acceptMembershipTerms(db, 'driver-a', 'INDEPENDENT');
  await taxi.recordExternalPayment(db, 'ops', sub.subscriptionId, 'PC-EFT');
  await taxi.setAvailability(db, 'driver-a', true);
  const route = await taxi.pilotEnsureLocalRoute(db, 'driver-a', {
    origin: 'Boitekong',
    destination: 'Rustenburg Taxi Rank',
    farePerPassengerCents: 1500,
  });
  const travelDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const departure = await taxi.publishDeparture(db, 'driver-a', {
    routeId: route.routeId,
    vehicleId: vehicle.vehicleId,
    travelDate,
    departureTime: '21:00',
  });
  return { vehicle, departure };
}

describe('phase C cancellation and offer inbox', () => {
  it('passenger can cancel REQUESTED booking; driver cannot accept afterwards; duplicate cancel is idempotent', async () => {
    const db = createMemoryDb();
    const { departure } = await seedDriverWithDeparture(db);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
    });
    expect(created.status).toBe('REQUESTED');
    const inboxBefore = await passenger.driverInbox(db, 'driver-a');
    expect(inboxBefore.local.some((row: any) => row.bookingId === created.bookingId)).toBe(true);

    const cancelled = await taxi.cancelBooking(db, 'passenger-a', created.bookingId, { reason: 'Changed plans' });
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.replayed).toBe(false);

    const again = await taxi.cancelBooking(db, 'passenger-a', created.bookingId, { reason: 'Changed plans' });
    expect(again.replayed).toBe(true);

    await expect(passenger.acceptLocalRequest(db, 'driver-a', created.bookingId)).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    const inboxAfter = await passenger.driverInbox(db, 'driver-a');
    expect(inboxAfter.local.some((row: any) => row.bookingId === created.bookingId)).toBe(false);

    const mine = await taxi.myBookings(db, 'passenger-a');
    expect(mine.find((row) => row.bookingId === created.bookingId)?.status).toBe('CANCELLED');
  });

  it('passenger can cancel CONFIRMED booking and seats are released; payment not marked refunded', async () => {
    const db = createMemoryDb();
    const { departure } = await seedDriverWithDeparture(db);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
    });
    const accepted = await passenger.acceptLocalRequest(db, 'driver-a', created.bookingId);
    expect(accepted.status).toBe('CONFIRMED');
    const cancelled = await taxi.cancelBooking(db, 'passenger-a', created.bookingId, { reason: 'No longer travelling' });
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.refund).toMatch(/No in-app refund/i);
    const dep = await db.get(taxi.COL.departures, departure.departureId);
    expect(dep).toBeTruthy();
    expect(Number(dep!.acceptedSeatCount || 0)).toBe(0);
    expect((dep!.seats || []).every((seat: any) => seat.status === 'AVAILABLE' || seat.bookingId !== created.bookingId)).toBe(true);
  });

  it('driver decline removes offer; foreign passenger cannot cancel', async () => {
    const db = createMemoryDb();
    const { departure } = await seedDriverWithDeparture(db);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
    });
    await expect(taxi.cancelBooking(db, 'passenger-b', created.bookingId)).rejects.toMatchObject({
      code: 'BOOKING_NOT_FOUND',
    });
    const declined = await passenger.declineLocalRequest(db, 'driver-a', created.bookingId, 'Cannot cover');
    expect(declined.status).toBe('DECLINED');
    const inbox = await passenger.driverInbox(db, 'driver-a');
    expect(inbox.local.some((row: any) => row.bookingId === created.bookingId)).toBe(false);
  });

  it('inbox shows new request for online driver after passenger books', async () => {
    const db = createMemoryDb();
    const { departure } = await seedDriverWithDeparture(db);
    const empty = await passenger.driverInbox(db, 'driver-a');
    expect(empty.local).toHaveLength(0);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
      clientRequestId: 'offer-refresh-1',
    });
    const inbox = await passenger.driverInbox(db, 'driver-a');
    expect(inbox.local).toHaveLength(1);
    expect(inbox.local[0].bookingId).toBe(created.bookingId);
    expect(inbox.local[0].status).toBe('REQUESTED');
  });
});
