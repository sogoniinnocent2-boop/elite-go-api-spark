/**
 * In-process SMTP reachability. Credentials present is not the same as a reachable mail host.
 * Never logs secrets. Never claims inbox delivery.
 */
import tls from 'tls';
import { smtpHost, smtpPort, smtpSecure } from './smtpMailboxes';

let lastReachable: boolean | null = null;
let lastCheckedAt = 0;
const CACHE_MS = 60_000;

export function recordSmtpTransportResult(evidence: string | null | undefined): void {
  const value = String(evidence || '').toUpperCase();
  if (value === 'SMTP_235_AUTHENTICATED' || value === 'SMTP_250_ACCEPTED') {
    lastReachable = true;
    lastCheckedAt = Date.now();
    return;
  }
  if (value === 'SMTP_TIMEOUT' || value === 'SMTP_NETWORK_ERROR' || value === 'SMTP_TLS_CERT_FAILED') {
    lastReachable = false;
    lastCheckedAt = Date.now();
  }
}

export function smtpTransportKnownUnreachable(): boolean {
  return lastReachable === false;
}

export async function refreshSmtpReachability(): Promise<boolean | null> {
  if (!smtpSecure()) return lastReachable;
  if (lastReachable !== null && Date.now() - lastCheckedAt < CACHE_MS) return lastReachable;
  const host = smtpHost();
  const port = smtpPort();
  const reachable = await new Promise<boolean>((resolve) => {
    const socket = tls.connect(
      { host, port, servername: host, rejectUnauthorized: true },
      () => {
        socket.end();
        resolve(true);
      }
    );
    socket.setTimeout(4000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
  lastReachable = reachable;
  lastCheckedAt = Date.now();
  return reachable;
}
