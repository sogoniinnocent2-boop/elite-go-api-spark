/**
 * Mission 18 — Phase D Preparatory Suite: Firebase Storage Rules Verification
 *
 * Verifies EliteGo/storage.rules against the Firebase Storage & Firestore emulators:
 * - Taxi operator owner read/write/delete access (`taxi_documents/{userId}/{fileName}`)
 * - Authorised active Admin review access (`SUPER_ADMIN`, `OPERATIONS_ADMIN`, `SAFETY_OFFICER`)
 * - Unauthorised Admin denial (wrong role, inactive admin_users doc, missing admin claim)
 * - Unauthenticated denial & private file enforcement (no public access)
 * - Cross-user denial
 * - File size restrictions (<= 5 MB allowed, > 5 MB denied)
 * - Allowed MIME types (JPEG, PNG, WEBP, PDF) & invalid MIME rejection (HTML, JS, binary)
 * - Preservation of Driver (`driver_documents`) and Fleet (`fleet_vehicles`) rules
 *
 * Requires Firebase Firestore (:8080) and Storage (:9199) emulators under the >= 2,048 MB RAM gate.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import { deleteObject, getBytes, ref, uploadBytes } from 'firebase/storage';
import { firestoreEmulatorEndpoint, storageEmulatorEndpoint } from './helpers/emulatorReachable';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

const STORAGE_RULES_PATH =
  process.env.STORAGE_RULES_PATH_OVERRIDE ||
  resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/storage.rules');
const FIRESTORE_RULES_PATH =
  process.env.RULES_PATH_OVERRIDE ||
  resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules');

const OP_A = 'taxi-op-a';
const OP_B = 'taxi-op-b';
const DRIVER_A = 'driver-a';
const FLEET_OWNER = 'fleet-owner-a';
const ADMIN_OPS = 'admin-ops-active';
const ADMIN_SAFETY = 'admin-safety-active';
const ADMIN_MARKETING = 'admin-marketing-active';
const ADMIN_INACTIVE = 'admin-ops-inactive';

const SMALL_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
const SMALL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SMALL_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SMALL_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const OVERSIZED_BYTES = new Uint8Array(5 * 1024 * 1024 + 1024); // 5 MB + 1 KB

describe('Firebase Storage Rules — Taxi, Driver, and Fleet private compliance documents', () => {
  let env: RulesTestEnvironment;

  beforeAll(async () => {
    await requireFirestoreEmulator('storageRulesTaxiDocuments.rules.test.ts');
    const firestore = firestoreEmulatorEndpoint();
    const storage = storageEmulatorEndpoint();
    env = await initializeTestEnvironment({
      // Storage rules firestore.get() resolves against the emulator project, not a second test project ID.
      projectId: process.env.FIREBASE_PROJECT_ID || 'szengo-3c533',
      firestore: {
        rules: readFileSync(FIRESTORE_RULES_PATH, 'utf8'),
        host: firestore.hostname,
        port: firestore.port,
      },
      storage: {
        rules: readFileSync(STORAGE_RULES_PATH, 'utf8'),
        host: storage.hostname,
        port: storage.port,
      },
    });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await env.clearStorage();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, 'admin_users', ADMIN_OPS), {
        role: 'OPERATIONS_ADMIN',
        isActive: true,
      });
      await setDoc(doc(fs, 'admin_users', ADMIN_SAFETY), {
        role: 'SAFETY_OFFICER',
        isActive: true,
      });
      await setDoc(doc(fs, 'admin_users', ADMIN_MARKETING), {
        role: 'MARKETING_ADMIN',
        isActive: true,
      });
      await setDoc(doc(fs, 'admin_users', ADMIN_INACTIVE), {
        role: 'OPERATIONS_ADMIN',
        isActive: false,
      });
      const st = ctx.storage();
      await uploadBytes(ref(st, `taxi_documents/${OP_A}/seeded_id.pdf`), SMALL_PDF, {
        contentType: 'application/pdf',
      });
      await uploadBytes(ref(st, `driver_documents/${DRIVER_A}/licence.pdf`), SMALL_PDF, {
        contentType: 'application/pdf',
      });
      await uploadBytes(ref(st, `fleet_vehicles/${FLEET_OWNER}/veh-1/cor.pdf`), SMALL_PDF, {
        contentType: 'application/pdf',
      });
    });
  });

  it('allows Taxi operator owner to upload approved MIME types (PDF, JPEG, PNG, WEBP) <= 5 MB, read, and delete own documents', async () => {
    const st = env.authenticatedContext(OP_A).storage();
    await assertSucceeds(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/id.pdf`), SMALL_PDF, { contentType: 'application/pdf' }),
    );
    await assertSucceeds(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/prdp.jpg`), SMALL_JPEG, { contentType: 'image/jpeg' }),
    );
    await assertSucceeds(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/licence.png`), SMALL_PNG, { contentType: 'image/png' }),
    );
    await assertSucceeds(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/disc.webp`), SMALL_WEBP, { contentType: 'image/webp' }),
    );
    await assertSucceeds(getBytes(ref(st, `taxi_documents/${OP_A}/seeded_id.pdf`)));
    await assertSucceeds(deleteObject(ref(st, `taxi_documents/${OP_A}/id.pdf`)));
  });

  it('rejects oversized uploads (> 5 MB) and disallowed MIME types on taxi_documents', async () => {
    const st = env.authenticatedContext(OP_A).storage();
    await assertFails(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/huge.pdf`), OVERSIZED_BYTES, {
        contentType: 'application/pdf',
      }),
    );
    await assertFails(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/xss.html`), SMALL_PDF, {
        contentType: 'text/html',
      }),
    );
    await assertFails(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/script.js`), SMALL_PDF, {
        contentType: 'application/javascript',
      }),
    );
    await assertFails(
      uploadBytes(ref(st, `taxi_documents/${OP_A}/bin.exe`), SMALL_PDF, {
        contentType: 'application/octet-stream',
      }),
    );
  });

  it('denies unauthenticated users and cross-user access (strict private enforcement, no public URLs)', async () => {
    const anonSt = env.unauthenticatedContext().storage();
    await assertFails(getBytes(ref(anonSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));
    await assertFails(
      uploadBytes(ref(anonSt, `taxi_documents/${OP_A}/forged.pdf`), SMALL_PDF, {
        contentType: 'application/pdf',
      }),
    );

    const opBSt = env.authenticatedContext(OP_B).storage();
    await assertFails(getBytes(ref(opBSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));
    await assertFails(
      uploadBytes(ref(opBSt, `taxi_documents/${OP_A}/spoof.pdf`), SMALL_PDF, {
        contentType: 'application/pdf',
      }),
    );
    await assertFails(deleteObject(ref(opBSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));

    // Unmatched arbitrary path must also fail closed (default deny)
    await assertFails(
      uploadBytes(ref(opBSt, `public/leak.pdf`), SMALL_PDF, { contentType: 'application/pdf' }),
    );
  });

  it('allows authorised active Admin review read access and denies unauthorised/inactive/unclaimed Admins', async () => {
    const opsAdminSt = env.authenticatedContext(ADMIN_OPS, { admin: true }).storage();
    const safetyAdminSt = env.authenticatedContext(ADMIN_SAFETY, { admin: true }).storage();
    await assertSucceeds(getBytes(ref(opsAdminSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));
    await assertSucceeds(getBytes(ref(safetyAdminSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));

    // Marketing admin (non-review role) must be denied
    const mktAdminSt = env.authenticatedContext(ADMIN_MARKETING, { admin: true }).storage();
    await assertFails(getBytes(ref(mktAdminSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));

    // Inactive operations admin must be denied
    const inactiveAdminSt = env.authenticatedContext(ADMIN_INACTIVE, { admin: true }).storage();
    await assertFails(getBytes(ref(inactiveAdminSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));

    // Missing admin: true custom claim must be denied even if Firestore doc exists
    const noClaimAdminSt = env.authenticatedContext(ADMIN_OPS, {}).storage();
    await assertFails(getBytes(ref(noClaimAdminSt, `taxi_documents/${OP_A}/seeded_id.pdf`)));
  });

  it('lets a driver read only their own driver_documents and denies every other principal', async () => {
    const driverSt = env.authenticatedContext(DRIVER_A).storage();
    const otherSt = env.authenticatedContext(OP_B).storage();
    const anonSt = env.unauthenticatedContext().storage();
    await assertSucceeds(getBytes(ref(driverSt, `driver_documents/${DRIVER_A}/licence.pdf`)));
    await assertFails(getBytes(ref(otherSt, `driver_documents/${DRIVER_A}/licence.pdf`)));
    await assertFails(getBytes(ref(anonSt, `driver_documents/${DRIVER_A}/licence.pdf`)));
    await assertFails(
      uploadBytes(ref(driverSt, `driver_documents/${DRIVER_A}/bad.html`), SMALL_PDF, {
        contentType: 'text/html',
      }),
    );
  });

  it('lets a fleet owner read only their own fleet_vehicles documents and denies every other principal', async () => {
    const fleetSt = env.authenticatedContext(FLEET_OWNER).storage();
    const otherSt = env.authenticatedContext(OP_B).storage();
    await assertSucceeds(getBytes(ref(fleetSt, `fleet_vehicles/${FLEET_OWNER}/veh-1/cor.pdf`)));
    await assertFails(getBytes(ref(otherSt, `fleet_vehicles/${FLEET_OWNER}/veh-1/cor.pdf`)));
    await assertFails(
      uploadBytes(ref(fleetSt, `fleet_vehicles/${FLEET_OWNER}/veh-1/big.pdf`), OVERSIZED_BYTES, {
        contentType: 'application/pdf',
      }),
    );
  });

  it('lets an authorised review admin read driver and fleet documents and denies marketing or unclaimed admins', async () => {
    const opsAdminSt = env.authenticatedContext(ADMIN_OPS, { admin: true }).storage();
    const mktAdminSt = env.authenticatedContext(ADMIN_MARKETING, { admin: true }).storage();
    const noClaimAdminSt = env.authenticatedContext(ADMIN_OPS, {}).storage();
    await assertSucceeds(getBytes(ref(opsAdminSt, `driver_documents/${DRIVER_A}/licence.pdf`)));
    await assertSucceeds(getBytes(ref(opsAdminSt, `fleet_vehicles/${FLEET_OWNER}/veh-1/cor.pdf`)));
    await assertFails(getBytes(ref(mktAdminSt, `driver_documents/${DRIVER_A}/licence.pdf`)));
    await assertFails(getBytes(ref(noClaimAdminSt, `fleet_vehicles/${FLEET_OWNER}/veh-1/cor.pdf`)));
  });
});
