import * as admin from 'firebase-admin';
import {
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  PRODUCTION_FIREBASE_PROJECT_ID
} from './projectIds';

export { EXPECTED_LOCAL_EMULATOR_PROJECT_ID, PRODUCTION_FIREBASE_PROJECT_ID };

function resolveProjectId(): string {
  const projectId = (process.env.FIREBASE_PROJECT_ID || PRODUCTION_FIREBASE_PROJECT_ID).trim();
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
