import fs from 'fs';
import path from 'path';
import { db } from '../config/firebase';

const SENSITIVE = /(password|passwd|token|authorization|bearer|api[_-]?key|secret|pin|cvv|cardNumber|otp|refreshToken|idToken)/i;

export type PilotLogLevel = 'info' | 'warn' | 'error';

function redactValue(key: string, value: unknown): unknown {
  if (SENSITIVE.test(key)) return '[REDACTED]';
  if (typeof value === 'string') {
    return value.replace(SENSITIVE, (m) => `${m}=[REDACTED]`).slice(0, 800);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(k, v);
    }
    return out;
  }
  return value;
}

function logsDir(): string {
  const dir = path.resolve(process.cwd(), 'logs', 'pilot');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function pilotLog(
  level: PilotLogLevel,
  message: string,
  meta: Record<string, unknown> = {}
): Promise<void> {
  const entry = {
    level,
    message: String(message).slice(0, 500),
    meta: redactValue('meta', meta),
    createdAt: Date.now(),
    createdAtIso: new Date().toISOString(),
    useEmulator:
      process.env.USE_EMULATOR === 'true' ||
      !!process.env.FIRESTORE_EMULATOR_HOST,
    projectId: process.env.FIREBASE_PROJECT_ID || 'unknown',
  };

  const line = JSON.stringify(entry);
  const file = path.join(logsDir(), `api-${new Date().toISOString().slice(0, 10)}.log`);
  fs.appendFileSync(file, line + '\n', 'utf8');

  if (level === 'error') console.error('[pilot]', message, entry.meta);
  else if (level === 'warn') console.warn('[pilot]', message, entry.meta);
  else console.log('[pilot]', message);

  if (entry.useEmulator) {
    try {
      await db.collection('pilotDiagnostics').add({
        ...entry,
        source: 'api',
        kind: level.toUpperCase(),
      });
    } catch {
      /* non-blocking */
    }
  }
}
