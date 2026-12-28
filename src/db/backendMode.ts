/**
 * Selects the authoritative runtime data plane.
 * ELITE_DATA_BACKEND=postgres makes PostgreSQL and Elite Go authentication authoritative.
 * Any other value keeps the legacy Firebase Admin path for the emulator test suite.
 */
export function isPostgresBackend(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.ELITE_DATA_BACKEND || '').trim().toLowerCase() === 'postgres';
}
