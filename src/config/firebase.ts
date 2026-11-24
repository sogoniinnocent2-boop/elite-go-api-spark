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

  const eliteEnv = String(process.env.ELITE_ENV || process.env.EG_ENV || '').trim().toUpperCase();
  const stagingProjectId = process.env.STAGING_FIREBASE_PROJECT_ID || '';

  if (eliteEnv === 'STAGING') {
    if (!stagingProjectId) {
      throw new Error(
        '[Elite Go API] STAGING requires STAGING_FIREBASE_PROJECT_ID (Founder-provisioned). Refusing to start.'
      );
    }
    if (projectId !== stagingProjectId) {
      throw new Error(
        `[Elite Go API] STAGING FIREBASE_PROJECT_ID='${projectId}' must equal STAGING_FIREBASE_PROJECT_ID='${stagingProjectId}'.`
      );
    }
    if (stagingProjectId === PRODUCTION_FIREBASE_PROJECT_ID) {
      throw new Error(
        '[Elite Go API] Staging Firebase project must be dedicated — cannot equal production project ID.'
      );
    }
  } else if (!usingEmulator && projectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
    console.warn(
      `[Elite Go API] WARNING: FIREBASE_PROJECT_ID='${projectId}' differs from production ` +
        `project '${PRODUCTION_FIREBASE_PROJECT_ID}'. Confirm this is intentional (e.g. staging with ELITE_ENV=STAGING).`
    );
  }

  return projectId;
}

if (!admin.apps.length) {
  const projectId = resolveProjectId();
  // Explicit bucket so Storage emulator / Admin downloads work without ADC defaults.
  // Match Android google-services.json (`*.firebasestorage.app`). Legacy `*.appspot.com`
  // objects still exist on the emulator; callers that must dual-check should use both names.
  const storageBucket =
    process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app`;
  admin.initializeApp({ projectId, storageBucket });
  console.log(
    `[Elite Go API] Firebase Admin initialized for projectId=${projectId} storageBucket=${storageBucket}`
  );
}

export const db = admin.firestore();
export { admin };
