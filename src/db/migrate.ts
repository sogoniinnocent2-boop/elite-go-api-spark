import { withTransaction } from './postgres';
import * as m001 from './migrations/001_elite_go_staging_schema';
import * as m002 from './migrations/002_runtime_independence';
import * as m003 from './migrations/003_relational_projections';

const MIGRATIONS = [m001, m002, m003];

/** Applies pending migrations in order, each atomically, under a cluster-wide lock. */
export async function runMigrations(): Promise<string[]> {
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(724001)');
      const exists = await client.query<{ t: string | null }>(
        "SELECT to_regclass('public.schema_migrations')::text AS t"
      );
      if (exists.rows[0]?.t) {
        const done = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [migration.version]);
        if (done.rows.length) return;
      }
      await client.query(migration.up);
      await client.query('INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING', [
        migration.version,
      ]);
      applied.push(migration.version);
    });
  }
  return applied;
}
