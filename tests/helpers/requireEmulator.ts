/**
 * Mission 9: integration suites must FAIL (not silently pass) when the local emulator is down.
 * Call from beforeAll. Do not catch and continue.
 */
import { db } from '../../src/config/firebase';
import { assertLoopbackEmulatorHost } from './emulatorReachable';

export async function requireFirestoreEmulator(label: string, timeoutMs = 4000): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host) {
    throw new Error(`[${label}] FIRESTORE_EMULATOR_HOST is not set — refusing to run integration tests.`);
  }
  assertLoopbackEmulatorHost(host, label);
  try {
    await Promise.race([
      db.collection('_health').doc(label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)).set({ at: Date.now() }, { merge: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)),
    ]);
  } catch (err: any) {
    throw new Error(
      `[${label}] Firestore emulator unreachable at ${host}: ${err?.message || err}. ` +
        `Integration tests must not pass when the emulator is down.`
    );
  }
}

export async function requireAuthEmulator(label: string, timeoutMs = 4000): Promise<void> {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  const url = `http://${host}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `health-${Date.now()}@elitego.test`, password: 'PilotPass1!', returnSecureToken: true }),
      signal: ctrl.signal,
    });
    if (!res.ok && res.status !== 400) {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err: any) {
    throw new Error(
      `[${label}] Auth emulator unreachable at ${host}: ${err?.message || err}. ` +
        `Integration tests must not pass when the emulator is down.`
    );
  } finally {
    clearTimeout(timer);
  }
}
