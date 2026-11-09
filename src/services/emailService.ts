/**
 * Elite Go — Provider-independent Email Service (Stage 6 closure)
 *
 * Never report delivery as SENT / successful without provider evidence.
 * When no paid provider credentials are configured, the DevConsoleEmailProvider
 * queues the message for inspection and returns ACCEPTED only for the queue
 * operation — not as proof of mailbox delivery.
 */

import crypto from 'crypto';
import { db } from '../config/firebase';

export type EmailDeliveryStatus =
  | 'QUEUED'
  | 'ACCEPTED'   // provider accepted the send request (not necessarily delivered)
  | 'FAILED'
  | 'UNKNOWN'
  | 'SENT';       // only when provider evidence confirms acceptance/send

export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface EmailMessage {
  to: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  attachments?: EmailAttachment[];
  idempotencyKey: string;
  metadata?: Record<string, string>;
}

export interface EmailSendResult {
  status: EmailDeliveryStatus;
  provider: string;
  providerMessageId: string | null;
  evidence: string;
  errorMessage: string | null;
  attemptedAt: number;
}

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

function maskEmail(value: string): string {
  const [user, domain] = String(value || '').split('@');
  if (!domain) return '(redacted)';
  const prefix = user.slice(0, 1) || '*';
  return `${prefix}***@${domain}`;
}

/**
 * Safe development/test provider.
 * Does NOT claim mailbox delivery. Logs payload metadata and stores a queue record.
 */
export class DevConsoleEmailProvider implements EmailProvider {
  readonly name = 'dev-console';

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    const queueId = crypto.createHash('sha256').update(message.idempotencyKey).digest('hex').slice(0, 24);

    console.log(
      `[EmailService:dev-console] QUEUED idempotency=${message.idempotencyKey} ` +
      `to=${maskEmail(message.to)} subject="${message.subject}" ` +
      `attachments=${message.attachments?.length ?? 0} ` +
      `bytes=${message.attachments?.reduce((n, a) => n + a.content.length, 0) ?? 0}`
    );

    await db.collection('emailOutbox').doc(queueId).set(
      {
        queueId,
        idempotencyKey: message.idempotencyKey,
        to: message.to,
        subject: message.subject,
        provider: this.name,
        status: 'QUEUED',
        attachmentNames: (message.attachments ?? []).map((a) => a.filename),
        attachmentBytes: (message.attachments ?? []).reduce((n, a) => n + a.content.length, 0),
        metadata: message.metadata ?? {},
        // Never store raw PDF bytes in outbox indefinitely for privacy; keep size only
        textBodyPreview: message.textBody.slice(0, 200),
        createdAt: attemptedAt,
        updatedAt: attemptedAt,
        evidence: 'DEV_CONSOLE_QUEUE_ONLY — no SMTP/API provider configured',
      },
      { merge: true }
    );

    return {
      status: 'QUEUED',
      provider: this.name,
      providerMessageId: `dev-queue-${queueId}`,
      evidence: 'DEV_CONSOLE_QUEUE_ONLY — no paid email provider credentials configured',
      errorMessage: null,
      attemptedAt,
    };
  }
}

/**
 * Placeholder for a real provider (SendGrid / SES / SMTP).
 * Activated only when EMAIL_PROVIDER + credentials are present.
 * Without credentials this class is never selected.
 */
export class UnconfiguredSmtpEmailProvider implements EmailProvider {
  readonly name = 'smtp-unconfigured';

  async send(_message: EmailMessage): Promise<EmailSendResult> {
    return {
      status: 'FAILED',
      provider: this.name,
      providerMessageId: null,
      evidence: 'SMTP_NOT_CONFIGURED',
      errorMessage:
        'EMAIL_SMTP_HOST / EMAIL_SMTP_USER / EMAIL_SMTP_PASS not configured. ' +
        'No paid email service has been activated.',
      attemptedAt: Date.now(),
    };
  }
}

export function resolveEmailProvider(): EmailProvider {
  const providerName = (process.env.EMAIL_PROVIDER ?? 'dev-console').toLowerCase();
  if (providerName === 'smtp') {
    const host = process.env.EMAIL_SMTP_HOST;
    const user = process.env.EMAIL_SMTP_USER;
    const pass = process.env.EMAIL_SMTP_PASS;
    if (!host || !user || !pass) {
      return new UnconfiguredSmtpEmailProvider();
    }
    // Paid SMTP activation requires separate approval — keep unconfigured until approved.
    return new UnconfiguredSmtpEmailProvider();
  }
  return new DevConsoleEmailProvider();
}

export interface EmailDeliveryLog {
  logId: string;
  idempotencyKey: string;
  to: string;
  subject: string;
  status: EmailDeliveryStatus;
  provider: string;
  providerMessageId: string | null;
  evidence: string;
  errorMessage: string | null;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  metadata: Record<string, string>;
}

const MAX_EMAIL_ATTEMPTS = 3;

/**
 * Sends an email with idempotency and retry tracking.
 * Duplicate calls with the same idempotency key do not create a second send
 * when a prior attempt already reached ACCEPTED or SENT.
 */
export async function sendEmailWithRetry(
  message: EmailMessage,
  provider: EmailProvider = resolveEmailProvider()
): Promise<EmailDeliveryLog> {
  const logId = crypto.createHash('sha256').update(message.idempotencyKey).digest('hex').slice(0, 24);
  const logRef = db.collection('emailDeliveryLogs').doc(logId);
  const existing = await logRef.get();

  if (existing.exists) {
    const prev = existing.data() as EmailDeliveryLog;
    if (prev.status === 'SENT' || prev.status === 'ACCEPTED') {
      return prev; // already accepted by provider — do not re-send
    }
    if (prev.attemptCount >= MAX_EMAIL_ATTEMPTS && prev.status === 'FAILED') {
      return prev;
    }
  }

  const attemptCount = existing.exists ? ((existing.data() as EmailDeliveryLog).attemptCount + 1) : 1;
  const result = await provider.send(message);

  // Never promote QUEUED (dev) to SENT — only ACCEPTED/SENT with provider evidence
  const status: EmailDeliveryStatus = result.status;

  const log: EmailDeliveryLog = {
    logId,
    idempotencyKey: message.idempotencyKey,
    to: message.to,
    subject: message.subject,
    status,
    provider: result.provider,
    providerMessageId: result.providerMessageId,
    evidence: result.evidence,
    errorMessage: result.errorMessage,
    attemptCount,
    createdAt: existing.exists ? (existing.data() as EmailDeliveryLog).createdAt : result.attemptedAt,
    updatedAt: result.attemptedAt,
    metadata: message.metadata ?? {},
  };

  await logRef.set(log);
  return log;
}
