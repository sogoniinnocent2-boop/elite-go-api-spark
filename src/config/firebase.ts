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
  } else if (eliteEnv === 'PRODUCTION') {
    const founderProductionProjectId = String(process.env.FOUNDER_PRODUCTION_FIREBASE_PROJECT_ID || '').trim();
    if (!founderProductionProjectId) {
      throw new Error(
        '[Elite Go API] PRODUCTION requires FOUNDER_PRODUCTION_FIREBASE_PROJECT_ID. Refusing to start. Do not assume a production project.'
      );
    }
    if (projectId !== founderProductionProjectId) {
      throw new Error(
        `[Elite Go API] PRODUCTION FIREBASE_PROJECT_ID='${projectId}' must equal FOUNDER_PRODUCTION_FIREBASE_PROJECT_ID='${founderProductionProjectId}'.`
      );
    }
  } else if (!usingEmulator && projectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
    console.warn(
      `[Elite Go API] WARNING: FIREBASE_PROJECT_ID='${projectId}' differs from the legacy cloud ID ` +
        `'${PRODUCTION_FIREBASE_PROJECT_ID}'. Confirm this is intentional (e.g. staging with ELITE_ENV=STAGING).`
    );
  }

  return projectId;
}

/**
 * External hosts (e.g. Render Free) are not GCP metadata servers.
 * Accept a service-account JSON via env — never log the value.
 * Prefer GOOGLE_APPLICATION_CREDENTIALS file path when already mounted as a secret file.
 */
function resolveCredential(): admin.credential.Credential | undefined {
  const jsonRaw =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON ||
    '';
  const trimmed = jsonRaw.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      projectId?: string;
      project_id?: string;
      clientEmail?: string;
      client_email?: string;
      privateKey?: string;
      private_key?: string;
    };
    const clientEmail = parsed.clientEmail || parsed.client_email;
    const privateKey = parsed.privateKey || parsed.private_key;
    if (!clientEmail || !privateKey) {
      throw new Error('service account JSON missing client_email/private_key');
    }
    // Normalise snake_case keys from downloaded Google JSON.
    const cert: admin.ServiceAccount = {
      projectId: parsed.projectId || parsed.project_id,
      clientEmail,
      privateKey,
    };
    return admin.credential.cert(cert);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'invalid JSON';
    throw new Error(
      `[Elite Go API] FIREBASE_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS_JSON is set but unusable (${message}). Refusing to start.`
    );
  }
}

if (!admin.apps.length) {
  const projectId = resolveProjectId();
  // Explicit bucket so Storage emulator / Admin downloads work without ADC defaults.
  // Match Android google-services.json (`*.firebasestorage.app`). Legacy `*.appspot.com`
  // objects still exist on the emulator; callers that must dual-check should use both names.
  const storageBucket =
    process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app`;
  const credential = resolveCredential();
  if (credential) {
    admin.initializeApp({ credential, projectId, storageBucket });
    console.log(
      `[Elite Go API] Firebase Admin initialized for projectId=${projectId} storageBucket=${storageBucket} credential=env_service_account`
    );
  } else {
    admin.initializeApp({ projectId, storageBucket });
    console.log(
      `[Elite Go API] Firebase Admin initialized for projectId=${projectId} storageBucket=${storageBucket} credential=application_default`
    );
  }
}

export const db = admin.firestore();
export { admin };
