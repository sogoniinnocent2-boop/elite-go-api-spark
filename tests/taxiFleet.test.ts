import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';

function driverBody(fullName: string, phone: string, email: string, saIdNumber: string) {
  return {
    fullName,
    phone,
    email,
    saIdNumber,
    dateOfBirth: '1980-01-01',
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
        servicesRequested: ['LOCAL'],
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
      servicesRequested: ['LOCAL'],
      languages: ['Setswana', 'English'],
      businessType: 'Close corporation',
      yearsOperatingFleet: '6',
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
      servicesRequested: ['WORK'],
    });
    const vehicleA = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', capacity: 15 });
    await taxi.addVehicle(db, 'fleet-b', { registration: 'BBB222GP', capacity: 15 });
    const deskA = await taxi.fleetDashboard(db, 'fleet-a');
    expect(deskA.fleet.businessName).toBe('Fleet A Taxis');
    expect(deskA.vehicles.map((row: any) => row.registration)).toEqual(['AAA111GP']);
    expect(JSON.stringify(deskA)).not.toContain('BBB222GP');
    expect(JSON.stringify(deskA)).not.toContain(second.applicationReference);
    await expect(taxi.fleetDashboard(db, 'passenger-1')).rejects.toMatchObject({ code: 'NO_FLEET' });
    await expect(taxi.assignDriver(db, 'fleet-b', vehicleA.vehicleId, 'fleet-a')).rejects.toMatchObject({ code: 'NOT_YOUR_VEHICLE' });
    await expect(taxi.setAvailability(db, 'fleet-a', true)).rejects.toMatchObject({ code: 'FLEET_NOT_A_DRIVER' });
    const replay = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', capacity: 15, clientRequestId: 'again' });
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
      servicesRequested: ['LOCAL'],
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
    await expect(taxi.consentFleetDriver(db, 'fleet-a', driver.applicationId, { declarationAccepted: true })).rejects.toMatchObject({ code: 'OWNER_CANNOT_CONSENT' });
    await expect(taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Fleet A Owner',
      phone: '0711111111',
      email: 'a@example.com',
      servicesRequested: ['LOCAL'],
    })).rejects.toMatchObject({ code: 'ROLE_CONFLICT' });
  });

  it('registers two drivers for explicit services and assigns them to different certified vehicles', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet A Owner',
      businessName: 'Fleet A Taxis',
      phone: '0711111111',
      email: 'a@example.com',
      servicesRequested: ['LOCAL', 'LONG_DISTANCE'],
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
      ...driverBody('Driver Two', '0733333334', 'two@example.com', '8001015009088'),
      servicesRequested: ['LONG_DISTANCE', 'SCHOOL'],
      clientRequestId: 'two',
    });
    expect(first.servicesRequestedList).toEqual(['LOCAL']);
    expect(second.servicesRequestedList).toEqual(['LONG_DISTANCE', 'SCHOOL']);
    await taxi.consentFleetDriver(db, 'driver-1', first.applicationId, { declarationAccepted: true });
    await taxi.consentFleetDriver(db, 'driver-2', second.applicationId, { declarationAccepted: true });
    const docs = { drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' };
    await taxi.reviewOperator(db, 'admin', 'driver-1', { documents: docs, servicesApproved: ['LOCAL'] });
    await taxi.reviewOperator(db, 'admin', 'driver-2', { documents: docs, servicesApproved: ['LONG_DISTANCE', 'SCHOOL'] });
    const van = await taxi.addVehicle(db, 'fleet-a', { registration: 'AAA111GP', capacity: 15 });
    const bus = await taxi.addVehicle(db, 'fleet-a', { registration: 'BBB222GP', capacity: 15 });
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
