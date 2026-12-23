import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

async function seedEligibleFleetDriver(db: ReturnType<typeof createMemoryDb>) {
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
    clientRequestId: 'p4-invite',
  });
  await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
  const vehicle = await taxi.addVehicle(db, 'fleet-a', {
    registration: 'EGT400GP',
    capacity: 15,
    makeModel: 'Toyota Quantum',
    colour: 'White',
    year: '2019',
  });
  await taxi.submitVehicleDocuments(db, 'fleet-a', vehicle.vehicleId, {
    licenceDisc: true,
    roadworthy: true,
  });
  await taxi.pilotRecordVehicleInspection(db, 'fleet-a', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
  await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
  const sub = await taxi.acceptMembershipTerms(db, 'driver-a', 'INDEPENDENT');
  await taxi.recordExternalPayment(db, 'ops', sub.subscriptionId, 'P4-EFT');
  await taxi.setAvailability(db, 'driver-a', true);
  return { vehicle };
}

describe('phase 4 taxi local dispatch lifecycle', () => {
  it('passenger request → atomic accept → cash → board → depart → complete; duplicate accept safe', async () => {
    const db = createMemoryDb();
    const { vehicle } = await seedEligibleFleetDriver(db);
    const route = await taxi.pilotEnsureLocalRoute(db, 'driver-a', {
      origin: 'Boitekong',
      destination: 'Rustenburg Taxi Rank',
      farePerPassengerCents: 1500,
    });
    expect(route.status).toBe('APPROVED');
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const travelDate = tomorrow.toISOString().slice(0, 10);
    const departure = await taxi.publishDeparture(db, 'driver-a', {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate,
      departureTime: '18:30',
    });
    expect(departure.status).toBe('PUBLISHED');

    const unpaid = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
      clientRequestId: 'p4-1',
    });
    expect(unpaid.status).toBe('REQUESTED');
    expect(unpaid.totalFareCents).toBe(1500);

    await expect(passenger.acceptLocalRequest(db, 'driver-b', unpaid.bookingId)).rejects.toMatchObject({
      code: 'NOT_YOUR_REQUEST',
    });

    const accepted = await passenger.acceptLocalRequest(db, 'driver-a', unpaid.bookingId);
    expect(accepted.status).toBe('CONFIRMED');
    expect(accepted.reference).toBeTruthy();
    const replay = await passenger.acceptLocalRequest(db, 'driver-a', unpaid.bookingId);
    expect(replay.replayed).toBe(true);

    const declined = await passenger.createLocalRequest(db, 'passenger-b', {
      departureId: departure.departureId,
      passengerName: 'Busi',
      seatCount: 1,
    });
    const declinedResult = await passenger.declineLocalRequest(db, 'driver-a', declined.bookingId, 'Full for now');
    expect(declinedResult.status).toBe('DECLINED');

    const cash = await taxi.reportCash(db, 'driver-a', unpaid.bookingId, true);
    expect(cash.cashStatus).toBe('CASH_RECORDED_BY_DRIVER');
    const qr = JSON.parse(String(accepted.qrPayload));
    const boarded = await taxi.scanTicket(db, 'driver-a', unpaid.bookingId, qr.t);
    expect(boarded.status).toBe('BOARDED');

    const departed = await taxi.markDeparted(db, 'driver-a', departure.departureId);
    expect(departed.status).toBe('DEPARTED');
    const arrived = await taxi.markArrived(db, 'driver-a', departure.departureId);
    expect(arrived.status).toBe('COMPLETED');

    const mine = await taxi.myBookings(db, 'passenger-a');
    expect(mine.find((row) => row.bookingId === unpaid.bookingId)?.status).toBe('COMPLETED');
  });

  it('foreign passenger cannot see another booking in mine list', async () => {
    const db = createMemoryDb();
    const { vehicle } = await seedEligibleFleetDriver(db);
    const route = await taxi.pilotEnsureLocalRoute(db, 'driver-a', {});
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const departure = await taxi.publishDeparture(db, 'driver-a', {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: tomorrow,
      departureTime: '19:00',
    });
    const booking = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: departure.departureId,
      passengerName: 'Amina',
      seatCount: 1,
    });
    await passenger.acceptLocalRequest(db, 'driver-a', booking.bookingId);
    const mine = await taxi.myBookings(db, 'passenger-a');
    expect(mine.some((row) => row.bookingId === booking.bookingId)).toBe(true);
    const other = await taxi.myBookings(db, 'passenger-b');
    expect(other.some((row) => row.bookingId === booking.bookingId)).toBe(false);
  });
});
