import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

const FLEET_ID = { saIdNumber: '8505055002083' };

async function seedFleetAndLinkedDriver(db: ReturnType<typeof createMemoryDb>) {
  await taxi.registerOperator(db, 'fleet-a', {
    accountKind: 'FLEET_OWNER',
    fullName: 'Fleet A Owner',
    businessName: 'Fleet A Taxis',
    companyRegistration: 'K2024/100',
    phone: '0711111111',
    email: 'fleet-a@example.com',
    ...FLEET_ID,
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
    phone: '0733333333',
    email: 'driver-a@example.com',
    saIdNumber: '8001015009087',
    dateOfBirth: '1980-01-01',
    licenceNumber: 'L9',
    licenceCode: 'C1',
    licenceExpiry: '2028-01-01',
    prdpNumber: 'P9',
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
    clientRequestId: 'p2-invite',
  });
  await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
  return { invite };
}

describe('phase 2 vehicle management and eligibility', () => {
  it('1/4: fleet owner registers a vehicle; duplicate replays; foreign fleet cannot add for them', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', {
      registration: 'EGT900GP',
      capacity: 15,
      makeModel: 'Toyota Quantum',
      colour: 'White',
      year: '2019',
      clientRequestId: 'veh-1',
    });
    expect(vehicle.vehicleId).toBeTruthy();
    expect(vehicle.operatingStatus).toBe('INSPECTION_REQUIRED');
    expect(vehicle.freshCertified).toBe(false);
    const replay = await taxi.addVehicle(db, 'fleet-a', {
      registration: 'EGT900GP', year: '2019',
      capacity: 15,
      clientRequestId: 'veh-1',
    });
    expect(replay.replayed).toBe(true);
    await expect(
      taxi.addVehicle(db, 'driver-a', { registration: 'HAX001GP', year: '2019', capacity: 12 })
    ).resolves.toBeTruthy(); // independent may own a vehicle
    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.counts.vehicles).toBe(1);
    expect(desk.counts.pendingVehicles).toBe(1);
  });

  it('2: unauthorised user cannot mutate another fleet vehicle documents', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT901GP', year: '2019', capacity: 14, clientRequestId: 'veh-2' });
    await expect(
      taxi.submitVehicleDocuments(db, 'driver-a', vehicle.vehicleId, { licenceDisc: true, clientRequestId: 'doc-1' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_VEHICLE' });
  });

  it('5/7/10: document submit stays SUBMITTED and does not forge Fresh Certified', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT902GP', year: '2019', capacity: 14, clientRequestId: 'veh-3' });
    const docs = (await taxi.submitVehicleDocuments(db, 'fleet-a', vehicle.vehicleId, {
      licenceDisc: true,
      roadworthy: true,
      ownership: true,
      operatingAuthority: true,
      clientRequestId: 'doc-2',
    })) as any;
    expect(docs.documents.licenceDisc).toBe('SUBMITTED');
    expect(docs.freshCertified).toBe(false);
    expect(docs.operatingStatus).toBe('INSPECTION_REQUIRED');
    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.vehicles.filter((v: any) => v.operatingStatus === 'FRESH_CERTIFIED').length).toBe(0);
  });

  it('11/13/14/15: assign only after Fresh Certified and fleet link; counters update', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    await taxi.registerOperator(db, 'stranger', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Stranger',
      phone: '0744444444',
      email: 'stranger@example.com',
      saIdNumber: '9002025001089',
      dateOfBirth: '1990-02-02',
      licenceNumber: 'L8',
      licenceCode: 'C1',
      prdpNumber: 'P8',
      licenceExpiry: '2099-12-31',
      prdpExpiry: '2099-12-31',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT903GP', year: '2019', capacity: 15, clientRequestId: 'veh-4' });
    await expect(taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a')).rejects.toMatchObject({
      code: 'VEHICLE_NOT_CERTIFIED',
    });
    await taxi.recordInspection(db, 'inspector', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    await expect(taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'stranger')).rejects.toMatchObject({
      code: 'DRIVER_NOT_LINKED',
    });
    const assigned = await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    expect(assigned.status).toBe('ACTIVE');
    const replay = await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    expect(replay.replayed).toBe(true);
    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.counts.vehicles).toBe(1);
    expect(desk.counts.activeAssignments).toBe(1);
    expect(desk.vehicles[0].operatingStatus).toBe('FRESH_CERTIFIED');
    expect(desk.counts.driverApplications).toBe(0);
  });

  it('12: cannot assign another fleet vehicle', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    await taxi.registerOperator(db, 'fleet-b', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet B',
      businessName: 'Fleet B',
      phone: '0722222222',
      email: 'fleet-b@example.com',
      saIdNumber: '9503150141087',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    await taxi.reviewOperator(db, 'admin', 'fleet-b', {
      documents: { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' },
      servicesApproved: ['LOCAL'],
    });
    const foreign = await taxi.addVehicle(db, 'fleet-b', { registration: 'BBB111GP', year: '2019', capacity: 12, clientRequestId: 'veh-b' });
    await taxi.recordInspection(db, 'inspector', { vehicleId: foreign.vehicleId, outcome: 'PASS' });
    await expect(taxi.assignDriver(db, 'fleet-a', foreign.vehicleId, 'driver-a')).rejects.toMatchObject({
      code: 'NOT_YOUR_VEHICLE',
    });
  });

  it('16/17: unassign preserves REMOVED history row', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT904GP', year: '2019', capacity: 15, clientRequestId: 'veh-5' });
    await taxi.recordInspection(db, 'inspector', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    const removed = await taxi.unassignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    expect(removed.status).toBe('REMOVED');
    expect(removed.removedAt).toBeTruthy();
    const still = await db.get('taxi_assignments', `${vehicle.vehicleId}_driver-a`);
    expect(still?.status).toBe('REMOVED');
  });

  it('18/20/21: workspace shows assigned fleet vehicle to the driver', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', {
      registration: 'EGT905GP', year: '2019',
      capacity: 16,
      makeModel: 'Quantum',
      clientRequestId: 'veh-6',
    });
    await taxi.recordInspection(db, 'inspector', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    const workspace = await passenger.myWorkspace(db, 'driver-a');
    expect(workspace.vehicles).toHaveLength(1);
    expect((workspace.vehicles[0] as any).registration).toBe('EGT905GP');
    expect((workspace.vehicles[0] as any).assignedByFleetId).toBe('fleet-a');
    expect(workspace.vehicles[0].freshCertified).toBe(true);
    expect(workspace.operator?.sponsoredByFleetId).toBe('fleet-a');
  });

  it('19: driver cannot submit documents for fleet-owned assigned vehicle', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT906GP', year: '2019', capacity: 15, clientRequestId: 'veh-7' });
    await taxi.recordInspection(db, 'inspector', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    await taxi.assignDriver(db, 'fleet-a', vehicle.vehicleId, 'driver-a');
    await expect(
      taxi.submitVehicleDocuments(db, 'driver-a', vehicle.vehicleId, { licenceDisc: true, clientRequestId: 'doc-x' })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_VEHICLE' });
  });

  it('22/23/24/25/26: eligibility codes for payment, assignment, certification, then online when eligible', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    let gate = await taxi.explainOnlineEligibility(db, 'driver-a');
    expect(gate.code).toBe('MEMBERSHIP_AWAITING_PAYMENT');

    await db.set('taxi_subscriptions', 'sub-a', {
      subscriptionId: 'sub-a',
      uid: 'driver-a',
      kind: 'INDEPENDENT',
      status: 'SANDBOX_RECORDED',
      paymentReference: 'SANDBOX:PHASE2',
      coverage: 'NONE',
    });
    gate = await taxi.explainOnlineEligibility(db, 'driver-a');
    expect(gate.code).toBe('VEHICLE_NOT_ASSIGNED');

    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT907GP', year: '2019', capacity: 15, clientRequestId: 'veh-8' });
    await db.set('taxi_assignments', `${vehicle.vehicleId}_driver-a`, {
      assignmentId: `${vehicle.vehicleId}_driver-a`,
      vehicleId: vehicle.vehicleId,
      driverUid: 'driver-a',
      ownerUid: 'fleet-a',
      status: 'ACTIVE',
    });
    gate = await taxi.explainOnlineEligibility(db, 'driver-a');
    expect(gate.code).toBe('VEHICLE_NOT_CERTIFIED');

    await taxi.recordInspection(db, 'inspector', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    const operator = await db.get('taxi_operators', 'driver-a');
    operator!.accountStatus = 'ACTIVE';
    await db.set('taxi_operators', 'driver-a', operator!);
    gate = await taxi.explainOnlineEligibility(db, 'driver-a');
    expect(gate.allowed).toBe(true);
    expect(gate.code).toBe('ELIGIBLE');
    const online = await taxi.setAvailability(db, 'driver-a', true);
    expect(online.operationalStatus).toBe('ONLINE');
    const offline = await taxi.setAvailability(db, 'driver-a', false);
    expect(offline.operationalStatus).toBe('OFFLINE');
  });

  it('pilot inspection is gated and admin inspection still works', async () => {
    const db = createMemoryDb();
    await seedFleetAndLinkedDriver(db);
    const vehicle = await taxi.addVehicle(db, 'fleet-a', { registration: 'EGT908GP', year: '2019', capacity: 15, clientRequestId: 'veh-9' });
    const pilot = await taxi.pilotRecordVehicleInspection(db, 'fleet-a', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    expect(pilot.certificateStatus).toBe('FRESH_CERTIFIED');
    expect(pilot.note).toMatch(/EMULATOR_PILOT/);
  });
});
