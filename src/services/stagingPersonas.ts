import crypto from 'crypto';
import { sql } from '../db/postgres';
import { getDocumentStore } from '../db/documentStore';
import { Timestamp } from '../db/documentTypes';
import { createAccount, findUserByEmail, identityAdmin, revokeAllSessions, setPassword, UserRow } from '../auth/authService';
import { STAGING_TEST_FIXTURE_LABEL, stagingFixtureEligibilityNote, stagingTestFixturesEnabled } from './stagingTestFixture';

export const PERSONAS = ['ADMIN', 'ELITE_DRIVER', 'TAXI_DRIVER', 'FLEET_OWNER', 'PASSENGER'] as const;
type Persona = (typeof PERSONAS)[number];

const ROLE: Record<Persona, string> = {
  ADMIN: 'PASSENGER',
  ELITE_DRIVER: 'DRIVER',
  TAXI_DRIVER: 'TAXI_DRIVER',
  FLEET_OWNER: 'FLEET_OWNER',
  PASSENGER: 'PASSENGER',
};

const emailFor = (p: Persona) => `staging-${p.toLowerCase().replace('_', '-')}@test.elitego.invalid`;
const marker = () => ({
  stagingTestFixture: true,
  stagingTestData: true,
  stagingFixtureLabel: STAGING_TEST_FIXTURE_LABEL,
  stagingFixtureDashboardAccess: true,
});

function assertStaging() {
  if (!stagingTestFixturesEnabled()) throw Object.assign(new Error('Staging test accounts are only available in staging.'), { status: 403 });
}

async function seed(persona: Persona, user: UserRow) {
  const db = getDocumentStore();
  const now = Date.now();
  const ts = Timestamp.fromMillis(now);
  const legal = (await db.doc('config/legal').get()).raw() || {};
  const uid = user.uid;
  const name = `Test ${persona.replace('_', ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())}`;
  const phone = `+2770000${String(PERSONAS.indexOf(persona) + 1000)}`;
  const profile: Record<string, any> = {
    uid,
    fullName: name,
    firstName: 'Test',
    surname: name.slice(5),
    email: user.email,
    phone,
    role: ROLE[persona],
    verificationStatus: 'PENDING',
    identityVerificationStatus: 'PENDING_REVIEW',
    emailVerificationStatus: 'VERIFIED',
    phoneVerificationStatus: 'UNVERIFIED',
    isTermsAccepted: true,
    termsConsent: { version: legal.activeTermsVersion || '1.0', acceptedAt: ts },
    privacyAcknowledgement: { version: legal.activePrivacyNoticeVersion || '1.0', acknowledgedAt: ts },
    createdAt: ts,
    updatedAt: ts,
    ...marker(),
  };
  if (persona === 'ELITE_DRIVER') {
    profile.isOnline = false;
    profile.vehicleInfo = {
      make: 'Toyota', model: 'Corolla', year: '2018', color: 'Silver', registrationNumber: 'TEST001GP',
      vehicleType: 'SEDAN', passengerCapacity: 4, vehicleApprovalStatus: 'PENDING', eliteScanStatus: 'PENDING',
    };
  }
  const batch = db.batch();
  if (persona !== 'ADMIN') batch.set(db.doc(`users/${uid}`), profile);
  batch.set(db.doc(`user_notifications/${uid}/items/welcome`), {
    title: 'Staging test account',
    body: 'This is a read-only staging test account for exploring dashboards.',
    type: 'STAGING_TEST',
    read: false,
    createdAt: now,
  });
  if (persona === 'PASSENGER') {
    batch.set(db.doc(`users/${uid}/savedPlaces/HOME`), {
      id: 'HOME', title: 'Test Home', address: 'Sandton City, Sandton, Johannesburg',
      latitude: -26.1076, longitude: 28.0567, placeType: 'HOME', createdAt: now, updatedAt: now,
    });
    batch.set(db.doc(`users/${uid}/emergencyContacts/test-contact`), {
      contactId: 'test-contact', name: 'Test Contact', phone: '+27700009999', relationship: 'Friend', createdAt: now,
    });
  }
  if (persona === 'TAXI_DRIVER' || persona === 'FLEET_OWNER') {
    const fleet = persona === 'FLEET_OWNER';
    batch.set(db.doc(`taxi_operators/${uid}`), {
      operatorId: uid, uid, accountKind: fleet ? 'FLEET_OWNER' : 'INDEPENDENT_DRIVER', fullName: name, email: user.email, phone,
      applicationReference: `TEST-${persona}`, businessName: fleet ? 'Staging Test Fleet' : '',
      documents: { personal: 'SUBMITTED', identity: 'NOT_STARTED', drivingLicence: 'NOT_STARTED', prdp: 'NOT_STARTED' },
      servicesRequestedList: ['LOCAL'], servicesApproved: [], accountStatus: 'UNDER_REVIEW', applicationStatus: 'SUBMITTED',
      activationBlockedReason: stagingFixtureEligibilityNote(), stagingTestData: true, createdAt: now, updatedAt: now,
    });
    if (fleet) {
      batch.set(db.doc(`taxi_fleets/${uid}`), {
        fleetId: uid, ownerUid: uid, ownerName: name, businessName: 'Staging Test Fleet', phone, email: user.email,
        applicationReference: 'TEST-FLEET', applicationStatus: 'SUBMITTED', accountStatus: 'UNDER_REVIEW',
        documents: { businessRegistration: 'NOT_STARTED' }, outstanding: [], stagingTestData: true, createdAt: now, updatedAt: now,
      });
    }
    const vehicleId = `test_veh_${uid}`;
    batch.set(db.doc(`taxi_vehicles/${vehicleId}`), {
      vehicleId, ownerUid: uid, fleetId: fleet ? uid : null, registration: fleet ? 'TESTFLT1' : 'TESTTXI1',
      makeModel: 'Toyota Quantum', year: '2019', colour: 'White', capacity: 14, vehicleClass: 'MINIBUS',
      serviceType: 'LOCAL', servicesEligible: [], operatingStatus: 'INSPECTION_REQUIRED', freshCertified: false,
      criticalDefectOpen: false, photoCount: 0, stagingTestData: true, createdAt: now,
    });
    if (fleet) {
      const applicationId = `test_drv_${uid}`;
      batch.set(db.doc(`taxi_sponsored_drivers/${applicationId}`), {
        applicationId, fleetId: uid, ownerUid: uid, sponsoredByFleetId: uid,
        fullName: 'Test Fleet Driver', phone: '+27700008888', email: 'staging-fleet-driver@test.elitego.invalid',
        fleetRelationship: 'FLEET_DRIVER', accountKind: 'FLEET_DRIVER_APPLICATION',
        applicationStatus: 'AWAITING_DRIVER_CONSENT', accountState: 'INVITED', verificationStatus: 'NOT_STARTED',
        assignmentStatus: 'UNASSIGNED', requestedVehicleId: vehicleId,
        consent: { ownerConfirmed: true, driverConsent: false, driverConsentAt: null },
        documents: { identity: 'NOT_STARTED', drivingLicence: 'NOT_STARTED', prdp: 'NOT_STARTED' },
        stagingTestData: true, createdAt: now, updatedAt: now,
      });
    }
  }
  if (persona === 'ADMIN') {
    batch.set(db.doc(`admin_users/${uid}`), {
      uid, email: user.email, role: 'OPERATIONS_ADMIN', status: 'ACTIVE', isActive: true, stagingTestData: true, assignedAt: now,
    });
  }
  await batch.commit();
}

async function clear(uid: string) {
  const db = getDocumentStore();
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await db.recursiveDelete(db.doc(`user_notifications/${uid}`));
  await db.doc(`taxi_vehicles/test_veh_${uid}`).delete();
  await db.doc(`taxi_sponsored_drivers/test_drv_${uid}`).delete();
  await db.doc(`taxi_fleets/${uid}`).delete();
  await db.doc(`taxi_operators/${uid}`).delete();
  await db.doc(`admin_users/${uid}`).delete();
  const quotes = await db.collection('fareQuotes').where('passengerUid', '==', uid).get();
  for (const quote of quotes.docs) await quote.ref.delete();
}

/** Creates or resets the five staging personas. Passwords are returned once and never stored in plain text. */
export async function provisionStagingPersonas(actorUid: string, rotatePasswords: boolean) {
  assertStaging();
  const actor = (await sql<{ id: string }>('SELECT id FROM users WHERE uid = $1', [actorUid])).rows[0];
  const out: Array<{ persona: Persona; email: string; uid: string; password?: string }> = [];
  for (const persona of PERSONAS) {
    const email = emailFor(persona);
    let user = await findUserByEmail(email);
    let password: string | undefined;
    if (user && !user.staging_test_account) throw Object.assign(new Error('Refusing to modify a non-test account.'), { status: 409 });
    if (!user) {
      password = crypto.randomBytes(12).toString('base64url');
      user = await createAccount({ email, password, displayName: `Test ${persona}`, emailVerified: true, stagingTestAccount: true });
    } else {
      await revokeAllSessions(user.id, 'FIXTURE_RESET');
      if (rotatePasswords) {
        password = crypto.randomBytes(12).toString('base64url');
        await setPassword(user.id, password);
      }
      await clear(user.uid);
    }
    if (persona === 'ADMIN') await identityAdmin.setCustomUserClaims(user.uid, { admin: true, role: 'OPERATIONS_ADMIN' });
    await seed(persona, user);
    await sql(
      `INSERT INTO staging_test_fixtures(user_id, enabled, dashboard_access, persona, reset_at, created_by)
       VALUES ($1, true, true, $2, now(), $3)
       ON CONFLICT (user_id) DO UPDATE SET enabled = true, dashboard_access = true, persona = EXCLUDED.persona, reset_at = now()`,
      [user.id, persona, actor?.id || null]
    );
    out.push({ persona, email, uid: user.uid, ...(password ? { password } : {}) });
  }
  return { label: STAGING_TEST_FIXTURE_LABEL, note: stagingFixtureEligibilityNote(), personas: out };
}

export async function listStagingPersonas() {
  assertStaging();
  const r = await sql(
    `SELECT f.persona, u.email, u.uid, f.enabled, f.reset_at FROM staging_test_fixtures f JOIN users u ON u.id = f.user_id
     WHERE u.staging_test_account ORDER BY f.persona`
  );
  return { personas: r.rows };
}
