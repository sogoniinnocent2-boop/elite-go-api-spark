import * as admin from 'firebase-admin';
import {
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  PRODUCTION_FIREBASE_PROJECT_ID
} from './projectIds';

export { EXPECTED_LOCAL_EMULATOR_PROJECT_ID, PRODUCTION_FIREBASE_PROJECT_ID };

function resolveProjectId(): string {
  const projectId = process.env.FIREBASE_PROJECT_ID || EXPECTED_LOCAL_EMULATOR_PROJECT_ID;
  const usingEmulator =
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST;

  if (usingEmulator && projectId !== EXPECTED_LOCAL_EMULATOR_PROJECT_ID) {
    throw new Error(
      `[Elite Go API] Emulator project ID mismatch: FIREBASE_PROJECT_ID='${projectId}' ` +
        `but local emulator suite requires '${EXPECTED_LOCAL_EMULATOR_PROJECT_ID}'. ` +
        `Refusing to start. Do not use demo-elite-go for local API/Admin/Android consistency.`
    );
  }

  if (!usingEmulator && projectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
    console.warn(
      `[Elite Go API] WARNING: FIREBASE_PROJECT_ID='${projectId}' differs from production ` +
        `project '${PRODUCTION_FIREBASE_PROJECT_ID}'. Confirm this is intentional.`
    );
  }

  return projectId;
}

if (!admin.apps.length) {
  const projectId = resolveProjectId();
  admin.initializeApp({ projectId });
  console.log(`[Elite Go API] Firebase Admin initialized for projectId=${projectId}`);
}

export const db = admin.firestore();
export { admin };
