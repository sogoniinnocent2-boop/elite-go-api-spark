/**
 * Explicit CORS allowlist for Elite Go API.
 * Wildcard + credentials is forbidden. Staging/Production require CORS_ALLOWED_ORIGINS.
 */
import type { CorsOptions } from 'cors';
import { resolveEliteEnv } from './eliteEnvironment';

const DEV_DEFAULT_ORIGINS = [
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
];

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((o) => o !== '*');
}

export function resolveCorsAllowlist(envVars: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = parseAllowedOrigins(envVars.CORS_ALLOWED_ORIGINS);
  const eliteEnv = resolveEliteEnv(envVars);
  if (eliteEnv === 'STAGING' || eliteEnv === 'PRODUCTION') {
    return fromEnv;
  }
  // Development / emulator: merge explicit env with local Admin defaults
  const merged = new Set([...DEV_DEFAULT_ORIGINS, ...fromEnv]);
  return [...merged];
}

export function buildCorsOptions(envVars: NodeJS.ProcessEnv = process.env): CorsOptions {
  const allowlist = resolveCorsAllowlist(envVars);
  return {
    origin(origin, callback) {
      // Non-browser / same-origin tooling (curl, server-to-server) may omit Origin
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowlist.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`CORS origin denied: ${origin}`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Idempotency-Key'],
    maxAge: 600,
  };
}

export function isOriginAllowed(origin: string | undefined, envVars: NodeJS.ProcessEnv = process.env): boolean {
  if (!origin) return true;
  return resolveCorsAllowlist(envVars).includes(origin);
}
