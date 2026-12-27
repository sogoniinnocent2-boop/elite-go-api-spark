/**
 * Loopback-only Firestore emulator probe.
 * Never used to reach a cloud Firebase project.
 */
import net from 'net';

export function parseEmulatorHost(host: string | undefined): { hostname: string; port: number } | null {
  const raw = String(host || '').trim();
  const match = /^(127\.0\.0\.1|localhost):(\d+)$/.exec(raw);
  if (!match) return null;
  return { hostname: match[1], port: Number(match[2]) };
}

export function assertLoopbackEmulatorHost(host: string | undefined, label: string): void {
  if (!parseEmulatorHost(host)) {
    throw new Error(
      `[${label}] FIRESTORE_EMULATOR_HOST='${host || ''}' is not a loopback emulator address. ` +
        `Refusing to contact Firebase. Use 127.0.0.1:<port>.`
    );
  }
}

export function probeTcp(hostname: string, port: number, timeoutMs = 750): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function isFirestoreEmulatorReachable(timeoutMs = 750): Promise<boolean> {
  const parsed = parseEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST);
  if (!parsed) return false;
  return probeTcp(parsed.hostname, parsed.port, timeoutMs);
}

export function firestoreEmulatorEndpoint(): { hostname: string; port: number } {
  const parsed = parseEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST);
  if (!parsed) {
    throw new Error(
      `[emulator] FIRESTORE_EMULATOR_HOST='${process.env.FIRESTORE_EMULATOR_HOST || ''}' is not a loopback emulator address.`
    );
  }
  return parsed;
}

export function storageEmulatorEndpoint(): { hostname: string; port: number } {
  const parsed = parseEmulatorHost(process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199');
  if (!parsed) {
    throw new Error(
      `[emulator] FIREBASE_STORAGE_EMULATOR_HOST='${process.env.FIREBASE_STORAGE_EMULATOR_HOST || ''}' is not a loopback emulator address.`
    );
  }
  return parsed;
}

export async function requireFirestoreEmulator(label = 'integration'): Promise<void> {
  assertLoopbackEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST, label);
  const reachable = await isFirestoreEmulatorReachable(1500);
  if (!reachable) {
    throw new Error(
      `[${label}] Firestore emulator is not reachable at ${process.env.FIRESTORE_EMULATOR_HOST}. ` +
        `Refusing to run integration tests against cloud Firebase.`
    );
  }
}
