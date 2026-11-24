/**
 * Fail-closed helpers for staging fixture / reset scripts.
 * Refuse pilot and production Firebase project IDs.
 */
export const STAGING_PROJECT_ID = 'elitego-staging';
export const FORBIDDEN_PROJECT_IDS = ['szengo-3c533'] as const;

export function assertStagingProjectId(projectId: string): void {
  const id = String(projectId || '').trim();
  if (id !== STAGING_PROJECT_ID) {
    throw new Error(`[staging-guard] Refusing operation: expected ${STAGING_PROJECT_ID}, got '${id}'`);
  }
  if ((FORBIDDEN_PROJECT_IDS as readonly string[]).includes(id)) {
    throw new Error(`[staging-guard] Refusing forbidden project ${id}`);
  }
}

export function assertNotPilotOrProduction(projectId: string): void {
  const id = String(projectId || '').trim();
  if ((FORBIDDEN_PROJECT_IDS as readonly string[]).includes(id)) {
    throw new Error(`[staging-guard] Refusing pilot/production project ${id}`);
  }
}
