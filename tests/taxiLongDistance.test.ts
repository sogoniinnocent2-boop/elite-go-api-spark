import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const RETURN_DATE = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function seedLdOperator(db = createMemoryDb()) {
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
    registration: 'LD999GP', year: '2019',
    capacity: 15,
    makeModel: 'Toyota Quantum',
    serviceType: 'LONG_DISTANCE',
  });
  await taxi.recordInspection(db, admin, { vehicleId: vehicle.vehicleId, outcome: 'PASS', defects: [] });
  const sub = await taxi.acceptMembershipTerms(db, driver, 'INDEPENDENT');
  await taxi.recordExternalPayment(db, admin, sub.subscriptionId, 'EFT-LD-1');
  return { db, admin, driver, vehicle };
}

describe('taxi long distance complete journey', () => {
  it('pilot ensure-ld-route seeds LONG_DISTANCE with stops; publishDeparture inherits/overrides stops', async () => {
    const { db, driver, vehicle } = await seedLdOperator();
    const route = await taxi.pilotEnsureLdRoute(db, driver, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      stops: ['Brits', 'Pretoria'],
      luggageAllowance: 'One medium bag',
    });
    expect(route.serviceType).toBe('LONG_DISTANCE');
    expect(route.stops).toEqual(['Brits', 'Pretoria']);
    expect(route.reservationsEnabled).toBe(true);
    const replay = await taxi.pilotEnsureLdRoute(db, driver, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
    });
    expect(replay.routeId).toBe(route.routeId);
    expect(replay.replayed).toBe(true);

    const departure = await taxi.publishDeparture(db, driver, {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '06:00',
      estimatedArrivalTime: '09:00',
      luggageAllowance: 'Two bags max',
    });
    expect(departure.serviceType).toBe('LONG_DISTANCE');
    expect(departure.stops).toEqual(['Brits', 'Pretoria']);
    expect(departure.luggageAllowance).toBe('Two bags max');

    const withOverride = await taxi.publishDeparture(db, driver, {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '14:00',
      stops: ['Hartbeespoort'],
    });
    expect(withOverride.stops).toEqual(['Hartbeespoort']);

    const search = await taxi.searchDepartures(db, {
      origin: 'rusten',
      destination: 'johan',
      travelDate: TRAVEL_DATE,
      passengers: 1,
      serviceType: 'LONG_DISTANCE',
    });
    expect(search.departures.length).toBeGreaterThanOrEqual(1);
    expect(search.departures.some((d: any) => Array.isArray(d.stops) && d.stops.includes('Brits'))).toBe(true);
  });

  it('outbound and return are separate booking IDs through hold→PENDING_APPROVAL→accept→QR→cash→board', async () => {
    const { db, driver, vehicle } = await seedLdOperator();
    const outboundRoute = await taxi.pilotEnsureLdRoute(db, driver, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      stops: ['Brits'],
    });
    const returnRoute = await taxi.publishRoute(db, 'admin-1', {
      origin: 'Johannesburg',
      destination: 'Rustenburg',
      serviceType: 'LONG_DISTANCE',
      farePerPassengerCents: 25000,
      reservationsEnabled: true,
      authorisedOperatorUids: [driver],
      stops: ['Pretoria'],
    });
    const outboundDep = await taxi.publishDeparture(db, driver, {
      routeId: outboundRoute.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '06:00',
    });
    const returnDep = await taxi.publishDeparture(db, driver, {
      routeId: returnRoute.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: RETURN_DATE,
      departureTime: '16:00',
    });

    const outHold = await taxi.holdDepartureSeats(
      db,
      'passenger-a',
      outboundDep.departureId,
      ['3'],
      [{ fullName: 'Amina Naidoo' }],
      'out-1'
    );
    const retHold = await taxi.holdDepartureSeats(
      db,
      'passenger-a',
      returnDep.departureId,
      ['5'],
      [{ fullName: 'Amina Naidoo' }],
      'ret-1'
    );
    expect(outHold.bookingId).not.toBe(retHold.bookingId);

    const outSubmit = await taxi.confirmBooking(db, 'passenger-a', outHold.bookingId, {
      luggageCount: 2,
      luggageNote: 'Two medium bags',
    });
    const retSubmit = await taxi.confirmBooking(db, 'passenger-a', retHold.bookingId, { luggageCount: 1 });
    expect(outSubmit.status).toBe('PENDING_APPROVAL');
    expect(outSubmit.qrPayload).toBeNull();
    expect(retSubmit.status).toBe('PENDING_APPROVAL');
    expect(retSubmit.qrPayload).toBeNull();

    const outBooking = await db.get(COL.bookings, outHold.bookingId);
    expect(outBooking!.luggageCount).toBe(2);
    expect(outBooking!.luggageNote).toBe('Two medium bags');

    const inbox = await passenger.driverInbox(db, driver);
    expect(inbox.pendingApproval.some((row: any) => row.bookingId === outHold.bookingId)).toBe(true);
    expect(inbox.pendingApproval.some((row: any) => row.bookingId === retHold.bookingId)).toBe(true);

    const outAccepted = await taxi.acceptHeldBooking(db, driver, outHold.bookingId);
    const retAccepted = await taxi.acceptHeldBooking(db, driver, retHold.bookingId);
    expect(outAccepted.bookingId).not.toBe(retAccepted.bookingId);
    expect(outAccepted.reference).toBeTruthy();
    expect(retAccepted.reference).toBeTruthy();
    expect(outAccepted.reference).not.toBe(retAccepted.reference);
    expect(outAccepted.qrPayload).toContain(outHold.bookingId);
    expect(retAccepted.qrPayload).toContain(retHold.bookingId);

    const outToken = JSON.parse(String(outAccepted.qrPayload)).t;
    const retToken = JSON.parse(String(retAccepted.qrPayload)).t;
    await taxi.reportCash(db, driver, outHold.bookingId, true);
    await taxi.reportCash(db, driver, retHold.bookingId, true);
    expect((await taxi.scanTicket(db, driver, outHold.bookingId, outToken)).status).toBe('BOARDED');
    expect((await taxi.scanTicket(db, driver, retHold.bookingId, retToken)).status).toBe('BOARDED');
  });
});
