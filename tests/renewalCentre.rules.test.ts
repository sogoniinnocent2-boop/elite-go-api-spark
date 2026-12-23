/**
 * Firestore rules: renewal records, approved operating-licence state, reminders and audit are backend-only, and a
 * driver cannot write Elite Scan dates/approval on their own profile. Isolated rules-unit-testing project id.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';

const RULES_PATH =
  process.env.RULES_PATH_OVERRIDE ||
  resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules');
const UID = 'driver-1';
const OTHER = 'driver-2';
const COLLECTIONS = ['vehicle_operating_licences', 'vehicle_operating_licence_state', 'renewal_audit_events', 'renewal_reminders'] as const;

describe('Firestore rules — Renewal Centre is backend-only', () => {
  let env: RulesTestEnvironment;
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'elitego-rules-unit-renewal-centre',
      firestore: { rules: readFileSync(RULES_PATH, 'utf8'), host: '127.0.0.1', port: 8080 },
    });
  });
  afterAll(async () => {
    await env.cleanup();
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      for (const c of COLLECTIONS) await setDoc(doc(fs, c, 'seed'), { ownerUid: UID, uid: UID, status: 'SUBMITTED', approvedExpiry: '2020-01-01' });
      await setDoc(doc(fs, 'users', UID), {
        role: 'DRIVER',
        vehicleInfo: { registrationNumber: 'AB12CDGP', eliteScanStatus: 'EXPIRED' },
        eliteScanLedger: { renewalDueAtMs: 1000 },
      });
    });
  });

  const owner = () => env.authenticatedContext(UID).firestore();
  const other = () => env.authenticatedContext(OTHER).firestore();
  const anon = () => env.unauthenticatedContext().firestore();

  for (const collection of COLLECTIONS) {
    it(`${collection}: nobody can read, create, update or delete from a client`, async () => {
      for (const fs of [owner(), other(), anon()]) {
        await assertFails(getDoc(doc(fs, collection, 'seed')));
        await assertFails(setDoc(doc(fs, collection, 'new'), { ownerUid: UID, status: 'APPROVED', approvedExpiry: '2099-01-01' }));
        await assertFails(updateDoc(doc(fs, collection, 'seed'), { approvedExpiry: '2099-01-01', status: 'APPROVED' }));
        await assertFails(deleteDoc(doc(fs, collection, 'seed')));
      }
    });
  }

  it('a driver cannot approve their own Elite Scan or extend its renewal date', async () => {
    await assertFails(updateDoc(doc(owner(), 'users', UID), { 'eliteScanLedger.renewalDueAtMs': 4_102_444_800_000 }));
    await assertFails(updateDoc(doc(owner(), 'users', UID), { 'vehicleInfo.eliteScanStatus': 'APPROVED' }));
    await assertFails(updateDoc(doc(other(), 'users', UID), { 'vehicleInfo.eliteScanStatus': 'APPROVED' }));
  });
});
