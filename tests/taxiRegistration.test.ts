import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { EXPLICIT_TAXI_CONSENT } from './helpers/taxiConsentFixture';

describe('Elite Taxi registration', () => {
  it('stores experience and stays unapproved until review', async () => {
    const db = createMemoryDb();
    const saved = await taxi.registerOperator(db, 'op-1', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Lerato Dlamini',
      phone: '0720000000',
      email: 'lerato@example.com',
      saIdNumber: '8001015009087',
      servicesRequested: ['LOCAL', 'SCHOOL'],
      ...EXPLICIT_TAXI_CONSENT,
      experience: {
        yearsInTransport: '8 years',
        operatedMinibus: true,
        transportedLearners: true,
        areasServed: 'Boitekong and Rustenburg',
        narrative: 'I have loaded at Boitekong rank since 2018.',
      },
      documentMarks: { drivingLicence: true, prdp: true },
      accountStatus: 'ACTIVE',
      servicesApproved: ['SCHOOL'],
      documents: { drivingLicence: 'VERIFIED' },
    });
    expect(saved.accountStatus).toBe('UNDER_REVIEW');
    expect(saved.applicationStatus).toBe('SUBMITTED');
    expect(saved.servicesApproved).toEqual([]);
    expect(saved.servicesRequestedList).toEqual(['LOCAL', 'SCHOOL']);
    expect(saved.experience.narrative).toContain('Boitekong');
    expect(saved.experience.assessed).toBe(false);
    expect(saved.documents.drivingLicence).toBe('SUBMITTED');
    expect(saved.saIdNumber).toBe('••••9087');
    expect(saved.activationBlockedReason.toLowerCase()).not.toContain('active operator');

    const rejected = await taxi.reviewOperator(db, 'admin-1', 'op-1', {
      decision: 'REJECTED',
      reason: 'Operating licence was not supplied.',
    });
    expect(rejected.accountStatus).toBe('REJECTED');
    expect(rejected.reviewReason).toContain('Operating licence');
  });

  it('keeps passport letters, masks the number and refuses an expired passport', async () => {
    const db = createMemoryDb();
    const saved = await taxi.registerOperator(db, 'op-pp', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Tendai Moyo',
      phone: '0720000001',
      email: 'tendai@example.com',
      identityDocumentType: 'PASSPORT',
      passportNumber: 'zn 1234567',
      passportIssueCountry: 'zw',
      nationality: 'ZW',
      passportExpiry: '2099-01-31',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    expect(saved.identityDocumentType).toBe('PASSPORT');
    expect(saved.saIdNumber).toBe('');
    expect(saved.passportNumber).toBe('••••4567');
    expect(saved.passportIssueCountry).toBe('ZW');
    const stored = await db.get('taxi_operators', 'op-pp');
    expect(stored?.passportNumber).toBe('••••4567');
    expect(stored?.identityRef).toBe('op-pp');
    expect(JSON.stringify(stored)).not.toContain('ZN1234567');
    const restricted = await db.get('identity_private', 'op-pp');
    expect(restricted).toMatchObject({
      documentType: 'PASSPORT',
      number: 'ZN1234567',
      issuingCountryIso2: 'ZW',
      nationalityIso2: 'ZW',
      expiryDate: '2099-01-31',
    });

    expect(() => taxi.operatorIdentity({
      identityDocumentType: 'PASSPORT',
      passportNumber: 'ZN1234567',
      passportIssueCountry: 'ZW',
      nationality: 'ZW',
      passportExpiry: '2026-01-01',
    }, '2026-11-09')).toThrow(/expired/);
    expect(taxi.operatorIdentity({
      identityDocumentType: 'PASSPORT',
      passportNumber: 'ZN1234567',
      passportIssueCountry: 'ZW',
      nationality: 'ZW',
      passportExpiry: '2026-11-09',
    }, '2026-11-09').passportExpiry).toBe('2026-11-09');
  });

  it('creates a fleet record and keeps vehicle eligibility separate from approval', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-1', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Amina Naidoo',
      businessName: 'Naidoo Taxi CC',
      phone: '0730000000',
      email: 'fleet@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL', 'LONG_DISTANCE', 'WORK'],
      fleetSize: 4,
      ...EXPLICIT_TAXI_CONSENT,
    });
    const fleet = await db.get('taxi_fleets', 'fleet-1');
    expect(fleet?.businessName).toBe('Naidoo Taxi CC');
    const vehicle = await taxi.addVehicle(db, 'fleet-1', {
      registration: 'XYZ789NW', year: '2019',
      capacity: 14,
      makeModel: 'Toyota Quantum',
      servicesEligible: ['LOCAL', 'WORK'],
    });
    expect(vehicle.servicesEligible).toEqual(['LOCAL', 'WORK']);
    expect(vehicle.operatingStatus).toBe('INSPECTION_REQUIRED');
    const workspace = await passenger.myWorkspace(db, 'fleet-1');
    expect(workspace.operator?.accountStatus).toBe('UNDER_REVIEW');
    expect(workspace.vehicles).toHaveLength(1);
    expect(JSON.stringify(workspace)).not.toMatch(/850505/);
  });

  it('requires identity from every registration journey, including fleet owners', async () => {
    const db = createMemoryDb();
    await expect(
      taxi.registerOperator(db, 'fleet-noid', {
        accountKind: 'FLEET_OWNER',
        fullName: 'No Identity',
        businessName: 'Nobody CC',
        phone: '0730000009',
        email: 'noid@example.com',
        servicesRequested: ['LOCAL'],
        ...EXPLICIT_TAXI_CONSENT,
      })
    ).rejects.toMatchObject({ code: 'IDENTITY_REQUIRED' });
    await expect(
      taxi.registerOperator(db, 'op-badid', {
        accountKind: 'INDEPENDENT_DRIVER',
        fullName: 'Bad Checksum',
        phone: '0720000009',
        email: 'bad@example.com',
        saIdNumber: '8001015009088',
        servicesRequested: ['LOCAL'],
        ...EXPLICIT_TAXI_CONSENT,
      })
    ).rejects.toMatchObject({ code: 'SA_ID_CHECKSUM' });
  });

  it('locks a verified identity against silent replacement', async () => {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'op-lock', {
      accountKind: 'INDEPENDENT_DRIVER',
      fullName: 'Locked Person',
      phone: '0720000010',
      email: 'lock@example.com',
      saIdNumber: '8001015009087',
      servicesRequested: ['LOCAL'],
      ...EXPLICIT_TAXI_CONSENT,
    });
    const row = await db.get('taxi_operators', 'op-lock');
    await db.set('taxi_operators', 'op-lock', { ...row, documents: { ...(row?.documents ?? {}), identity: 'VERIFIED' } });
    await expect(
      taxi.registerOperator(db, 'op-lock', {
        accountKind: 'INDEPENDENT_DRIVER',
        fullName: 'Locked Person',
        phone: '0720000010',
        email: 'lock@example.com',
        saIdNumber: '9002025001089',
        servicesRequested: ['LOCAL'],
        ...EXPLICIT_TAXI_CONSENT,
      })
    ).rejects.toMatchObject({ code: 'IDENTITY_LOCKED' });
    expect((await db.get('identity_private', 'op-lock'))?.number).toBe('8001015009087');
  });
});
