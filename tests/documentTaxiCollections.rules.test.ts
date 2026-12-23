/**
 * Firestore rules: authenticity registry, share links, signatures, email preferences, upload fingerprints and the
 * Taxi operator/vehicle/assignment collections are backend-only. A modified client can neither read nor write them,
 * so it cannot mark itself ONLINE, approve a document or forge a signature. Isolated rules-unit-testing project id.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { firestoreEmulatorEndpoint } from './helpers/emulatorReachable';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

const RULES_PATH = process.env.RULES_PATH_OVERRIDE || resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules');
const UID = 'op-1';
const COLLECTIONS = [
  'issued_documents', 'document_share_links', 'document_signatures', 'document_access_events', 'document_audit_events', 'email_preferences',
  'taxi_operators', 'taxi_vehicles', 'taxi_assignments', 'taxi_departures', 'taxi_bookings', 'taxi_audit_logs',
  'taxi_learners', 'taxi_school_requests', 'taxi_school_contracts', 'taxi_work_requests', 'taxi_work_contracts',
  'taxi_attendance', 'taxi_payment_records', 'taxi_school_absences', 'taxi_school_calendars', 'taxi_employers',
  'taxi_work_employees',
  'taxi_school_daily_pins', 'taxi_school_exceptions', 'taxi_learner_emergency_contacts',
  'taxi_school_incidents', 'taxi_payment_corrections', 'taxi_consent_records',
] as const;

describe('Firestore rules: documents, signatures, e-mail preferences and Taxi state are backend-only', () => {
  let env: RulesTestEnvironment;
  beforeAll(async () => {
    await requireFirestoreEmulator('documentTaxiCollections.rules.test.ts');
    const endpoint = firestoreEmulatorEndpoint();
    env = await initializeTestEnvironment({ projectId: 'elitego-rules-unit-doc-taxi', firestore: { rules: readFileSync(RULES_PATH, 'utf8'), host: endpoint.hostname, port: endpoint.port } });
  });
  afterAll(async () => {
    await env.cleanup();
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      for (const c of COLLECTIONS) await setDoc(doc(ctx.firestore(), c, 'seed'), { ownerUid: UID, uid: UID, status: 'ISSUED', operationalStatus: 'OFFLINE' });
    });
  });

  it.each(COLLECTIONS)('%s: owner cannot read, create or update', async (c) => {
    const fs = env.authenticatedContext(UID).firestore();
    await assertFails(getDoc(doc(fs, c, 'seed')));
    await assertFails(setDoc(doc(fs, c, 'mine'), { ownerUid: UID, uid: UID, status: 'APPROVED' }));
    await assertFails(updateDoc(doc(fs, c, 'seed'), { status: 'APPROVED', operationalStatus: 'ONLINE' }));
  });
  it.each(COLLECTIONS)('%s: unauthenticated callers cannot read or write', async (c) => {
    const fs = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(fs, c, 'seed')));
    await assertFails(setDoc(doc(fs, c, 'x'), { status: 'APPROVED' }));
  });
  it('a client cannot mark a Taxi operator ONLINE or a document approved', async () => {
    const fs = env.authenticatedContext(UID).firestore();
    await assertFails(updateDoc(doc(fs, 'taxi_operators', 'seed'), { operationalStatus: 'ONLINE' }));
    await assertFails(updateDoc(doc(fs, 'issued_documents', 'seed'), { approval: 'APPROVED', sha256: 'forged' }));
  });
});