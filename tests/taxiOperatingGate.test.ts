/**
 * Taxi strict operating gate. Taxi eligibility is INDEPENDENT of Elite Driver approval, per document and per vehicle.
 * Real engine code; taxi data in the in-memory TaxiDb, operating-licence state in the Firestore emulator.
 * Labelled honestly: engine/API-level tests (no browser, no device).
 */
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { COL, operatorComplianceOutstanding } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { db as firestore } from '../src/config/firebase';
import { OP_LICENCE_STATE, vehicleKey } from '../src/services/renewals/renewalService';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;
const run = `tg${Date.now().toString(36)}`;
const TRAVEL_DATE = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

describe('operatorComplianceOutstanding (pure)', () => {
  const ok = { accountKind: 'INDEPENDENT_DRIVER', documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' }, licenceExpiry: '2099-01-01', prdpExpiry: '2099-01-01' };

  it('a fully verified, in-date operator has nothing outstanding', () => {
    expect(operatorComplianceOutstanding(ok, '2026-12-10')).toEqual([]);
  });
  it.each(['identity', 'drivingLicence', 'prdp', 'operatingLicence'])('%s: every non-VERIFIED state blocks, and uploaded/awaiting is not approved', (key) => {
    for (const state of ['NOT_STARTED', 'SUBMITTED', 'PENDING', 'UNDER_REVIEW', 'REJECTED', 'EXPIRED', 'MISSING', 'WHATEVER']) {
      const out = operatorComplianceOutstanding({ ...ok, documents: { ...ok.documents, [key]: state } }, '2026-12-10');
      expect(out.map((o) => o.document)).toContain(key);
      expect(out.every((o) => o.message.length > 10)).toBe(true);
    }
    const awaiting = operatorComplianceOutstanding({ ...ok, documents: { ...ok.documents, [key]: 'SUBMITTED' } }, '2026-12-10')[0];
    expect(awaiting.message).toMatch(/waiting for approval\. Uploading is not enough/);
    expect(awaiting.code).toMatch(/AWAITING_REVIEW$/);
    expect(operatorComplianceOutstanding({ ...ok, documents: { ...ok.documents, [key]: 'REJECTED' } }, '2026-12-10')[0].message).toMatch(/rejected/);
  });
  it('a missing document map blocks everything (nothing is assumed)', () => {
    expect(operatorComplianceOutstanding({ accountKind: 'INDEPENDENT_DRIVER', licenceExpiry: '2099-01-01', prdpExpiry: '2099-01-01' }, '2026-12-10')).toHaveLength(4);
  });
  it('missing, malformed and past expiry dates all block', () => {
    expect(operatorComplianceOutstanding({ ...ok, licenceExpiry: '' }, '2026-12-10').map((o) => o.code)).toContain('LICENCE_EXPIRY_MISSING');
    expect(operatorComplianceOutstanding({ ...ok, prdpExpiry: undefined }, '2026-12-10').map((o) => o.code)).toContain('PRDP_EXPIRY_MISSING');
    expect(operatorComplianceOutstanding({ ...ok, licenceExpiry: 'next year' }, '2026-12-10').map((o) => o.code)).toContain('LICENCE_EXPIRY_MISSING');
    expect(operatorComplianceOutstanding({ ...ok, licenceExpiry: '2026-12-09' }, '2026-12-10').map((o) => o.code)).toContain('LICENCE_EXPIRED');
    expect(operatorComplianceOutstanding({ ...ok, prdpExpiry: '2026-01-01' }, '2026-12-10').map((o) => o.code)).toContain('PRDP_EXPIRED');
    expect(operatorComplianceOutstanding({ ...ok, licenceExpiry: '2026-12-10' }, '2026-12-10')).toEqual([]); // valid through its expiry day
  });
  it('an expired passport blocks; no operator blocks', () => {
    expect(operatorComplianceOutstanding({ ...ok, identityDocumentType: 'PASSPORT', passportExpiry: '2026-01-01' }, '2026-12-10').map((o) => o.code)).toContain('IDENTITY_DOCUMENT_EXPIRED');
    expect(operatorComplianceOutstanding(null)[0].code).toBe('OPERATOR_NOT_FOUND');
  });
  it('fleet owners do not operate, so driver documents do not apply to them', () => {
    expect(operatorComplianceOutstanding({ accountKind: 'FLEET_OWNER', documents: {} }, '2026-12-10')).toEqual([]);
  });
});

describe('go-online gate (engine)', () => {
  it('a fully compliant operator with a certified vehicle may go online', async () => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-ok');
    expect((await taxi.explainOnlineEligibility(db, 'op-ok')).allowed).toBe(true);
    expect((await taxi.setAvailability(db, 'op-ok', true)).online).toBe(true);
  });

  it.each([
    ['identity', 'REJECTED'],
    ['drivingLicence', 'SUBMITTED'],
    ['prdp', 'NOT_STARTED'],
    ['operatingLicence', 'EXPIRED'],
  ])('%s=%s keeps the operator OFFLINE, and a direct setAvailability call is refused', async (key, state) => {
    const db = createMemoryDb();
    await seedCompliantTaxiOperator(db, 'op-x');
    const op = (await db.get(COL.operators, 'op-x'))!;
    op.documents[key] = state;
    await db.set(COL.operators, 'op-x', op);
    const gate = await taxi.explainOnlineEligibility(db, 'op-x');
    expect(gate.allowed).toBe(false);
    expect((gate as any).outstanding.map((o: any) => o.document)).toContain(key);
    await expect(taxi.setAvailability(db, 'op-x', true)).rejects.toMatchObject({ status: 403, code: gate.code });
    expect((await db.get(COL.operators, 'op-x'))!.operationalStatus).not.toBe('ONLINE');
  });

  it('expired licence / PrDP / missing dates block going online', async () => {
    for (const [patch, code] of [
      [{ licenceExpiry: '2020-01-01' }, 'LICENCE_EXPIRED'],
      [{ prdpExpiry: '2020-01-01' }, 'PRDP_EXPIRED'],
      [{ licenceExpiry: '' }, 'LICENCE_EXPIRY_MISSING'],
    ] as const) {
      const db = createMemoryDb();
      await seedCompliantTaxiOperator(db, 'op-d');
      await db.set(COL.operators, 'op-d', { ...(await db.get(COL.operators, 'op-d')), ...patch });
      expect((await taxi.explainOnlineEligibility(db, 'op-d')).code).toBe(code);
    }
  });

  it('Elite Driver approval never approves a Taxi: an eligible Driver uid with a non-compliant Taxi profile stays blocked', async () => {
    const db = createMemoryDb();
    // The Driver side is entirely separate data (users/{uid}); the Taxi gate reads only taxi operator + vehicle records.
    await seedCompliantTaxiOperator(db, 'both-roles');
    const op = (await db.get(COL.operators, 'both-roles'))!;
    op.documents.prdp = 'SUBMITTED';
    await db.set(COL.operators, 'both-roles', op);
    expect((await taxi.explainOnlineEligibility(db, 'both-roles')).allowed).toBe(false);
  });

  it('vehicle not Fresh certified blocks even when every personal document is verified', async () => {
    const db = createMemoryDb();
    const { vehicleId } = await seedCompliantTaxiOperator(db, 'op-v');
    const v = (await db.get(COL.vehicles, vehicleId))!;
    await db.set(COL.vehicles, vehicleId, { ...v, freshCertified: false, operatingStatus: 'INSPECTION_REQUIRED' });
    expect((await taxi.explainOnlineEligibility(db, 'op-v')).code).toBe('VEHICLE_NOT_CERTIFIED');
    await db.set(COL.vehicles, vehicleId, { ...v, criticalDefectOpen: true });
    expect((await taxi.explainOnlineEligibility(db, 'op-v')).allowed).toBe(false);
  });
});

maybe('per-vehicle operating licence + accept/start gates (emulator for licence state)', () => {
  const putLicence = (vehicleId: string, approvedExpiry: string) =>
    firestore.collection(OP_LICENCE_STATE).doc(vehicleKey('TAXI_VEHICLE', vehicleId)).set({ approvedRecordId: 'r', approvedExpiry, lastDecision: 'APPROVED', updatedAt: Date.now() });

  it('an expired operating licence blocks going online for THAT vehicle; a valid one does not', async () => {
    const db = createMemoryDb();
    const { vehicleId } = await seedCompliantTaxiOperator(db, `${run}-ol`, { vehicleId: `${run}-v-ol` });
    await putLicence(vehicleId, '2020-01-01');
    const gate = await taxi.explainOnlineEligibility(db, `${run}-ol`);
    expect(gate.allowed).toBe(false);
    expect(gate.code).toBe('OPERATING_LICENCE_EXPIRED');
    await expect(taxi.setAvailability(db, `${run}-ol`, true)).rejects.toMatchObject({ status: 403, code: 'OPERATING_LICENCE_EXPIRED' });
    await putLicence(vehicleId, '2099-01-01');
    expect((await taxi.explainOnlineEligibility(db, `${run}-ol`)).allowed).toBe(true);
  });

  it('fleet: one vehicle blocked while another stays eligible; one vehicle never vouches for another', async () => {
    const db = createMemoryDb();
    const owner = `${run}-fleet`;
    await db.set(COL.operators, owner, { uid: owner, operatorId: owner, accountKind: 'FLEET_OWNER', accountStatus: 'ACTIVE', documents: {} });
    const mk = async (driver: string, vehicleId: string, certified: boolean) => {
      await seedCompliantTaxiOperator(db, driver, { vehicleId: `${vehicleId}-own` });
      await db.set(COL.vehicles, `${vehicleId}-own`, { vehicleId: `${vehicleId}-own`, ownerUid: driver, operatingStatus: 'REMOVED' }); // drop the helper's own vehicle
      await db.set(COL.vehicles, vehicleId, { vehicleId, ownerUid: owner, fleetId: owner, operatingStatus: certified ? 'FRESH_CERTIFIED' : 'INSPECTION_REQUIRED', freshCertified: certified, criticalDefectOpen: false });
      await db.set(COL.assignments, `${vehicleId}_${driver}`, { vehicleId, driverUid: driver, ownerUid: owner, status: 'ACTIVE' });
    };
    await mk(`${run}-d1`, `${run}-fv1`, true);
    await mk(`${run}-d2`, `${run}-fv2`, false);
    await putLicence(`${run}-fv1`, '2099-01-01');
    expect((await taxi.explainOnlineEligibility(db, `${run}-d1`)).allowed).toBe(true);
    const d2 = await taxi.explainOnlineEligibility(db, `${run}-d2`);
    expect(d2.allowed).toBe(false);
    expect(d2.code).toBe('VEHICLE_NOT_CERTIFIED');
    // fleet 'subscription' / business approval is irrelevant: expiring v1's licence now blocks d1 only
    await putLicence(`${run}-fv1`, '2020-01-01');
    expect((await taxi.explainOnlineEligibility(db, `${run}-d1`)).code).toBe('OPERATING_LICENCE_EXPIRED');
  });

  it('accepting a passenger is re-checked on the backend; a document that expired while ONLINE takes the operator offline and is audited', async () => {
    const db = createMemoryDb();
    const uid = `${run}-acc`;
    const { vehicleId } = await seedCompliantTaxiOperator(db, uid, { services: ['LOCAL'], vehicleId: `${run}-v-acc` });
    await putLicence(vehicleId, '2099-01-01');
    await db.set(COL.departures, 'dep_acc', {
      departureId: 'dep_acc', serviceType: 'LOCAL', status: 'PUBLISHED', operatorUid: uid, vehicleId, operatorName: 'Op', driverVerified: true,
      origin: 'A', destination: 'B', farePerPassengerCents: 1500, departureTime: '07:30', travelDate: TRAVEL_DATE, acceptedSeatCount: 0,
      seats: [{ number: '1', row: 1, status: 'AVAILABLE' }, { number: '2', row: 1, status: 'AVAILABLE' }],
    });
    await taxi.setAvailability(db, uid, true);
    const r1 = await passenger.createLocalRequest(db, 'pax-1', { departureId: 'dep_acc', seatCount: 1, passengerName: 'Amina' });
    const r2 = await passenger.createLocalRequest(db, 'pax-2', { departureId: 'dep_acc', seatCount: 1, passengerName: 'Bongani' });
    expect((await passenger.acceptLocalRequest(db, uid, r1.bookingId)).status).toBe('CONFIRMED');

    // The PrDP is rejected/expires while the driver is online
    const op = (await db.get(COL.operators, uid))!;
    op.documents.prdp = 'EXPIRED';
    await db.set(COL.operators, uid, op);
    await expect(passenger.acceptLocalRequest(db, uid, r2.bookingId)).rejects.toMatchObject({ status: 403 });
    expect((await db.get(COL.bookings, r2.bookingId))!.status).not.toBe('CONFIRMED');
    const after = (await db.get(COL.operators, uid))!;
    expect(after.operationalStatus).toBe('OFFLINE');
    expect(after.availabilityNote).toMatch(/Taken offline automatically/);
    const audit = (await db.list(COL.audit)).map((r) => r.data);
    expect(audit.some((a) => a.action === 'AUTO_OFFLINE_COMPLIANCE' && a.details.operatorUid === uid)).toBe(true);
    // ...and cannot start the trip either
    await expect(taxi.markDeparted(db, uid, 'dep_acc')).rejects.toMatchObject({ status: 403 });
    // renewal restores eligibility only after genuine verification
    op.documents.prdp = 'VERIFIED';
    await db.set(COL.operators, uid, op);
    expect((await taxi.explainOnlineEligibility(db, uid)).allowed).toBe(true);
  });

  it('an expired vehicle operating licence blocks accepting a passenger and starting the trip', async () => {
    const db = createMemoryDb();
    const uid = `${run}-acc2`;
    const { vehicleId } = await seedCompliantTaxiOperator(db, uid, { services: ['LOCAL'], vehicleId: `${run}-v-acc2` });
    await putLicence(vehicleId, '2099-01-01');
    await db.set(COL.departures, 'dep_acc2', {
      departureId: 'dep_acc2', serviceType: 'LOCAL', status: 'PUBLISHED', operatorUid: uid, vehicleId, operatorName: 'Op', driverVerified: true,
      origin: 'A', destination: 'B', farePerPassengerCents: 1500, departureTime: '07:30', travelDate: TRAVEL_DATE, acceptedSeatCount: 0,
      seats: [{ number: '1', row: 1, status: 'AVAILABLE' }],
    });
    const r = await passenger.createLocalRequest(db, 'pax-3', { departureId: 'dep_acc2', seatCount: 1, passengerName: 'Cebo' });
    await putLicence(vehicleId, '2020-01-01');
    await expect(passenger.acceptLocalRequest(db, uid, r.bookingId)).rejects.toMatchObject({ status: 403, code: 'OPERATING_LICENCE_EXPIRED' });
    await expect(taxi.markDeparted(db, uid, 'dep_acc2')).rejects.toMatchObject({ status: 403, code: 'OPERATING_LICENCE_EXPIRED' });
  });
});

describe('alternate routes into ONLINE', () => {
  const body = {
    accountKind: 'INDEPENDENT_DRIVER', fullName: 'Alt Route', phone: '0720000000', email: 'alt@example.com', saIdNumber: '8001015009087',
    servicesRequested: ['LOCAL'], declarationAccepted: true, isTermsAccepted: true, isPrivacyAcknowledged: true, termsVersion: '1.0', privacyVersion: '1.0', licenceExpiry: '2099-12-31', prdpExpiry: '2099-12-31',
  };
  it('a registration or re-registration body can never set the operational status or approve the account', async () => {
    const db = createMemoryDb();
    const saved = await taxi.registerOperator(db, 'op-alt', { ...body, operationalStatus: 'ONLINE', accountStatus: 'ACTIVE', applicationStatus: 'APPROVED', servicesApproved: ['LOCAL'], documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' } });
    expect(saved.operationalStatus).not.toBe('ONLINE');
    expect(saved.accountStatus).toBe('UNDER_REVIEW');
    const again = await taxi.registerOperator(db, 'op-alt', { ...body, operationalStatus: 'ONLINE', accountStatus: 'ACTIVE' });
    expect((await db.get(COL.operators, 'op-alt'))!.operationalStatus).not.toBe('ONLINE');
    expect(again.accountStatus).not.toBe('ACTIVE');
  });
  it('setting a break never makes an ineligible operator ONLINE, and going online afterwards is still gated', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-alt', body);
    const { setBreak } = await import('../src/taxi/journey');
    await setBreak(db, 'op-alt', Date.now() + 60_000);
    expect((await db.get(COL.operators, 'op-alt'))!.operationalStatus).toBe('ON_BREAK');
    await expect(taxi.setAvailability(db, 'op-alt', true)).rejects.toMatchObject({ status: 403 });
    expect((await db.get(COL.operators, 'op-alt'))!.operationalStatus).not.toBe('ONLINE');
  });
  it('a Driver (Elite Driver) approval is not Taxi approval: no operator record means no availability', async () => {
    const db = createMemoryDb();
    await expect(taxi.setAvailability(db, 'approved-elite-driver', true)).rejects.toMatchObject({ status: 404 });
  });
});

describe('fleet vehicle-by-vehicle compliance overview', () => {
  it('fleet approval never makes a vehicle operable, and one vehicle never vouches for another', async () => {
    const db = createMemoryDb();
    await db.set(COL.fleets, 'owner-1', { fleetId: 'fleet-1', ownerUid: 'owner-1', applicationStatus: 'APPROVED', accountStatus: 'ACTIVE' });
    await db.set(COL.vehicles, 'veh-ok', { vehicleId: 'veh-ok', ownerUid: 'owner-1', fleetId: 'fleet-1', registration: 'OK1 GP', operatingStatus: 'FRESH_CERTIFIED', freshCertified: true, criticalDefectOpen: false });
    await db.set(COL.vehicles, 'veh-docs-only', { vehicleId: 'veh-docs-only', ownerUid: 'owner-1', fleetId: 'fleet-1', registration: 'DOC2 GP', operatingStatus: 'SUBMITTED', documents: { licenceDisc: 'VERIFIED', roadworthy: 'VERIFIED' } });
    await db.set(COL.vehicles, 'veh-new', { vehicleId: 'veh-new', ownerUid: 'owner-1', fleetId: 'fleet-1', registration: 'NEW3 GP', operatingStatus: 'NOT_STARTED' });
    const r = await taxi.fleetVehicleCompliance(db, 'owner-1');
    const byId = Object.fromEntries(r.vehicles.map((v: any) => [v.vehicleId, v]));
    expect(byId['veh-ok'].operable).toBe(true);
    expect(byId['veh-docs-only'].operable).toBe(false);
    expect(byId['veh-docs-only'].blockCode).toBe('VEHICLE_NOT_CERTIFIED');
    expect(byId['veh-new'].operable).toBe(false);
    expect(r.summary).toEqual({ total: 3, operable: 1, blocked: 2 });
    expect(r.note).toMatch(/does not make a vehicle eligible/);
  });
  it('another owner cannot see the fleet', async () => {
    const db = createMemoryDb();
    await db.set(COL.fleets, 'owner-1', { fleetId: 'fleet-1', ownerUid: 'owner-1' });
    await expect(taxi.fleetVehicleCompliance(db, 'someone-else')).rejects.toMatchObject({ status: 404 });
  });
});
