/**
 * Staging-only dashboard fixtures for dedicated multi-phone test accounts.
 * Production, emulator-as-production, and any non-staging Firebase project ignore these flags.
 * A client-side flag alone never grants privileges. This is TEST DATA, not legal verification.
 */

export const STAGING_TEST_FIXTURE_LABEL = 'TEST DATA';
export const STAGING_FIREBASE_PROJECT_ID = 'elitego-staging';

const FIXTURE_ROLES = new Set([
  'PASSENGER',
  'DRIVER',
  'ELITE_DRIVER',
  'TAXI_DRIVER',
  'FLEET_OWNER',
  'FLEET_DRIVER',
]);

export function stagingTestFixturesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const elite = String(env.ELITE_ENV || env.EG_ENV || '')
    .trim()
    .toUpperCase();
  if (elite !== 'STAGING') return false;
  if (String(env.ELITE_DATA_BACKEND || '').trim().toLowerCase() === 'postgres') return true;

  const project = String(
    env.FIREBASE_PROJECT_ID || env.STAGING_FIREBASE_PROJECT_ID || env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT || ''
  ).trim();
  if (project && project !== STAGING_FIREBASE_PROJECT_ID) return false;

  const stagingProject = String(env.STAGING_FIREBASE_PROJECT_ID || '').trim();
  if (stagingProject && stagingProject !== STAGING_FIREBASE_PROJECT_ID) return false;

  return true;
}

export function isStagingTestFixture(
  user: Record<string, any> | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!stagingTestFixturesEnabled(env)) return false;
  if (!user || typeof user !== 'object') return false;
  if (user.stagingTestFixture !== true) return false;
  if (user.stagingTestData !== true) return false;
  if (String(user.stagingFixtureLabel || '') !== STAGING_TEST_FIXTURE_LABEL) return false;
  if (user.stagingFixtureDashboardAccess !== true) return false;
  const role = String(user.role || user.accountKind || '')
    .trim()
    .toUpperCase();
  return FIXTURE_ROLES.has(role);
}

export function stagingFixtureEligibilityNote(): string {
  return 'STAGING TEST DATA fixture. Dashboard access is for isolated staging tests only. This is not real-world legal verification and must never be treated as an operational driver approval.';
}

export function stagingFixtureStudioSlots(slots: readonly string[]) {
  return slots.map((slot) => ({
    slot,
    status: 'TEST_DATA',
    storagePath: null,
    uploadedAt: null,
    reviewStatus: 'TEST_DATA',
    source: 'STAGING_TEST_FIXTURE',
    note: stagingFixtureEligibilityNote(),
    legalVerification: false,
  }));
}
