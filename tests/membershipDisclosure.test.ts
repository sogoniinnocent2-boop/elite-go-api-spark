import { createMemoryDb, TaxiDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';

async function fleet(db: TaxiDb, uid: string) {
  await taxi.registerOperator(db, uid, {
    accountKind: 'FLEET_OWNER',
    fullName: 'Disclosure Fleet Owner',
    businessName: 'Disclosure Fleet CC',
    phone: '0715555555',
    email: `${uid}@example.com`,
    identityDocumentType: 'PASSPORT',
    passportNumber: 'FN9876543',
    passportIssueCountry: 'MZ',
    nationality: 'MZ',
    passportExpiry: '2031-06-30',
    servicesRequested: ['LOCAL'],
    declarationAccepted: true,
    isTermsAccepted: true,
    isPrivacyAcknowledged: true,
    termsVersion: '1.0',
    privacyVersion: '1.0',
  });
  const owner = await db.get('taxi_operators', uid);
  owner!.applicationStatus = 'APPROVED';
  owner!.accountStatus = 'APPROVED_PENDING_PAYMENT';
  await db.set('taxi_operators', uid, owner!);
}

describe('membership disclosure (read-only, shown before any payment)', () => {
  it('states the independent amount, period, method and that nothing is charged automatically', async () => {
    const db = createMemoryDb();
    const d = await taxi.membershipDisclosure(db, 'nobody', 'INDEPENDENT');
    expect(d.amountCents).toBe(38000);
    expect(d.currency).toBe('ZAR');
    expect(d.period).toBe('MONTHLY');
    expect(d.automaticCharging).toBe(false);
    expect(d.status).toBe('NOT_STARTED');
    expect(d.method).toBe('STAFF_RECORDED_PAYMENT');
    expect(d.summary).toMatch(/R380\.00/);
    expect(d.summary).toMatch(/Nothing is charged automatically/);
  });

  it('charges a fleet per enrolled vehicle (R210 each) and creates no billing record', async () => {
    const db = createMemoryDb();
    await fleet(db, 'fleet-d');
    await taxi.addVehicle(db, 'fleet-d', { registration: 'AAA111GP', year: '2019', capacity: 15 });
    await taxi.addVehicle(db, 'fleet-d', { registration: 'BBB222GP', year: '2019', capacity: 15 });
    const before = (await db.list('taxi_subscriptions')).length;
    const d = await taxi.membershipDisclosure(db, 'fleet-d', 'FLEET_VEHICLE');
    expect(d.vehicleCount).toBe(2);
    expect(d.perVehicleCents).toBe(21000);
    expect(d.amountCents).toBe(42000);
    expect(d.summary).toMatch(/R420\.00/);
    expect(d.automaticCharging).toBe(false);
    expect((await db.list('taxi_subscriptions')).length).toBe(before);
  });

  it('never reports a stored ACTIVE/paid claim as paid', async () => {
    const db = createMemoryDb();
    await db.set('taxi_subscriptions', 'sub-x', { subscriptionId: 'sub-x', uid: 'u1', kind: 'INDEPENDENT', status: 'ACTIVE', paid: true, periodStart: Date.now(), periodEnd: Date.now() + 1000 });
    const d = await taxi.membershipDisclosure(db, 'u1', 'INDEPENDENT');
    expect(d.status).not.toBe('ACTIVE');
    expect(d.status).toBe('AWAITING_PAYMENT'); // no verified payment reference exists
  });
});
