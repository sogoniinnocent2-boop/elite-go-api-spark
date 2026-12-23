import { createHash } from 'crypto';
import { createMemoryDb, TaxiDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

const OWNER_ID = { saIdNumber: '8505055002083' };
const DOB_BY_ID: Record<string, string> = { '8001015009087': '1980-01-01', '9002025001089': '1990-02-02' };

function driverBody(fullName: string, phone: string, email: string, saIdNumber: string) {
  return {
    fullName,
    phone,
    email,
    saIdNumber,
    dateOfBirth: DOB_BY_ID[saIdNumber] ?? '1980-01-01',
    residentialAddress: '12 Rank Street',
    emergencyContactName: 'Family',
    emergencyContactPhone: '0744444444',
    emergencyRelationship: 'Sister',
    yearsDriving: '8',
    taxiExperience: 'Local routes',
    languages: 'English',
    townsAndRoutes: 'Rustenburg',
    licenceNumber: 'L123',
    licenceCode: 'C',
    licenceExpiry: '2028-01-01',
    prdpNumber: 'P123',
    prdpCategory: 'P',
    prdpExpiry: '2028-01-01',
    employmentStart: '2026-01-01',
    photographSubmitted: true,
    ownerConsent: true,
  };
}

describe('fleet isolation and taxi application reference', () => {
  it('rejects a non-South African mobile and keeps approval empty', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.registerOperator(db, 'driver-1', {
        fullName: 'Test Driver',
        phone: '5551234567',
        email: 'driver@example.com',
        saIdNumber: '8001015009087',
        servicesRequested: ['LOCAL'],
        ...EXPLICIT_TAXI_CONSENT,
      })
    ).rejects.toMatchObject({ code: 'BAD_PHONE' });
  });

  it('issues a reference and hides the other fleet', async () => {
    const db = createMemoryDb();
    const first = await taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet A Owner',
      businessName: 'Fleet A Taxis',
      phone: '0711111111',
      email: 'a@example.com',
      ...OWNER_ID,
      servicesRequested: ['LOCAL'],
      languages: ['Setswana', 'English'],
      businessType: 'Close corporation',
      yearsOperatingFleet: '6',
      ...EXPLICIT_TAXI_CONSENT,
    });
    expect(first.applicationReference).toMatch(/^EGT/);
    expect(first.languages).toEqual(['Setswana', 'English']);
    expect(first.servicesApproved).toEqual([]);
    const second = await taxi.registerOperator(db, 'fleet-b', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet B Owner',
      businessName: 'Fleet B Taxis',
      phone: '0722222222',
      email: 'b@example.com',
      saIdNumber: '9503150141087',
      servicesRequested: ['WORK'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const vehicleA = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', year: '2019', capacity: 15 });
    await taxi.addVehicle(db, 'fleet-b', { registration: 'BBB222GP', year: '2019', capacity: 15 });
    const deskA = await taxi.fleetDashboard(db, 'fleet-a');
    expect(deskA.fleet.businessName).toBe('Fleet A Taxis');
    expect(deskA.vehicles.map((row: any) => row.registration)).toEqual(['AAA111GP']);
    expect(JSON.stringify(deskA)).not.toContain('BBB222GP');
    expect(JSON.stringify(deskA)).not.toContain(second.applicationReference);
    await expect(taxi.fleetDashboard(db, 'passenger-1')).rejects.toMatchObject({ code: 'NO_FLEET' });
    await expect(taxi.assignDriver(db, 'fleet-b', vehicleA.vehicleId, 'fleet-a')).rejects.toMatchObject({ code: 'NOT_YOUR_VEHICLE' });
    await expect(taxi.setAvailability(db, 'fleet-a', true)).rejects.toMatchObject({ code: 'FLEET_NOT_A_DRIVER' });
    const replay = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', year: '2019', capacity: 15, clientRequestId: 'again' });
    expect(replay.replayed).toBe(true);
    expect(replay.vehicleId).toBe(vehicleA.vehicleId);
    await expect(taxi.assignDriver(db, 'fleet-a', vehicleA.vehicleId, 'driver-x')).rejects.toMatchObject({ code: 'VEHICLE_NOT_CERTIFIED' });
  });

  it('keeps fleet driver consent separate from the owner', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet A Owner',
      businessName: 'Fleet A Taxis',
      phone: '0711111111',
      email: 'a@example.com',
      ...OWNER_ID,
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const owner = await db.get('taxi_operators', 'fleet-a');
    owner!.applicationStatus = 'APPROVED';
    owner!.accountStatus = 'APPROVED_PENDING_PAYMENT';
    await db.set('taxi_operators', 'fleet-a', owner!);
    const driver = await taxi.registerFleetDriver(db, 'fleet-a', {
      ...driverBody('Driver One', '0733333333', 'driver@example.com', '8001015009087'),
      servicesRequested: ['LOCAL'],
      clientRequestId: 'drv-1',
    });
    expect(driver.applicationStatus).toBe('AWAITING_DRIVER_CONSENT');
    const replay = await taxi.registerFleetDriver(db, 'fleet-a', {
      ...driverBody('Driver One', '0733333333', 'driver@example.com', '8001015009087'),
      servicesRequested: ['LOCAL'],
      clientRequestId: 'drv-1',
    });
    expect(replay.replayed).toBe(true);
    await expect(taxi.consentFleetDriver(db, 'fleet-a', driver.applicationId, { ...EXPLICIT_TAXI_CONSENT })).rejects.toMatchObject({ code: 'OWNER_CANNOT_CONSENT' });
    await expect(taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Fleet A Owner',
      phone: '0711111111',
      email: 'a@example.com',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    })).rejects.toMatchObject({ code: 'ROLE_CONFLICT' });
    const owner2 = await db.get('taxi_operators', 'fleet-a');
    expect(owner2?.accountKind).toBe('FLEET_OWNER');
  });

  it('registers two drivers for explicit services and assigns them to different certified vehicles', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet A Owner',
      businessName: 'Fleet A Taxis',
      phone: '0711111111',
      email: 'a@example.com',
      ...OWNER_ID,
      servicesRequested: ['LOCAL', 'LONG_DISTANCE'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const owner = await db.get('taxi_operators', 'fleet-a');
    owner!.applicationStatus = 'APPROVED';
    owner!.accountStatus = 'APPROVED_PENDING_PAYMENT';
    await db.set('taxi_operators', 'fleet-a', owner!);
    await expect(taxi.registerFleetDriver(db, 'fleet-a', {
      ...driverBody('No Service', '0730000000', 'none@example.com', '8001015009087'),
      servicesRequested: [],
    })).rejects.toMatchObject({ code: 'BAD_SERVICE' });
    const first = await taxi.registerFleetDriver(db, 'fleet-a', {
      ...driverBody('Driver One', '0733333333', 'one@example.com', '8001015009087'),
      servicesRequested: ['LOCAL'],
      clientRequestId: 'one',
    });
    const second = await taxi.registerFleetDriver(db, 'fleet-a', {
      ...driverBody('Driver Two', '0733333334', 'two@example.com', '9002025001089'),
      servicesRequested: ['LONG_DISTANCE', 'SCHOOL'],
      clientRequestId: 'two',
    });
    expect(first.servicesRequestedList).toEqual(['LOCAL']);
    expect(second.servicesRequestedList).toEqual(['LONG_DISTANCE', 'SCHOOL']);
    await taxi.consentFleetDriver(db, 'driver-1', first.applicationId, { ...EXPLICIT_TAXI_CONSENT }, { email: 'one@example.com', emailVerified: true });
    await taxi.consentFleetDriver(db, 'driver-2', second.applicationId, { ...EXPLICIT_TAXI_CONSENT }, { email: 'two@example.com', emailVerified: true });
    const docs = { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' };
    await taxi.reviewOperator(db, 'admin', 'driver-1', { documents: docs, servicesApproved: ['LOCAL'] });
    await taxi.reviewOperator(db, 'admin', 'driver-2', { documents: docs, servicesApproved: ['LONG_DISTANCE', 'SCHOOL'] });
    const van = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', year: '2019', capacity: 15 });
    const bus = await taxi.addVehicle(db, 'fleet-a', { registration: 'BBB222GP', year: '2019', capacity: 15 });
    await taxi.recordInspection(db, 'inspector', { vehicleId: van.vehicleId, outcome: 'PASS' });
    await taxi.recordInspection(db, 'inspector', { vehicleId: bus.vehicleId, outcome: 'PASS' });
    const assigned = await taxi.assignDriver(db, 'fleet-a', van.vehicleId, 'driver-1');
    const other = await taxi.assignDriver(db, 'fleet-a', bus.vehicleId, 'driver-2');
    expect(assigned.vehicleId).toBe(van.vehicleId);
    expect(other.vehicleId).toBe(bus.vehicleId);
    await expect(taxi.assignDriver(db, 'fleet-a', bus.vehicleId, 'driver-1')).rejects.toMatchObject({ code: 'DRIVER_ALREADY_ASSIGNED' });
    const file = await taxi.fleetDriverDetail(db, 'fleet-a', first.applicationId);
    expect(file.assignment?.registration).toBe('AAA111GP');
    expect(file.verification.ownerCannotApprove).toBe(true);
    const suspended = await taxi.suspendAssignment(db, 'fleet-a', van.vehicleId, 'driver-1');
    expect(suspended.status).toBe('SUSPENDED');
  });

  it('refuses online when an assignment exists but the vehicle is not Fresh certified', async () => {
    const db = createMemoryDb();
    await db.set('taxi_operators', 'driver-assigned', {
      uid: 'driver-assigned',
      documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
      licenceExpiry: '2099-12-31',
      prdpExpiry: '2099-12-31',
      accountKind: 'INDEPENDENT_DRIVER',
      applicationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
    });
    await db.set('taxi_subscriptions', 'sub-assigned', {
      uid: 'driver-assigned',
      kind: 'INDEPENDENT',
      status: 'SANDBOX_RECORDED',
      coverage: 'NONE',
      paymentReference: 'SANDBOX:TEST',
    });
    await db.set('taxi_vehicles', 'veh-uncert', {
      vehicleId: 'veh-uncert',
      ownerUid: 'fleet-a',
      operatingStatus: 'INSPECTION_REQUIRED',
      freshCertified: false,
    });
    await db.set('taxi_assignments', 'asg-uncert', {
      vehicleId: 'veh-uncert',
      driverUid: 'driver-assigned',
      ownerUid: 'fleet-a',
      status: 'ACTIVE',
    });
    const gate = await taxi.explainOnlineEligibility(db, 'driver-assigned');
    expect(gate.allowed).toBe(false);
    expect(gate.code).toBe('VEHICLE_NOT_CERTIFIED');
    await expect(taxi.setAvailability(db, 'driver-assigned', true)).rejects.toMatchObject({
      code: 'VEHICLE_NOT_CERTIFIED',
    });
  });
});

async function approvedFleet(db: TaxiDb, ownerUid = 'fleet-p') {
  await taxi.registerOperator(db, ownerUid, {
    accountKind: 'FLEET_OWNER',
    fullName: 'Passport Fleet Owner',
    businessName: 'Passport Fleet CC',
    phone: '0715555555',
    email: `${ownerUid}@example.com`,
    identityDocumentType: 'PASSPORT',
    passportNumber: 'FN9876543',
    passportIssueCountry: 'MZ',
    nationality: 'MZ',
    passportExpiry: '2031-06-30',
    servicesRequested: ['LOCAL'],
    ...EXPLICIT_TAXI_CONSENT,
  });
  const owner = await db.get('taxi_operators', ownerUid);
  owner!.applicationStatus = 'APPROVED';
  owner!.accountStatus = 'APPROVED_PENDING_PAYMENT';
  await db.set('taxi_operators', ownerUid, owner!);
}

function passportDriver(email: string, overrides: Record<string, any> = {}) {
  const { saIdNumber: _drop, ...base } = driverBody('Passport Driver', '0736666666', email, '');
  return {
    ...base,
    dateOfBirth: '1988-04-12',
    identityDocumentType: 'PASSPORT',
    passportNumber: 'ab 1234567',
    passportIssueCountry: 'zw',
    nationality: 'ZW',
    passportExpiry: '2030-12-31',
    servicesRequested: ['LOCAL'],
    ...overrides,
  };
}

describe('fleet-added drivers with passports and consent ownership', () => {
  it('stores a fleet driver passport in the restricted record only', async () => {
    const db = createMemoryDb();
    await approvedFleet(db);
    const app = await taxi.registerFleetDriver(db, 'fleet-p', passportDriver('pp@example.com'));
    expect(app.identityDocumentType).toBe('PASSPORT');
    expect(app.passportNumber).toBe('••••4567');
    expect(JSON.stringify(app)).not.toContain('AB1234567');
    const row = await db.get('taxi_sponsored_drivers', app.applicationId);
    expect(JSON.stringify(row)).not.toContain('AB1234567');
    expect(row?.identityRef).toBe(`app_${app.applicationId}`);
    const restricted = await db.get('identity_private', `app_${app.applicationId}`);
    expect(restricted).toMatchObject({ documentType: 'PASSPORT', number: 'AB1234567', issuingCountryIso2: 'ZW', expiryDate: '2030-12-31' });
    const desk = await taxi.fleetDashboard(db, 'fleet-p');
    expect(JSON.stringify(desk)).not.toContain('AB1234567');
    expect(JSON.stringify(desk)).not.toContain('FN9876543');
  });

  it('refuses an expired fleet driver passport and a South African ID with a wrong date of birth', async () => {
    const db = createMemoryDb();
    await approvedFleet(db);
    await expect(
      taxi.registerFleetDriver(db, 'fleet-p', passportDriver('old@example.com', { passportExpiry: '2020-01-01' }))
    ).rejects.toMatchObject({ code: 'PASSPORT_EXPIRED' });
    await expect(
      taxi.registerFleetDriver(db, 'fleet-p', {
        ...driverBody('Wrong Dob', '0737777777', 'dob@example.com', '8001015009087'),
        dateOfBirth: '1981-01-01',
        servicesRequested: ['LOCAL'],
      })
    ).rejects.toMatchObject({ code: 'DOB_MISMATCH' });
  });

  it('only the invited driver can consent — no hijack by another account', async () => {
    const db = createMemoryDb();
    await approvedFleet(db);
    const app = await taxi.registerFleetDriver(db, 'fleet-p', passportDriver('invited@example.com'));
    const consent = { ...EXPLICIT_TAXI_CONSENT };
    await expect(
      taxi.consentFleetDriver(db, 'attacker', app.applicationId, consent, { email: 'attacker@example.com', emailVerified: true })
    ).rejects.toMatchObject({ code: 'NOT_INVITED_DRIVER' });
    await expect(
      taxi.consentFleetDriver(db, 'attacker', app.applicationId, consent, { email: 'invited@example.com', emailVerified: false })
    ).rejects.toMatchObject({ code: 'NOT_INVITED_DRIVER' });
    await expect(taxi.consentFleetDriver(db, 'attacker', app.applicationId, consent)).rejects.toMatchObject({ code: 'NOT_INVITED_DRIVER' });

    const ok = await taxi.consentFleetDriver(db, 'driver-real', app.applicationId, consent, { email: 'invited@example.com', emailVerified: true });
    expect(ok.application.applicationStatus).toBe('SUBMITTED');
    const replay = await taxi.consentFleetDriver(db, 'driver-real', app.applicationId, consent, { email: 'invited@example.com', emailVerified: true });
    expect(replay.replayed).toBe(true);
    await expect(
      taxi.consentFleetDriver(db, 'attacker', app.applicationId, consent, { email: 'invited@example.com', emailVerified: true })
    ).rejects.toMatchObject({ code: 'NOT_INVITED_DRIVER' });
    const audits = (await db.list('taxi_audit_logs')).map((r) => r.data).filter((a) => a.action === 'FLEET_CONSENT_DENIED');
    expect(audits.length).toBeGreaterThanOrEqual(4);

    const operator = await db.get('taxi_operators', 'driver-real');
    expect(operator?.accountKind).toBe('FLEET_DRIVER');
    expect(operator?.passportNumber).toBe('••••4567');
    const owner = await db.get('taxi_operators', 'fleet-p');
    expect(owner?.accountKind).toBe('FLEET_OWNER');
    expect(owner?.passportNumber).toBe('••••6543');
  });

  it('does not approve a fleet driver until identity is independently verified', async () => {
    const db = createMemoryDb();
    await approvedFleet(db);
    const app = await taxi.registerFleetDriver(db, 'fleet-p', passportDriver('verify@example.com'));
    await taxi.consentFleetDriver(db, 'driver-v', app.applicationId, { ...EXPLICIT_TAXI_CONSENT }, { email: 'verify@example.com', emailVerified: true });
    const reviewed = await taxi.reviewOperator(db, 'admin', 'driver-v', {
      documents: { drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
      servicesApproved: ['LOCAL'],
    });
    expect(reviewed.applicationStatus).not.toBe('APPROVED');
  });

  it('activates a passport fleet driver and moves the identity record to the new uid', async () => {
    await import('../src/config/firebase');
    const db = createMemoryDb();
    await approvedFleet(db);
    const email = `pp-${Date.now()}@example.com`;
    const app = await taxi.registerFleetDriver(db, 'fleet-p', passportDriver(email));
    const invitation = (await db.list('taxi_driver_invitations')).map((r) => r.data).find((r) => r.applicationId === app.applicationId)!;
    const token = 'a'.repeat(48);
    await db.set('taxi_driver_invitations', invitation.invitationId, { ...invitation, tokenHash: createHash('sha256').update(token).digest('hex') });

    await expect(taxi.activateFleetDriver(db, { token, email, password: 'short' })).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
    await expect(taxi.activateFleetDriver(db, { token, email: 'other@example.com', password: 'Str0ng-passw0rd' })).rejects.toMatchObject({ code: 'EMAIL_MISMATCH' });

    let activated: Record<string, any>;
    try {
      activated = await taxi.activateFleetDriver(db, { token, email, password: 'Str0ng-passw0rd' });
    } catch (error: any) {
      if (error?.code === 'AUTH_UNAVAILABLE') {
        console.warn('Auth emulator unavailable; activation step skipped');
        return;
      }
      throw error;
    }
    expect(activated.accountKind).toBe('FLEET_DRIVER');
    const moved = await db.get('identity_private', activated.uid);
    expect(moved).toMatchObject({ documentType: 'PASSPORT', number: 'AB1234567', movedFrom: `app_${app.applicationId}` });
    const tombstone = await db.get('identity_private', `app_${app.applicationId}`);
    expect(JSON.stringify(tombstone)).not.toContain('AB1234567');
    expect(tombstone?.movedTo).toBe(activated.uid);
    const operator = await db.get('taxi_operators', activated.uid);
    expect(operator?.identityRef).toBe(activated.uid);
    expect(JSON.stringify(operator)).not.toContain('AB1234567');
    expect(JSON.stringify(operator)).not.toContain('Str0ng');

    const ok = await taxi.consentFleetDriver(db, activated.uid, app.applicationId, { ...EXPLICIT_TAXI_CONSENT });
    expect(ok.application.applicationStatus).toBe('SUBMITTED');
  });
});
