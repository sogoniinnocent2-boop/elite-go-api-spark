import { createMemoryDb } from '../src/taxi/db';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';
import { assertPassengerCanCancel, CANCEL_CLOSE_MS } from '../src/taxi/domain';
import * as taxi from '../src/taxi/engine';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function sastWallClock(ms: number) {
  const shifted = new Date(ms + 2 * 60 * 60 * 1000);
  return {
    travelDate: shifted.toISOString().slice(0, 10),
    departureTime: shifted.toISOString().slice(11, 16),
  };
}

async function seedLocalDeparture(db = createMemoryDb(), capacity = 2) {
  const { vehicleId: localVehicleId } = await seedCompliantTaxiOperator(db, 'driver-1', { services: ['LOCAL'], fullName: 'Local Driver' });
  await db.set(COL.departures, 'dep_local', {
    departureId: 'dep_local',
    serviceType: 'LOCAL',
    status: 'PUBLISHED',
    operatorUid: 'driver-1',
    vehicleId: localVehicleId,
    operatorName: 'Local Driver',
    driverVerified: true,
    vehicleLabel: 'Toyota Quantum',
    vehicleRegistration: 'LOC123GP',
    origin: 'Boitekong',
    destination: 'Rustenburg Taxi Rank',
    farePerPassengerCents: 1500,
    departureTime: '07:30',
    travelDate: TRAVEL_DATE,
    acceptedSeatCount: 0,
    seats: Array.from({ length: capacity }, (_, index) => ({
      number: String(index + 1),
      row: 1,
      status: 'AVAILABLE',
    })),
  });
  return db;
}

async function seedLdOneSeat(db = createMemoryDb()) {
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
  await taxi.recordInspection(db, admin, { vehicleId: vehicle.vehicleId, outcome: 'PASS', defects: [] });
  const sub = await taxi.acceptMembershipTerms(db, driver, 'INDEPENDENT');
  await taxi.recordExternalPayment(db, admin, sub.subscriptionId, 'EFT-CONC-1');
  const route = await taxi.pilotEnsureLdRoute(db, driver, {
    origin: 'Rustenburg',
    destination: 'Johannesburg',
    stops: ['Brits'],
  });
  const departure = await taxi.publishDeparture(db, driver, {
    routeId: route.routeId,
    vehicleId: vehicle.vehicleId,
    travelDate: TRAVEL_DATE,
    departureTime: '06:00',
    estimatedArrivalTime: '08:30',
  });
  return { db, driver, departure, vehicle, route };
}

describe('taxi concurrency and booking races', () => {
  it('last local seat: concurrent accepts — exactly one wins', async () => {
    const db = await seedLocalDeparture(createMemoryDb(), 1);
    const a = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Amina',
    });
    const b = await passenger.createLocalRequest(db, 'passenger-b', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Bongani',
    });
    const results = await Promise.allSettled([
      passenger.acceptLocalRequest(db, 'driver-1', a.bookingId),
      passenger.acceptLocalRequest(db, 'driver-1', b.bookingId),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0].value.status).toBe('CONFIRMED');
    expect(['CAPACITY', 'TAXI_FULL']).toContain(rejected[0].reason.code);
    const dep = await db.get(COL.departures, 'dep_local');
    expect(dep!.acceptedSeatCount).toBe(1);
    expect(dep!.seats.filter((s: any) => s.status === 'BOOKED')).toHaveLength(1);
  });

  it('last LD seat: concurrent holds on same seat — exactly one wins', async () => {
    const { db, departure } = await seedLdOneSeat();
    const results = await Promise.allSettled([
      taxi.holdDepartureSeats(db, 'passenger-a', departure.departureId, ['1'], [{ fullName: 'Amina' }]),
      taxi.holdDepartureSeats(db, 'passenger-b', departure.departureId, ['1'], [{ fullName: 'Bongani' }]),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0].value.status).toBe('SEATS_HELD');
    expect(rejected[0].reason).toMatchObject({ code: 'SEAT_UNAVAILABLE' });
  });

  it('duplicate clientRequestId is idempotent for local request and LD hold', async () => {
    const db = await seedLocalDeparture();
    const first = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Amina',
      clientRequestId: 'local-idem-1',
    });
    const replay = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_local',
      seatCount: 1,
      passengerName: 'Amina',
      clientRequestId: 'local-idem-1',
    });
    expect(replay.bookingId).toBe(first.bookingId);
    expect(replay.replayed).toBe(true);

    const { db: ldDb, departure } = await seedLdOneSeat();
    const hold = await taxi.holdDepartureSeats(
      ldDb,
      'passenger-a',
      departure.departureId,
      ['1'],
      [{ fullName: 'Amina' }],
      'ld-idem-1'
    );
    const holdReplay = await taxi.holdDepartureSeats(
      ldDb,
      'passenger-a',
      departure.departureId,
      ['1'],
      [{ fullName: 'Amina' }],
      'ld-idem-1'
    );
    expect(holdReplay.bookingId).toBe(hold.bookingId);
    expect(holdReplay.replayed).toBe(true);
  });

  it('double QR scan rejects with ALREADY_BOARDED; forged and wrong-trip tokens rejected', async () => {
    const { db, driver, departure } = await seedLdOneSeat();
    const holdA = await taxi.holdDepartureSeats(db, 'passenger-a', departure.departureId, ['1'], [{ fullName: 'Amina' }]);
    const holdB = await taxi.holdDepartureSeats(db, 'passenger-b', departure.departureId, ['2'], [{ fullName: 'Bongani' }]);
    await taxi.confirmBooking(db, 'passenger-a', holdA.bookingId);
    await taxi.confirmBooking(db, 'passenger-b', holdB.bookingId);
    const acceptedA = await taxi.acceptHeldBooking(db, driver, holdA.bookingId);
    const acceptedB = await taxi.acceptHeldBooking(db, driver, holdB.bookingId);
    const tokenA = JSON.parse(String(acceptedA.qrPayload)).t;
    const tokenB = JSON.parse(String(acceptedB.qrPayload)).t;

    await taxi.reportCash(db, driver, holdA.bookingId, true);
    await taxi.reportCash(db, driver, holdB.bookingId, true);

    const boarded = await taxi.scanTicket(db, driver, holdA.bookingId, tokenA);
    expect(boarded.status).toBe('BOARDED');
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, tokenA)).rejects.toMatchObject({
      code: 'ALREADY_BOARDED',
    });
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, 'forged-token')).rejects.toMatchObject({
      code: 'INVALID_TICKET',
    });
    // Token from trip B must not board trip A (and vice versa).
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, tokenB)).rejects.toMatchObject({
      code: 'INVALID_TICKET',
    });
    await expect(taxi.scanTicket(db, driver, holdB.bookingId, tokenA)).rejects.toMatchObject({
      code: 'INVALID_TICKET',
    });
  });

  it('cancel then rebook race: released seat can be held by another passenger; cancel closed near departure', async () => {
    const { db, driver, departure } = await seedLdOneSeat();
    const hold = await taxi.holdDepartureSeats(db, 'passenger-a', departure.departureId, ['1'], [{ fullName: 'Amina' }]);
    await taxi.confirmBooking(db, 'passenger-a', hold.bookingId);
    await taxi.acceptHeldBooking(db, driver, hold.bookingId);

    const cancelled = await taxi.cancelBooking(db, 'passenger-a', hold.bookingId, { reason: 'Changed plans' });
    expect(cancelled.status).toBe('CANCELLED');

    const results = await Promise.allSettled([
      taxi.holdDepartureSeats(db, 'passenger-b', departure.departureId, ['1'], [{ fullName: 'Bongani' }], 'rebook-b'),
      taxi.holdDepartureSeats(db, 'passenger-c', departure.departureId, ['1'], [{ fullName: 'Carla' }], 'rebook-c'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const soon = sastWallClock(Date.now() + 10 * 60 * 1000);
    expect(() =>
      assertPassengerCanCancel(
        { travelDate: soon.travelDate, departureTime: soon.departureTime, status: 'PUBLISHED' },
        { status: 'CONFIRMED' },
        Date.now()
      )
    ).toThrow(/15 minutes|CANCEL_CLOSED/i);
    expect(CANCEL_CLOSE_MS).toBe(15 * 60 * 1000);
  });

  it('local multi-seat request books multiple seats on accept', async () => {
    const db = await seedLocalDeparture(createMemoryDb(), 4);
    const created = await passenger.createLocalRequest(db, 'passenger-a', {
      departureId: 'dep_local',
      seatCount: 3,
      passengerName: 'Family Trip',
      clientRequestId: 'multi-1',
    });
    expect(created.seatCount).toBe(3);
    const accepted = await passenger.acceptLocalRequest(db, 'driver-1', created.bookingId);
    expect(accepted.status).toBe('CONFIRMED');
    const dep = await db.get(COL.departures, 'dep_local');
    expect(dep!.acceptedSeatCount).toBe(3);
    expect(dep!.seats.filter((s: any) => s.status === 'BOOKED')).toHaveLength(3);
  });
});
