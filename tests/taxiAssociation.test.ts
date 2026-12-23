import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as associations from '../src/taxi/associations';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

describe('taxi associations and fleet invite claim', () => {
  it('keeps association membership distinct from fleet ownership', async () => {
    const db = createMemoryDb();
    const assoc = await associations.registerAssociation(db, 'assoc-admin', {
      name: 'Rustenburg Taxi Association',
      region: 'North West',
      contactPhone: '0710000001',
      contactEmail: 'admin@rta.example',
    });
    expect(assoc.registrationReference).toMatch(/^EGA-/);
    expect(assoc.status).toBe('PENDING_INTERNAL_REVIEW');

    await taxi.registerOperator(db, 'fleet-1', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet Owner',
      businessName: 'Fleet One CC',
      companyRegistration: 'K2024/001',
      phone: '0711111111',
      email: 'fleet@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    await taxi.registerOperator(db, 'driver-1', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Driver One',
      phone: '0722222222',
      email: 'driver@example.com',
      saIdNumber: '8001015009087',
      dateOfBirth: '1980-01-01',
      licenceNumber: 'L1',
      licenceCode: 'C1',
      prdpNumber: 'P1',
      licenceExpiry: '2099-12-31',
      prdpExpiry: '2099-12-31',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });

    const fleetApply = await associations.applyAssociationMembership(db, 'fleet-1', {
      associationId: assoc.associationId,
      subjectKind: 'FLEET',
      reason: 'Fleet affiliation',
    });
    expect(fleetApply.status).toBe('PENDING');
    expect(fleetApply.subjectKind).toBe('FLEET');

    const driverApply = await associations.applyAssociationMembership(db, 'driver-1', {
      associationId: assoc.associationId,
      reason: 'Driver membership',
    });
    expect(driverApply.subjectKind).toBe('DRIVER');

    const approved = await associations.reviewAssociationMembership(db, 'assoc-admin', driverApply.membershipId, {
      decision: 'ACTIVE',
    });
    expect(approved.status).toBe('ACTIVE');
    expect(approved.membershipReference).toMatch(/^M-/);

    await expect(
      associations.reviewAssociationMembership(db, 'fleet-1', driverApply.membershipId, { decision: 'SUSPENDED' })
    ).rejects.toMatchObject({ code: 'NOT_ASSOCIATION_ADMIN' });

    const credential = await associations.issueMembershipCredential(db, 'assoc-admin', driverApply.membershipId);
    expect(credential.claimToken.length).toBeGreaterThan(20);
    const verified = await associations.verifyMembershipCredential(db, 'marshal-1', credential.claimToken);
    expect(verified.valid).toBe(true);
    expect(verified.membership.status).toBe('ACTIVE');
  });

  it('reviews fleet owners on business docs and supports same-account invite claim tokens', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-a', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet A Owner',
      businessName: 'Fleet A Taxis',
      companyRegistration: 'K2024/100',
      phone: '0711111111',
      email: 'a@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const reviewed = await taxi.reviewOperator(db, 'admin', 'fleet-a', {
      documents: { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' },
      servicesApproved: ['LOCAL'],
    });
    expect(reviewed.accountStatus).toBe('APPROVED_PENDING_PAYMENT');

    await taxi.registerOperator(db, 'driver-a', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Driver A',
      phone: '0733333333',
      email: 'driver-a@example.com',
      saIdNumber: '8001015009087',
      dateOfBirth: '1980-01-01',
      licenceNumber: 'L9',
      licenceCode: 'C1',
      prdpNumber: 'P9',
      licenceExpiry: '2099-12-31',
      prdpExpiry: '2099-12-31',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });

    const invite = await taxi.inviteFleetDriver(db, 'fleet-a', {
    licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
      phone: '0733333333',
      email: 'driver-a@example.com',
      servicesRequested: ['LOCAL'],
      clientRequestId: 'invite-1',
    });
    const claimToken = String(invite.claimToken || '');
    expect(claimToken.length).toBeGreaterThan(20);
    expect(invite.qrPayload).toContain('fleet-invite/claim');

    const pending = await taxi.listPendingFleetInvitations(db, 'driver-a');
    expect(pending).toHaveLength(1);

    const claimed = await taxi.claimFleetInvitationByToken(db, 'driver-a', claimToken, true);
    expect(claimed.status).toBe('ACCEPTED');
    const driver = await db.get('taxi_operators', 'driver-a');
    expect(driver?.sponsoredByFleetId).toBe('fleet-a');
    expect(driver?.uid || driver?.operatorId).toBe('driver-a');

    await expect(taxi.claimFleetInvitationByToken(db, 'driver-a', claimToken, true)).rejects.toMatchObject({
      code: 'INVITE_NOT_FOUND',
    });
  });

  it('allows emulator pilot self-review only in pilot runtime', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-p', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Pilot Fleet',
      businessName: 'Pilot Fleet CC',
      companyRegistration: 'K2024/999',
      phone: '0719999999',
      email: 'pilot-fleet@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const reviewed = await taxi.pilotSelfReviewOperator(db, 'fleet-p');
    expect(reviewed.accountStatus).toBe('APPROVED_PENDING_PAYMENT');
  });
});
