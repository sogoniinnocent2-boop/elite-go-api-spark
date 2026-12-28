/**
 * Elite Go API environment identity and startup safety gates.
 * Never silently fall back across emulator / staging / production.
 */
import {
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  EXPECTED_STAGING_FIREBASE_PROJECT_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
} from '../config/projectIds';
import { LIVE_CHARGING_ENABLED } from './liveGates';
import { isPostgresBackend } from '../db/backendMode';

export type EliteEnvName = 'EMULATOR_PILOT' | 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';

const ELITE_ENV_NAMES: readonly EliteEnvName[] = ['EMULATOR_PILOT', 'DEVELOPMENT', 'STAGING', 'PRODUCTION'];

export function usingEmulatorHosts(envVars: NodeJS.ProcessEnv = process.env): boolean {
  return (
    envVars.USE_EMULATOR === 'true' ||
    !!envVars.FIRESTORE_EMULATOR_HOST ||
    !!envVars.FIREBASE_AUTH_EMULATOR_HOST ||
    !!envVars.FIREBASE_STORAGE_EMULATOR_HOST
  );
}

function rawEliteEnv(envVars: NodeJS.ProcessEnv): string {
  return String(envVars.ELITE_ENV || envVars.EG_ENV || '')
    .trim()
    .toUpperCase();
}

/**
 * Explicit ELITE_ENV wins; otherwise infer EMULATOR_PILOT from emulator hosts.
 * The DEVELOPMENT fallback is only a label for reporting — validateEliteEnvironment()
 * refuses to boot when ELITE_ENV is missing or unrecognised outside the emulator suite.
 */
export function resolveEliteEnv(envVars: NodeJS.ProcessEnv = process.env): EliteEnvName {
  const raw = rawEliteEnv(envVars);
  if ((ELITE_ENV_NAMES as readonly string[]).includes(raw)) {
    return raw as EliteEnvName;
  }
  if (usingEmulatorHosts(envVars)) return 'EMULATOR_PILOT';
  return 'DEVELOPMENT';
}

export type EnvValidationResult = {
  ok: boolean;
  env: EliteEnvName;
  projectId: string | null;
  errors: string[];
  warnings: string[];
};

/**
 * Fail-closed validation for dangerous mismatches.
 * Call at process boot before serving traffic.
 */
export function validateEliteEnvironment(envVars: NodeJS.ProcessEnv = process.env): EnvValidationResult {
  const env = resolveEliteEnv(envVars);
  const errors: string[] = [];
  const warnings: string[] = [];
  const projectId = envVars.FIREBASE_PROJECT_ID || null;
  const stagingProjectId = envVars.STAGING_FIREBASE_PROJECT_ID || null;
  const emulator = usingEmulatorHosts(envVars);
  const raw = rawEliteEnv(envVars);
  const nodeEnvProduction = String(envVars.NODE_ENV || '').trim().toLowerCase() === 'production';

  if (LIVE_CHARGING_ENABLED) {
    errors.push('LIVE_CHARGING_ENABLED is true in code — refuse boot until reviewed.');
  }

  if (raw && !(ELITE_ENV_NAMES as readonly string[]).includes(raw)) {
    errors.push(
      `ELITE_ENV='${raw}' is not recognised. Use one of ${ELITE_ENV_NAMES.join(', ')}.`
    );
  } else if (!raw && !emulator) {
    errors.push(
      'ELITE_ENV is not set and no Firebase emulator hosts are configured. ' +
        'Set ELITE_ENV explicitly (DEVELOPMENT, STAGING or PRODUCTION); the API will not guess an environment.'
    );
  }

  if (nodeEnvProduction && (env === 'DEVELOPMENT' || env === 'EMULATOR_PILOT')) {
    errors.push(`NODE_ENV=production cannot run with ELITE_ENV=${env}. Use STAGING or PRODUCTION.`);
  }

  if (isPostgresBackend(envVars)) {
    if (emulator) errors.push('PostgreSQL mode must not set Firebase emulator hosts.');
    if (env === 'EMULATOR_PILOT') errors.push('PostgreSQL mode cannot run as EMULATOR_PILOT.');
    const dbUrl = String(envVars.DATABASE_URL || '').trim();
    if (!dbUrl) errors.push('ELITE_DATA_BACKEND=postgres requires DATABASE_URL.');
    if ((env === 'STAGING' || env === 'PRODUCTION') && dbUrl.startsWith('pglite:')) {
      errors.push('Embedded PostgreSQL is not allowed in staging or production.');
    }
    if (String(envVars.AUTH_JWT_SECRET || '').length < 32) errors.push('AUTH_JWT_SECRET must be at least 32 characters.');
    if (String(envVars.FILE_ENCRYPTION_KEY || '').length < 32) errors.push('FILE_ENCRYPTION_KEY must be at least 32 characters.');
    if (envVars.AUTH_JWT_SECRET && envVars.AUTH_JWT_SECRET === envVars.FILE_ENCRYPTION_KEY) {
      errors.push('AUTH_JWT_SECRET and FILE_ENCRYPTION_KEY must be different secrets.');
    }
    if ((env === 'STAGING' || env === 'PRODUCTION') && !String(envVars.CORS_ALLOWED_ORIGINS || '').trim()) {
      errors.push(`${env} requires CORS_ALLOWED_ORIGINS.`);
    }
    if (/sk_live|BEGIN PRIVATE|private_key/i.test(String(envVars.CORS_ALLOWED_ORIGINS || ''))) {
      errors.push('CORS_ALLOWED_ORIGINS appears to contain secret material — refused.');
    }
    return { ok: errors.length === 0, env, projectId: null, errors, warnings };
  }

  if (env === 'EMULATOR_PILOT') {
    if (!emulator) {
      errors.push('ELITE_ENV=EMULATOR_PILOT but no Firebase emulator host env vars are set.');
    }
    if (projectId && projectId !== EXPECTED_LOCAL_EMULATOR_PROJECT_ID) {
      errors.push(
        `Emulator pilot requires FIREBASE_PROJECT_ID='${EXPECTED_LOCAL_EMULATOR_PROJECT_ID}' (got '${projectId}').`
      );
    }
  }

  if (env === 'STAGING') {
    if (emulator) {
      errors.push('STAGING must not set FIRESTORE/AUTH/STORAGE emulator hosts.');
    }
    if (!stagingProjectId) {
      errors.push(
        'STAGING requires STAGING_FIREBASE_PROJECT_ID (Founder-provisioned staging Firebase project). Do not invent IDs.'
      );
    } else if (!projectId || projectId !== stagingProjectId) {
      errors.push(
        `STAGING FIREBASE_PROJECT_ID must equal STAGING_FIREBASE_PROJECT_ID ('${stagingProjectId}').`
      );
    }
    if (stagingProjectId && stagingProjectId === PRODUCTION_FIREBASE_PROJECT_ID) {
      errors.push(
        'STAGING_FIREBASE_PROJECT_ID must not equal the legacy/production Firebase project szengo-3c533. Use dedicated staging project elitego-staging.'
      );
    }
    if (
      stagingProjectId &&
      stagingProjectId !== EXPECTED_STAGING_FIREBASE_PROJECT_ID
    ) {
      errors.push(
        `STAGING_FIREBASE_PROJECT_ID must be '${EXPECTED_STAGING_FIREBASE_PROJECT_ID}' (owner-intended). Got '${stagingProjectId}'.`
      );
    }
    if (!String(envVars.CORS_ALLOWED_ORIGINS || '').trim()) {
      errors.push('STAGING requires CORS_ALLOWED_ORIGINS (comma-separated staging Admin origins).');
    }
  }

  if (env === 'PRODUCTION') {
    if (emulator) {
      errors.push('PRODUCTION must not set Firebase emulator host env vars.');
    }
    if (!projectId || projectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
      errors.push(
        `PRODUCTION requires FIREBASE_PROJECT_ID='${PRODUCTION_FIREBASE_PROJECT_ID}' (got '${projectId}').`
      );
    }
    if (!String(envVars.CORS_ALLOWED_ORIGINS || '').trim()) {
      errors.push('PRODUCTION requires CORS_ALLOWED_ORIGINS (production Admin origin only).');
    }
    if (String(envVars.USE_EMULATOR || '').toLowerCase() === 'true') {
      errors.push('PRODUCTION forbids USE_EMULATOR=true.');
    }
  }

  if (env === 'DEVELOPMENT' && emulator) {
    warnings.push('DEVELOPMENT with emulator hosts — prefer ELITE_ENV=EMULATOR_PILOT for clarity.');
  }

  if (env === 'DEVELOPMENT' && !emulator && projectId === PRODUCTION_FIREBASE_PROJECT_ID) {
    errors.push(
      `DEVELOPMENT must not connect to the production Firebase project '${PRODUCTION_FIREBASE_PROJECT_ID}' ` +
        'without emulator hosts. Use the emulator suite or a dedicated development project.'
    );
  }

  // Prevent obvious secret material in CORS list
  const cors = String(envVars.CORS_ALLOWED_ORIGINS || '');
  if (/sk_live|BEGIN PRIVATE|private_key/i.test(cors)) {
    errors.push('CORS_ALLOWED_ORIGINS appears to contain secret material — refused.');
  }

  return { ok: errors.length === 0, env, projectId, errors, warnings };
}

export function assertEliteEnvironmentOrThrow(): EnvValidationResult {
  const result = validateEliteEnvironment();
  for (const w of result.warnings) {
    console.warn(`[Elite Go API] ENV WARNING: ${w}`);
  }
  if (!result.ok) {
    const msg = result.errors.map((e) => ` - ${e}`).join('\n');
    throw new Error(`[Elite Go API] Environment validation failed (${result.env}):\n${msg}`);
  }
  console.log(
    `[Elite Go API] Environment OK env=${result.env} projectId=${result.projectId || '(default)'} liveCharging=${LIVE_CHARGING_ENABLED}`
  );
  return result;
}
