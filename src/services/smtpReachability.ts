/**
 * In-process SMTP reachability. Credentials present is not the same as a reachable mail host.
 * Never logs secrets. Never claims inbox delivery.
 */
import tls from 'tls';
import { smtpHost, smtpPort, smtpSecure } from './smtpMailboxes';

let lastReachable: boolean | null = null;
let lastCheckedAt = 0;
const CACHE_MS = 60_000;

function configuredProvider(): string {
  return String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
}

/** Tracks whether the HTTPS mail bridge answered. */
export function recordWebhookTransportResult(reachable: boolean): void {
  if (configuredProvider() !== 'webhook') return;
  lastReachable = reachable;
  lastCheckedAt = Date.now();
}

export function recordSmtpTransportResult(evidence: string | null | undefined): void {
  const provider = configuredProvider();
  if (provider === 'webhook' || provider === 'resend' || provider === 'sendgrid') return;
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
  const provider = configuredProvider();
  if (provider === 'resend' || provider === 'sendgrid') return null;
  if (provider === 'webhook') {
    const url = String(process.env.EMAIL_WEBHOOK_URL || '').trim();
    if (!/^https?:\/\//i.test(url)) return lastReachable;
    if (lastReachable !== null && Date.now() - lastCheckedAt < CACHE_MS) return lastReachable;
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(4000) });
      await res.body?.cancel().catch(() => undefined);
      recordWebhookTransportResult(res.status < 500);
    } catch {
      recordWebhookTransportResult(false);
    }
    return lastReachable;
  }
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
