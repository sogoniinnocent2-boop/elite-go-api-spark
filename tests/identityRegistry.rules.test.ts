/**
 * Firestore rules: a client can never read, create, alter or delete identity claims, tokens, phone links,
 * audit events, recovery cases or duplicate flags, and cannot rewrite its own verified-identity data.
 * Uses an isolated rules-unit-testing project id (never the shared pilot project).
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';

const RULES_PATH =
  process.env.RULES_PATH_OVERRIDE ||
  resolve('C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/firestore.rules');
const PROJECT_ID = 'elitego-rules-unit-identity-registry';
const UID = 'person-1';
const OTHER = 'person-2';

const REGISTRY = [
  'identity_tokens',
  'identity_claims',
  'identity_phone_links',
  'identity_audit_events',
  'identity_recovery_cases',
  'identity_duplicate_flags',
] as const;

describe('Firestore rules — identity registry is backend-only', () => {
  let env: RulesTestEnvironment;
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID,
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
      for (const c of REGISTRY) {
        await setDoc(doc(fs, c, 'seed'), { ownerUid: UID, state: 'ACTIVE', category: 'PASSENGER', openedByUid: UID });
      }
      await setDoc(doc(fs, 'identity_private', UID), { subjectUid: UID, numberLast4: '1234', documentType: 'SA_ID' });
      await setDoc(doc(fs, 'users', UID), { role: 'PASSENGER', identityVerificationStatus: 'PENDING_REVIEW', fullName: 'A' });
    });
  });

  const owner = () => env.authenticatedContext(UID).firestore();
  const other = () => env.authenticatedContext(OTHER).firestore();
  const anon = () => env.unauthenticatedContext().firestore();

  for (const collection of REGISTRY) {
    it(`${collection}: nobody (owner, another user, anonymous) can read, create, update or delete`, async () => {
      for (const fs of [owner(), other(), anon()]) {
        await assertFails(getDoc(doc(fs, collection, 'seed')));
        await assertFails(setDoc(doc(fs, collection, 'new'), { ownerUid: UID, state: 'ACTIVE' }));
        await assertFails(updateDoc(doc(fs, collection, 'seed'), { state: 'RELEASED' }));
        await assertFails(deleteDoc(doc(fs, collection, 'seed')));
      }
    });
  }

  it('a client cannot claim a service category for itself or free a claim by deleting it (deletion cannot release uniqueness)', async () => {
    await assertFails(setDoc(doc(owner(), 'identity_claims', 'PASSENGER__abc'), { ownerUid: UID, state: 'ACTIVE' }));
    await assertFails(deleteDoc(doc(owner(), 'identity_claims', 'seed')));
    await assertFails(updateDoc(doc(owner(), 'identity_claims', 'seed'), { ownerUid: OTHER, state: 'RELEASED' }));
  });

  it('a client cannot write or delete its private identity record', async () => {
    await assertFails(setDoc(doc(owner(), 'identity_private', UID), { number: '0000000000000', documentType: 'SA_ID' }));
    await assertFails(updateDoc(doc(owner(), 'identity_private', UID), { numberLast4: '9999' }));
    await assertFails(deleteDoc(doc(owner(), 'identity_private', UID)));
    await assertFails(setDoc(doc(other(), 'identity_private', UID), { number: '1' }));
  });

  it('a client cannot mark its own identity as verified/approved on the profile', async () => {
    await assertFails(updateDoc(doc(owner(), 'users', UID), { identityVerificationStatus: 'APPROVED' }));
    await assertFails(updateDoc(doc(owner(), 'users', UID), { role: 'ADMIN' }));
  });
});
