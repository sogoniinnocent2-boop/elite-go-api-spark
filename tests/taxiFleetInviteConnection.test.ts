import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

const FLEET_ID = {
  saIdNumber: '8505055002083',
};

async function seedVerifiedFleet(db: ReturnType<typeof createMemoryDb>, uid = 'fleet-a') {
  await taxi.registerOperator(db, uid, {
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
  await taxi.reviewOperator(db, 'admin', uid, {
    documents: { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' },
    servicesApproved: ['LOCAL'],
  });
  return uid;
}

async function seedIndependentDriver(
  db: ReturnType<typeof createMemoryDb>,
  uid: string,
  phone: string,
  email: string,
  saIdNumber: string
) {
  await taxi.registerOperator(db, uid, {
    accountKind: 'INDEPENDENT_DRIVER',
    fullName: `Driver ${uid}`,
    phone,
    email,
    saIdNumber,
    dateOfBirth: saIdNumber.startsWith('80') ? '1980-01-01' : '1990-02-02',
    licenceNumber: 'L9',
    licenceCode: 'C1',
    prdpNumber: 'P9',
    licenceExpiry: '2099-12-31',
    prdpExpiry: '2099-12-31',
    servicesRequested: ['LOCAL'],
    ...EXPLICIT_TAXI_CONSENT,
  });
  return uid;
}

describe('fleet invitation connection (phase 1)', () => {
  it('A/B: fleet owner creates invitation and matched driver can retrieve it', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');

    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      phone: '0733333333',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-1',
    });
    expect(invite.invitationId).toBeTruthy();
    expect(invite.status).toBe('INVITED');
    expect(invite.fleetId).toBe('fleet-a');
    expect(invite.ownerUid).toBe('fleet-a');
    expect(invite.driverUid).toBe('driver-a');
    expect(String(invite.claimToken || '').length).toBeGreaterThan(20);

    const pending = await taxi.listPendingFleetInvitations(db, 'driver-a');
    expect(pending).toHaveLength(1);
    expect(pending[0].invitationId).toBe(invite.invitationId);
    expect(pending[0].businessName).toBe('Fleet A Taxis');
  });

  it('C: unrelated driver cannot accept invitation', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    await seedIndependentDriver(db, 'driver-b', '0744444444', 'driver-b@example.com', '9002025001089');
    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-2',
    });
    await expect(taxi.respondFleetInvitation(db, 'driver-b', invite.invitationId, true)).rejects.toMatchObject({
      code: 'NOT_YOUR_INVITE',
    });
  });

  it('D/I/J: correct driver accepts and fleet dashboard shows linked driver', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-3',
    });
    const accepted = await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
    expect(accepted.status).toBe('ACCEPTED');
    expect(accepted.relationship?.sponsoredByFleetId).toBe('fleet-a');
    expect(accepted.relationship?.driverUid).toBe('driver-a');

    const driver = await db.get('taxi_operators', 'driver-a');
    expect(driver?.sponsoredByFleetId).toBe('fleet-a');
    expect(driver?.fleetId).toBe('fleet-a');

    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.counts.activeAssignments).toBe(0);
    expect(desk.counts.linkedDrivers).toBe(1);
    expect(desk.counts.pendingInvitations).toBe(0);
    expect(desk.counts.driverApplications).toBe(0);
    expect(desk.linkedDrivers[0].operator.uid || desk.linkedDrivers[0].operator.operatorId).toBe('driver-a');
    expect(desk.invitations.find((row: any) => row.invitationId === invite.invitationId)?.status).toBe('ACCEPTED');
  });

  it('E: expired invitation is rejected', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-4',
    });
    const row = await db.get('taxi_driver_invitations', invite.invitationId);
    await db.set('taxi_driver_invitations', invite.invitationId, { ...row, expiresAt: Date.now() - 1000 });
    await expect(taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true)).rejects.toMatchObject({
      code: 'INVITE_EXPIRED',
    });
  });

  it('F/G: consumed invitation rejected; duplicate accept is idempotent', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-5',
    });
    const first = await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
    expect(first.replayed).toBe(false);
    const second = await taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, true);
    expect(second.status).toBe('ACCEPTED');
    expect(second.replayed).toBe(true);
    await expect(taxi.respondFleetInvitation(db, 'driver-a', invite.invitationId, false)).rejects.toMatchObject({
      code: 'INVITE_CONSUMED',
    });
  });

  it('H: non-fleet owner cannot create invitations', async () => {
    const db = createMemoryDb();
    await seedIndependentDriver(db, 'driver-only', '0733333333', 'driver-only@example.com', '8001015009087');
    await expect(
      taxi.inviteFleetDriver(db, 'driver-only', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
        email: 'someone@example.com',
        servicesRequested: ['LOCAL'],
        clientRequestId: 'invite-conn-6',
      })
    ).rejects.toMatchObject({ code: 'NOT_A_FLEET' });
  });

  it('K/L: pending invitation does not count as linked or assigned driver', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-conn-7',
    });
    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.counts.pendingInvitations).toBe(1);
    expect(desk.counts.linkedDrivers).toBe(0);
    expect(desk.counts.activeAssignments).toBe(0);
    expect(desk.counts.driverApplications).toBe(0);
  });

  it('idempotency: duplicate email submit with different clientRequestId replays same INVITED row', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');

    const first = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-dup-a',
    });
    expect(first.replayed).toBe(false);
    expect(String(first.claimToken || '').length).toBeGreaterThan(20);

    const second = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-dup-b',
    });
    expect(second.replayed).toBe(true);
    expect(second.invitationId).toBe(first.invitationId);
    expect(second.claimToken).toBeUndefined();

    const desk = await taxi.fleetDashboard(db, 'fleet-a');
    expect(desk.counts.pendingInvitations).toBe(1);
    expect(desk.invitations.filter((row: any) => row.status === 'INVITED')).toHaveLength(1);
  });

  it('idempotency: same clientRequestId replay does not mint a second token', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    const first = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'dup-client@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-same-client',
    });
    const second = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'dup-client@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-same-client',
    });
    expect(second.replayed).toBe(true);
    expect(second.invitationId).toBe(first.invitationId);
    expect(second.claimToken).toBeUndefined();
  });

  it('idempotency: re-invite allowed after expiry; expired row is marked EXPIRED', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    const first = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'reinvite@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-expire-1',
    });
    const row = await db.get('taxi_driver_invitations', first.invitationId);
    await db.set('taxi_driver_invitations', first.invitationId, { ...row, expiresAt: Date.now() - 1000 });

    const second = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'reinvite@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-expire-2',
    });
    expect(second.replayed).toBe(false);
    expect(second.invitationId).not.toBe(first.invitationId);
    expect(String(second.claimToken || '').length).toBeGreaterThan(20);

    const expired = await db.get('taxi_driver_invitations', first.invitationId);
    expect(expired?.status).toBe('EXPIRED');
  });

  it('idempotency: re-invite allowed after cancellation', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    const first = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'cancel-reinvite@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-cancel-1',
    });
    const row = await db.get('taxi_driver_invitations', first.invitationId);
    await db.set('taxi_driver_invitations', first.invitationId, { ...row, status: 'CANCELLED' });

    const second = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      email: 'cancel-reinvite@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-cancel-2',
    });
    expect(second.replayed).toBe(false);
    expect(second.invitationId).not.toBe(first.invitationId);
    expect(second.status).toBe('INVITED');
  });

  it('M/N/O: online succeeds only when eligible; membership and fleet-owner gates fire', async () => {
    const db = createMemoryDb();
    await seedVerifiedFleet(db);
    await seedIndependentDriver(db, 'driver-a', '0733333333', 'driver-a@example.com', '8001015009087');
    await taxi.reviewOperator(db, 'admin', 'driver-a', {
      documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
      servicesApproved: ['LOCAL'],
    });

    await expect(taxi.setAvailability(db, 'fleet-a', true)).rejects.toMatchObject({ code: 'FLEET_NOT_A_DRIVER' });
    await expect(taxi.setAvailability(db, 'driver-a', true)).rejects.toMatchObject({
      code: 'MEMBERSHIP_AWAITING_PAYMENT',
    });

    const offline = await taxi.setAvailability(db, 'driver-a', false);
    expect(offline.operationalStatus).toBe('OFFLINE');
    expect(offline.online).toBe(false);

    const still = await db.get('taxi_operators', 'driver-a');
    expect(still?.operationalStatus).toBe('OFFLINE');
  });
});
