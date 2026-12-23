/**
 * Diagnostic split of the two failing storage assertions.
 * Does not change storage.rules. Isolated emulator only.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { getBytes, ref, uploadBytes } from 'firebase/storage';
import { firestoreEmulatorEndpoint, storageEmulatorEndpoint } from './helpers/emulatorReachable';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

const STORAGE_RULES_PATH = resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/storage.rules');
const FIRESTORE_RULES_PATH = resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules');
const SMALL_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

describe('Storage rules diagnostic split', () => {
  let env: RulesTestEnvironment;

  beforeAll(async () => {
    await requireFirestoreEmulator('storageRulesDiagnostic.m19.test.ts');
    const firestore = firestoreEmulatorEndpoint();
    const storage = storageEmulatorEndpoint();
    env = await initializeTestEnvironment({
      projectId: process.env.STORAGE_RULES_PROJECT_ID || 'elitego-storage-rules-m18',
      firestore: { rules: readFileSync(FIRESTORE_RULES_PATH, 'utf8'), host: firestore.hostname, port: firestore.port },
      storage: { rules: readFileSync(STORAGE_RULES_PATH, 'utf8'), host: storage.hostname, port: storage.port },
    });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await env.clearStorage();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admin_users', 'admin-ops-active'), {
        role: 'OPERATIONS_ADMIN',
        isActive: true,
      });
      await uploadBytes(ref(ctx.storage(), 'taxi_documents/taxi-op-a/seeded_id.pdf'), SMALL_PDF, {
        contentType: 'application/pdf',
      });
      await uploadBytes(ref(ctx.storage(), 'driver_documents/driver-a/licence.pdf'), SMALL_PDF, {
        contentType: 'application/pdf',
      });
      await uploadBytes(ref(ctx.storage(), 'fleet_vehicles/fleet-owner-a/veh-1/cor.pdf'), SMALL_PDF, {
        contentType: 'application/pdf',
      });
    });
  });

  it('taxi owner can read own seeded taxi document', async () => {
    const st = env.authenticatedContext('taxi-op-a').storage();
    await assertSucceeds(getBytes(ref(st, 'taxi_documents/taxi-op-a/seeded_id.pdf')));
  });

  it('operations admin with admin claim can read taxi document', async () => {
    const st = env.authenticatedContext('admin-ops-active', { admin: true }).storage();
    await assertSucceeds(getBytes(ref(st, 'taxi_documents/taxi-op-a/seeded_id.pdf')));
  });

  it('operations admin firestore fixture is present to the admin uid', async () => {
    const fs = env.authenticatedContext('admin-ops-active', { admin: true }).firestore();
    const snap = await getDoc(doc(fs, 'admin_users', 'admin-ops-active'));
    expect(snap.exists()).toBe(true);
    expect(snap.data()?.role).toBe('OPERATIONS_ADMIN');
  });

  it('driver owner can read own driver document', async () => {
    const st = env.authenticatedContext('driver-a').storage();
    await assertSucceeds(getBytes(ref(st, 'driver_documents/driver-a/licence.pdf')));
  });

  it('operations admin with admin claim can read driver document', async () => {
    const st = env.authenticatedContext('admin-ops-active', { admin: true }).storage();
    await assertSucceeds(getBytes(ref(st, 'driver_documents/driver-a/licence.pdf')));
  });

  it('fleet owner can read own fleet vehicle document', async () => {
    const st = env.authenticatedContext('fleet-owner-a').storage();
    await assertSucceeds(getBytes(ref(st, 'fleet_vehicles/fleet-owner-a/veh-1/cor.pdf')));
  });

  it('other authenticated user cannot read driver or fleet documents', async () => {
    const st = env.authenticatedContext('taxi-op-b').storage();
    await assertFails(getBytes(ref(st, 'driver_documents/driver-a/licence.pdf')));
    await assertFails(getBytes(ref(st, 'fleet_vehicles/fleet-owner-a/veh-1/cor.pdf')));
  });
});
