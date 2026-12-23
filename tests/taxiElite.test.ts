import {
  assertTransition,
  canOperate,
  cashLabel,
  confirmHeldSeats,
  holdSeats,
  isElectronicPaymentLabel,
  orderQueue,
  parseTicketPayload,
  publicTicketPayload,
  releaseExpiredSeats,
  subscriptionQuote,
  TaxiError,
} from '../src/taxi/domain';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { COL } from '../src/taxi/engine';
import * as journey from '../src/taxi/journey';
import { isAnonymousSignIn, roleForTaxiAccountKind, taxiUserProfile } from '../src/taxi/identity';

const TRAVEL_DATE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

describe('Elite Taxi domain', () => {
  it('rejects an illegal booking transition', () => {
    expect(() => assertTransition('COMPLETED', 'CANCELLED')).toThrow(TaxiError);
    expect(() => assertTransition('SEATS_HELD', 'AWAITING_CASH_AT_BOARDING')).toThrow(TaxiError);
    expect(() => assertTransition('SEATS_HELD', 'PENDING_APPROVAL')).not.toThrow();
    expect(() => assertTransition('PENDING_APPROVAL', 'AWAITING_CASH_AT_BOARDING')).not.toThrow();
    expect(() => assertTransition('PENDING_APPROVAL', 'DECLINED')).not.toThrow();
  });

  it('never labels cash as an electronic payment', () => {
    for (const status of [
      'FARE_DUE',
      'CASH_COLLECTED_DRIVER_REPORTED',
      'COLLECTION_DISPUTED',
      'COLLECTION_NOT_CONFIRMED',
    ] as const) {
      const label = cashLabel(status);
      expect(isElectronicPaymentLabel(label)).toBe(false);
      expect(label.toLowerCase()).not.toContain('paid');
    }
  });

  it('prevents two passengers confirming the same seat', () => {
    const seats = holdSeats({
      seats: [
        { number: '1', row: 1, status: 'AVAILABLE' },
        { number: '2', row: 1, status: 'AVAILABLE' },
      ],
      requested: ['1'],
      uid: 'passenger-a',
      bookingId: 'bkg-a',
      now: 1_000,
      departureActive: true,
    });
    expect(() =>
      holdSeats({
        seats,
        requested: ['1'],
        uid: 'passenger-b',
        bookingId: 'bkg-b',
        now: 1_500,
        departureActive: true,
      })
    ).toThrow(/Seat 1/);
    const confirmed = confirmHeldSeats({ seats, bookingId: 'bkg-a', uid: 'passenger-a', now: 1_500 });
    expect(confirmed.find((s) => s.number === '1')?.status).toBe('BOOKED');
  });

  it('releases an expired hold', () => {
    const held = holdSeats({
      seats: [{ number: '4', row: 1, status: 'AVAILABLE' }],
      requested: ['4'],
      uid: 'passenger-a',
      bookingId: 'bkg-a',
      now: 0,
      holdMs: 1000,
      departureActive: true,
    });
    const released = releaseExpiredSeats(held, 1001);
    expect(released[0].status).toBe('AVAILABLE');
  });

  it('does not sort a queue by membership price', () => {
    const ordered = orderQueue(
      [
        { entryId: 'late', actorUid: 'a', joinedAt: 20, associationSequence: 0, availableSeats: 15, status: 'WAITING' },
        { entryId: 'early', actorUid: 'b', joinedAt: 10, associationSequence: 0, availableSeats: 10, status: 'WAITING' },
      ],
      'ARRIVAL_ORDER'
    );
    expect(ordered.map((e) => e.entryId)).toEqual(['early', 'late']);
  });

  it('prices fleet membership per taxi and covers the assigned driver', () => {
    const quote = subscriptionQuote({
      kind: 'FLEET_VEHICLE',
      vehicleCount: 10,
      independentMonthlyCents: 38000,
      fleetVehicleMonthlyCents: 21000,
    });
    expect(quote.amountCents).toBe(210000);
    expect(quote.coversAssignedDriver).toBe(true);
  });

  it('blocks a vehicle with a critical defect', () => {
    const gate = canOperate({
      accountStatus: 'ACTIVE',
      subscriptionStatus: 'ACTIVE',
      servicesApproved: ['LOCAL'],
      requestedService: 'LOCAL',
      vehicleStatus: 'SUSPENDED',
      criticalDefectOpen: true,
      documentsVerified: true,
    });
    expect(gate.allowed).toBe(false);
  });

  it('keeps personal data out of the QR payload', () => {
    const payload = publicTicketPayload('bkg_1', 'token');
    expect(payload).not.toMatch(/id number|phone|saId/i);
    expect(JSON.parse(payload)).toEqual({ b: 'bkg_1', t: 'token' });
  });
});

describe('Elite Taxi long-distance journey', () => {
  it('publishes, holds, blocks a second passenger, confirms, scans once, departs and arrives', async () => {
    const db = createMemoryDb();
    const admin = 'admin-1';
    const driver = 'driver-1';
    const passengerA = 'passenger-a';
    const passengerB = 'passenger-b';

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
    expect(sub.status).toBe('AWAITING_PAYMENT');
    await expect(taxi.publishDeparture(db, driver, {
      routeId: 'missing',
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '06:00',
    })).rejects.toThrow(/not open|not approved|Membership|Fresh|not activated|Eligible|Route/i);

    await taxi.recordExternalPayment(db, admin, sub.subscriptionId, 'EFT-10001');
    const route = await taxi.publishRoute(db, admin, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      serviceType: 'LONG_DISTANCE',
      farePerPassengerCents: 25000,
      reservationsEnabled: true,
    });
    await expect(taxi.publishDeparture(db, driver, {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: '2020-01-01',
      departureTime: '06:00',
    })).rejects.toMatchObject({ code: 'DEPARTURE_IN_PAST' });
    await expect(taxi.publishDeparture(db, driver, {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '6am',
    })).rejects.toMatchObject({ code: 'INVALID_DEPARTURE_TIME' });
    const departure = await taxi.publishDeparture(db, driver, {
      routeId: route.routeId,
      vehicleId: vehicle.vehicleId,
      travelDate: TRAVEL_DATE,
      departureTime: '06:00',
      estimatedArrivalTime: '08:30',
    });
    const search = await taxi.searchDepartures(db, {
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      travelDate: TRAVEL_DATE,
      passengers: 1,
      serviceType: 'LONG_DISTANCE',
    });
    expect(search.departures).toHaveLength(1);
    expect(search.departures[0].farePerPassengerCents).toBe(25000);

    const holdA = await taxi.holdDepartureSeats(db, passengerA, departure.departureId, ['1'], [
      { fullName: 'Amina Naidoo', phone: '0720000000' },
    ]);
    await expect(
      taxi.holdDepartureSeats(db, passengerB, departure.departureId, ['1'], [{ fullName: 'Second Passenger' }])
    ).rejects.toMatchObject({ code: 'SEAT_UNAVAILABLE' });

    const submitted = await taxi.confirmBooking(db, passengerA, holdA.bookingId, { luggageCount: 1 });
    expect(submitted.status).toBe('PENDING_APPROVAL');
    expect(submitted.qrPayload).toBeNull();
    expect(submitted.cashLabel).toBe('Awaiting cash. This is not a recorded receipt.');
    const depAfterSubmit = await db.get(COL.departures, departure.departureId);
    expect(depAfterSubmit!.seats.find((s: any) => s.number === '1')?.status).toBe('TEMPORARILY_HELD');

    const confirmed = await taxi.acceptHeldBooking(db, driver, holdA.bookingId);
    expect(confirmed.status).toBe('AWAITING_CASH_AT_BOARDING');
    expect(confirmed.cashLabel).toBe('Awaiting cash. This is not a recorded receipt.');
    expect(confirmed.qrPayload).toContain(holdA.bookingId);
    const token = JSON.parse(String(confirmed.qrPayload)).t;
    const depAfterAccept = await db.get(COL.departures, departure.departureId);
    expect(depAfterAccept!.seats.find((s: any) => s.number === '1')?.status).toBe('BOOKED');

    await expect(taxi.scanTicket(db, passengerB, holdA.bookingId, token)).rejects.toMatchObject({ code: 'CANNOT_SCAN' });
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, token)).rejects.toMatchObject({ code: 'CASH_OUTSTANDING' });
    const cash = await taxi.reportCash(db, driver, holdA.bookingId, true);
    expect(cash.cashStatus).toBe('CASH_RECORDED_BY_DRIVER');
    expect(cash.independentlyVerified).toBe(false);
    const boarded = await taxi.scanTicket(db, driver, holdA.bookingId, token);
    expect(boarded.status).toBe('BOARDED');
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, token)).rejects.toMatchObject({ code: 'ALREADY_BOARDED' });
    await expect(taxi.scanTicket(db, driver, holdA.bookingId, 'wrong')).rejects.toMatchObject({ code: 'INVALID_TICKET' });

    await taxi.markDeparted(db, driver, departure.departureId);
    await taxi.markArrived(db, driver, departure.departureId);
    const bookings = await taxi.myBookings(db, passengerA);
    expect(bookings[0].status).toBe('COMPLETED');
    const notes = await taxi.myNotifications(db, passengerA);
    expect(notes.some((n) => n.type === 'ARRIVAL_CONFIRMED')).toBe(true);
    const slip = await taxi.receipt(db, passengerA, holdA.bookingId);
    expect(slip.independentlyVerified).toBe(false);
    expect(slip.cashLabel.toLowerCase()).not.toContain('paid');
  });

  it('does not activate parcel transport', async () => {
    await expect(taxi.createParcel()).rejects.toMatchObject({ code: 'PARCEL_NOT_ACTIVATED' });
  });

  it('records an SOS without claiming emergency services were contacted', async () => {
    const db = createMemoryDb();
    const incident = await taxi.reportIncident(db, 'passenger-a', { description: 'I need help', category: 'SOS' });
    expect(incident.emergencyServicesContacted).toBe(false);
    expect(incident.emergencyDispatch).toBe('UNAVAILABLE');
    expect(incident.note).toMatch(/Incident recorded/);
    expect(incident.note).toMatch(/10111/);
    expect(incident.note).toMatch(/112/);
    expect(incident.note.toLowerCase()).not.toContain('emergency services contacted');
    expect(incident.escalation).toBe('NOT_ESCALATED');
    expect(incident.supportChannels.join(' ')).toMatch(/10111/);
    expect(incident.supportChannels.join(' ')).toMatch(/112/);
  });
});

describe('Elite Taxi local queue', () => {
  it('joins a passenger queue and lets a marshal call loading', async () => {
    const db = createMemoryDb();
    const route = await taxi.publishRoute(db, 'admin', {
      origin: 'Boitekong',
      destination: 'Rustenburg Taxi Rank',
      serviceType: 'LOCAL',
      farePerPassengerCents: 1500,
      reservationsEnabled: false,
      queuePolicy: 'ARRIVAL_ORDER',
    });
    const rank = await taxi.publishRank(db, 'admin', {
      name: 'Rustenburg Central',
      queuePolicy: 'ARRIVAL_ORDER',
      marshalUids: ['marshal-1'],
      loadingBays: ['Bay 2'],
    });
    const joined = await taxi.joinQueue(db, 'passenger-a', {
      rankId: rank.rankId,
      routeId: route.routeId,
      kind: 'PASSENGER',
    });
    expect(joined.note).toMatch(/not a reserved seat/);
    const called = await taxi.advanceLoading(db, 'marshal-1', {
      rankId: rank.rankId,
      routeId: route.routeId,
      kind: 'PASSENGER',
      entryId: joined.entryId,
      status: 'CALLED',
    });
    expect(called.status).toBe('CALLED');
    await expect(
      taxi.queueOverride(db, 'passenger-a', {
        rankId: rank.rankId,
        routeId: route.routeId,
        kind: 'PASSENGER',
        entryId: joined.entryId,
        newIndex: 0,
        reason: 'I want to skip',
      })
    ).rejects.toMatchObject({ code: 'NOT_MARSHAL' });
  });

  it('parses Elite Taxi boarding QR payloads', () => {
    const payload = publicTicketPayload('bkg_1', 'secret-token');
    expect(parseTicketPayload(payload)).toEqual({ bookingId: 'bkg_1', token: 'secret-token' });
    expect(parseTicketPayload('not-a-ticket')).toBeNull();
  });
});

describe('Elite Taxi identity', () => {
  it('rejects anonymous taxi applications and keeps fleet drivers on FLEET_DRIVER', () => {
    expect(isAnonymousSignIn('anonymous')).toBe(true);
    expect(isAnonymousSignIn('password')).toBe(false);
    expect(roleForTaxiAccountKind('FLEET_DRIVER')).toBe('FLEET_DRIVER');
    expect(roleForTaxiAccountKind('FLEET_OWNER')).toBe('FLEET_OWNER');
    expect(roleForTaxiAccountKind('INDEPENDENT')).toBe('TAXI_DRIVER');
    const profile = taxiUserProfile({
      uid: 'fleet-driver-1',
      fullName: 'Lerato',
      email: 'lerato@example.com',
      phone: '0711111111',
      role: 'FLEET_DRIVER',
    });
    expect(profile.role).toBe('FLEET_DRIVER');
    expect(profile.isTermsAccepted).toBe(false);
  });
});

describe('Elite Taxi booking messages', () => {
  it('records, retries, reports and calls without claiming number masking', async () => {
    const db = createMemoryDb();
    await db.set(COL.departures, 'dep_1', {
      departureId: 'dep_1',
      operatorUid: 'driver-1',
      operatorPhone: '0710000000',
    });
    await db.set(COL.bookings, 'bkg_1', {
      bookingId: 'bkg_1',
      departureId: 'dep_1',
      passengerUid: 'passenger-a',
      operatorUid: 'driver-1',
      passengers: [{ fullName: 'Amina Naidoo', phone: '0720000000' }],
    });
    const sent = await journey.postMessage(db, 'passenger-a', 'bkg_1', {
      text: 'I am at the rank',
      clientRequestId: 'msg-1',
    });
    expect(sent.senderUid).toBe('passenger-a');
    expect(sent.recipientUid).toBe('driver-1');
    expect(sent.senderRole).toBe('PASSENGER');
    expect(sent.pushDelivery).toBe('UNAVAILABLE');
    const replay = await journey.postMessage(db, 'passenger-a', 'bkg_1', {
      text: 'I am at the rank',
      clientRequestId: 'msg-1',
    });
    expect(replay.replayed).toBe(true);
    await expect(journey.postMessage(db, 'stranger', 'bkg_1', { text: 'hello there' })).rejects.toMatchObject({
      code: 'NOT_YOUR_BOOKING',
    });
    const listed = await journey.listMessages(db, 'driver-1', 'bkg_1');
    expect(listed.messages).toHaveLength(1);
    const reported = await journey.reportMessage(db, 'driver-1', sent.messageId, 'abusive language');
    expect(reported.status).toBe('REPORTED');
    const passengerCall = await journey.callTarget(db, 'passenger-a', 'bkg_1');
    expect(passengerCall.mode).toBe('DEVICE_DIALER');
    expect(passengerCall.numberMasking).toBe('UNAVAILABLE');
    expect(passengerCall.phone).toBe('0710000000');
    const driverCall = await journey.callTarget(db, 'driver-1', 'bkg_1');
    expect(driverCall.phone).toBe('0720000000');
  });
});

