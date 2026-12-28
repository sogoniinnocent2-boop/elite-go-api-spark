import { Request, Response, NextFunction } from 'express';
import { probePostgres, sql } from '../db/postgres';
import { realtimeConnections } from '../gateway/realtime';

const counters = new Map<string, number>();
const startedAt = Date.now();

export function recordOperationalEvent(category: string, code: string, detail: Record<string, unknown> = {}) {
  void sql('INSERT INTO operational_events(category, code, detail) VALUES ($1, $2, $3::jsonb)', [
    category,
    code,
    JSON.stringify(detail),
  ]).catch(() => undefined);
}

function category(path: string): string {
  if (path.startsWith('/api/v1/auth')) return 'AUTH';
  if (path.startsWith('/api/v1/trips')) return 'TRIP';
  if (path.startsWith('/api/v1/files') || path.includes('upload') || path.includes('selfie')) return 'UPLOAD';
  if (path.startsWith('/api/v1/data/stream')) return 'REALTIME';
  if (path.startsWith('/api/v1/taxi')) return 'TAXI';
  return 'API';
}

/** Counts responses and records server failures without bodies, tokens or query strings. */
export function operationsMiddleware(req: Request, res: Response, next: NextFunction) {
  const start = Date.now();
  res.on('finish', () => {
    const status = res.statusCode;
    const bucket = `${Math.floor(status / 100)}xx`;
    counters.set(bucket, (counters.get(bucket) || 0) + 1);
    const path = req.originalUrl.split('?')[0].replace(/\/(access|media|track|resolve)\/[^/]+/, '/$1/:token');
    const ms = Date.now() - start;
    if (status >= 500) {
      recordOperationalEvent(category(path), `HTTP_${status}`, { method: req.method, path, ms });
      console.error(JSON.stringify({ level: 'error', event: 'http_failure', method: req.method, path, status, ms }));
    } else if (status === 401 && path === '/api/v1/auth/login') {
      counters.set('auth_failures', (counters.get('auth_failures') || 0) + 1);
    }
  });
  next();
}

export async function operationsSnapshot() {
  const database = await probePostgres();
  const one = async (q: string) => (await sql(q)).rows;
  const [events, auth, trips, dispatch, emails, projections, jobs, migrations] = await Promise.all([
    one(`SELECT category, code, count(*)::int AS count, max(created_at) AS last_at FROM operational_events
         WHERE created_at > now() - interval '24 hours' GROUP BY category, code ORDER BY count DESC LIMIT 50`),
    one(`SELECT count(*) FILTER (WHERE NOT succeeded)::int AS failed, count(*) FILTER (WHERE succeeded)::int AS succeeded
         FROM login_attempts WHERE created_at > now() - interval '24 hours'`),
    one(`SELECT status, count(*)::int AS count FROM trips WHERE created_at > now() - interval '24 hours' GROUP BY status`),
    one(`SELECT outcome, count(*)::int AS count FROM dispatch_events WHERE updated_at > now() - interval '24 hours' GROUP BY outcome`),
    one(`SELECT COALESCE(data->>'status','UNKNOWN') AS status, count(*)::int AS count FROM app_documents
         WHERE collection_path = 'emailOutbox' GROUP BY 1`),
    one(`SELECT path, error, created_at FROM projection_failures ORDER BY id DESC LIMIT 20`),
    one(`SELECT doc_id, data->>'status' AS status, data->>'errorMessage' AS error, updated_at FROM app_documents
         WHERE collection_path = 'schedulerRuns' AND data->>'status' = 'FAILED' ORDER BY updated_at DESC LIMIT 20`),
    one('SELECT version, applied_at FROM schema_migrations ORDER BY version'),
  ]);
  const mem = process.memoryUsage();
  return {
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
    database,
    migrations,
    http: Object.fromEntries(counters),
    realtimeConnections: realtimeConnections(),
    last24h: { events, auth: auth[0], trips, dispatch },
    emailOutbox: emails,
    projectionFailures: projections,
    failedJobs: jobs,
  };
}
