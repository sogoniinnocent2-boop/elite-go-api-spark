import { Pool, type PoolConfig } from 'pg';
import { AsyncLocalStorage } from 'async_hooks';

export type PostgresHealth = {
  configured: boolean;
  connected: boolean;
  provider: 'POSTGRESQL' | 'UNCONFIGURED';
  migrationVersion: string | null;
  privateNetwork: boolean;
};

export type SqlResult<T = any> = { rows: T[]; rowCount: number };
export interface SqlClient {
  query<T = any>(text: string, params?: unknown[]): Promise<SqlResult<T>>;
}

let pool: Pool | null = null;
let embedded: Promise<any> | null = null;
let embeddedChain: Promise<unknown> = Promise.resolve();
const txContext = new AsyncLocalStorage<{ client: SqlClient; open: boolean }>();

/** True when the current async flow is running inside withTransaction. */
export function inTransaction(): boolean {
  return !!txContext.getStore()?.open;
}

function databaseUrl(): string {
  return String(process.env.DATABASE_URL || '').trim();
}

function isEmbedded(url: string): boolean {
  return url.startsWith('pglite:');
}

function poolConfig(url: string): PoolConfig {
  const privateNetwork = url.includes('railway.internal');
  return {
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    ssl: privateNetwork ? { rejectUnauthorized: false } : undefined,
  };
}

export function getPostgresPool(): Pool | null {
  const url = databaseUrl();
  if (!url || isEmbedded(url)) return null;
  if (!pool) {
    pool = new Pool(poolConfig(url));
    pool.on('error', (err) => {
      console.warn('[postgres] idle client error:', err.message);
    });
  }
  return pool;
}

/** Embedded PostgreSQL is only for local automated tests. */
async function embeddedDb(): Promise<any> {
  if (!embedded) {
    const env = String(process.env.ELITE_ENV || process.env.EG_ENV || '').toUpperCase();
    const testRun = process.env.NODE_ENV === 'test' && env === 'STAGING';
    if (!testRun && (env === 'STAGING' || env === 'PRODUCTION' || process.env.NODE_ENV === 'production')) {
      throw new Error('Embedded PostgreSQL is not allowed in staging or production.');
    }
    embedded = (async () => {
      // Load outside any test sandbox so PGlite's own dynamic imports work.
      const nodeModule = process.getBuiltinModule('module') as typeof import('module');
      const mod = nodeModule.createRequire(__filename)('@electric-sql/pglite');
      const target = databaseUrl().replace(/^pglite:(\/\/)?/, '');
      const db = new mod.PGlite(target && target !== 'memory' ? target : undefined);
      await db.waitReady;
      return db;
    })();
  }
  return embedded;
}

function embeddedClient(db: any): SqlClient {
  return {
    async query(text, params) {
      if (!params || params.length === 0) {
        if (text.includes(';') && text.trim().replace(/;\s*$/, '').includes(';')) {
          const results = await db.exec(text);
          const last = results[results.length - 1] || { rows: [] };
          return { rows: last.rows || [], rowCount: last.affectedRows ?? (last.rows || []).length };
        }
      }
      const normalized = (params || []).map((p) =>
        Object.prototype.toString.call(p) === '[object Date]' ? (p as Date).toISOString() : p
      );
      const r = await db.query(text, normalized);
      return { rows: r.rows, rowCount: r.rows.length || r.affectedRows || 0 };
    },
  };
}

function serializeEmbedded<T>(fn: () => Promise<T>): Promise<T> {
  const next = embeddedChain.then(fn, fn);
  embeddedChain = next.catch(() => undefined);
  return next;
}

function wrapPg(client: { query: (text: string, params?: any[]) => Promise<any> }): SqlClient {
  return {
    async query(text, params) {
      const r = await client.query(text, params as any[] | undefined);
      const last = Array.isArray(r) ? r[r.length - 1] : r;
      return { rows: last?.rows || [], rowCount: last?.rowCount ?? 0 };
    },
  };
}

export function isDatabaseConfigured(): boolean {
  return databaseUrl().length > 0;
}

export async function sql<T = any>(text: string, params?: unknown[]): Promise<SqlResult<T>> {
  const url = databaseUrl();
  if (!url) throw new Error('DATABASE_URL is not configured.');
  const ctx = txContext.getStore();
  if (ctx?.open) return ctx.client.query<T>(text, params);
  if (isEmbedded(url)) {
    return serializeEmbedded(async () => embeddedClient(await embeddedDb()).query<T>(text, params));
  }
  return wrapPg(getPostgresPool()!).query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
  const url = databaseUrl();
  if (!url) throw new Error('DATABASE_URL is not configured.');
  const outer = txContext.getStore();
  if (outer?.open) return fn(outer.client);
  const run = async (client: SqlClient) => {
    await client.query('BEGIN');
    const ctx = { client, open: true };
    try {
      const result = await txContext.run(ctx, () => fn(client));
      ctx.open = false;
      await client.query('COMMIT');
      return result;
    } catch (err) {
      ctx.open = false;
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  };
  if (isEmbedded(url)) {
    return serializeEmbedded(async () => run(embeddedClient(await embeddedDb())));
  }
  const pgClient = await getPostgresPool()!.connect();
  try {
    return await run(wrapPg(pgClient));
  } finally {
    pgClient.release();
  }
}

export async function closeDatabase(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (embedded) {
    const db = await embedded;
    await db.close();
    embedded = null;
  }
}

export async function probePostgres(): Promise<PostgresHealth> {
  const url = databaseUrl();
  if (!url) {
    return {
      configured: false,
      connected: false,
      provider: 'UNCONFIGURED',
      migrationVersion: null,
      privateNetwork: false,
    };
  }

  try {
    await sql('SELECT 1 AS ok');
    let migrationVersion: string | null = null;
    try {
      const result = await sql<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1'
      );
      migrationVersion = result.rows[0]?.version || null;
    } catch {
      migrationVersion = null;
    }
    return {
      configured: true,
      connected: true,
      provider: 'POSTGRESQL',
      migrationVersion,
      privateNetwork: url.includes('railway.internal'),
    };
  } catch (err: any) {
    console.warn('[postgres] health probe failed:', err?.message || 'connection failed');
    return {
      configured: true,
      connected: false,
      provider: 'POSTGRESQL',
      migrationVersion: null,
      privateNetwork: url.includes('railway.internal'),
    };
  }
}
