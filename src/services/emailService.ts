/**
 * Elite Go — Provider-independent Email Service (Phase 2 Production Hardened)
 *
 * Never report delivery as SENT / DELIVERED without provider evidence.
 * Supports:
 * - `resend` (`RESEND_API_KEY` + `EMAIL_FROM`)
 * - `sendgrid` (`SENDGRID_API_KEY` + `EMAIL_FROM`)
 * - `webhook` (`EMAIL_WEBHOOK_URL` + optional `EMAIL_WEBHOOK_TOKEN` + `EMAIL_FROM`)
 * - `smtp` (mail.elitego.co.za:465 implicit TLS, department mailboxes)
 * - `dev-console` (safe queue-only development/test adapter)
 *
 * Credentials are read exclusively from process.env and are NEVER persisted in Firestore,
 * logged to stdout/stderr, or returned in API payloads.
 */

import crypto from 'crypto';
import { db } from '../config/firebase';
import { sendSmtpMail } from './smtpClient';
import {
  SMTP_MAILBOXES,
  anySmtpMailboxConfigured,
  mailboxConfigured,
  mailboxPassword,
  mailboxUser,
  resolveMailboxId,
  smtpMailboxPresence,
  type SmtpMailboxId,
} from './smtpMailboxes';
import { recordWebhookTransportResult } from './smtpReachability';

export type EmailDeliveryStatus =
  | 'QUEUED'
  | 'SENDING'
  | 'RETRY_PENDING'
  | 'SMTP_ACCEPTED'
  | 'ACCEPTED' // provider accepted the send request (not necessarily mailbox-delivered)
  | 'SENT'     // provider confirmed acceptance/send
  | 'DELIVERY_CONFIRMED'
  | 'DELIVERED' // webhook confirmed mailbox delivery
  | 'BOUNCED'   // webhook/provider reported hard bounce or complaint
  | 'FAILED'
  | 'UNKNOWN';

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
  mailbox?: SmtpMailboxId;
}

export interface EmailSendResult {
  status: EmailDeliveryStatus;
  provider: string;
  providerMessageId: string | null;
  evidence: string;
  errorMessage: string | null;
  retryable?: boolean;
  attemptedAt: number;
}

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export function maskEmail(value: string): string {
  const [user, domain] = String(value || '').split('@');
  if (!domain) return '(redacted)';
  const prefix = user.slice(0, 1) || '*';
  return `${prefix}***@${domain}`;
}

export function isValidEmailAddress(email: unknown): email is string {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function emailHash(email: string): string {
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);
}

function timeoutMs(): number {
  const parsed = Number(process.env.EMAIL_REQUEST_TIMEOUT_MS || 10_000);
  return Number.isFinite(parsed) && parsed >= 500 ? Math.min(30_000, parsed) : 10_000;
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
        toMasked: maskEmail(message.to),
        toHash: emailHash(message.to),
        subject: message.subject,
        provider: this.name,
        status: 'QUEUED',
        attachmentNames: (message.attachments ?? []).map((a) => a.filename),
        attachmentBytes: (message.attachments ?? []).reduce((n, a) => n + a.content.length, 0),
        metadata: message.metadata ?? {},
        textBodyPreview: message.metadata?.sensitive === '1' ? '[redacted]' : message.textBody.slice(0, 200),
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
      retryable: false,
      attemptedAt,
    };
  }
}

export class UnconfiguredSmtpEmailProvider implements EmailProvider {
  readonly name: string;
  private readonly reason: string;

  constructor(name = 'smtp-unconfigured', reason?: string) {
    this.name = name;
    this.reason =
      reason ??
      'EMAIL_SMTP_HOST / EMAIL_SMTP_USER / EMAIL_SMTP_PASS not configured. No paid email service has been activated.';
  }

  async send(_message: EmailMessage): Promise<EmailSendResult> {
    return {
      status: 'FAILED',
      provider: this.name,
      providerMessageId: null,
      evidence: 'EMAIL_PROVIDER_UNCONFIGURED',
      errorMessage: this.reason,
      retryable: false,
      attemptedAt: Date.now(),
    };
  }
}

/**
 * Resend HTTPS Email Provider (`POST https://api.resend.com/emails`).
 */
export class ResendEmailProvider implements EmailProvider {
  readonly name = 'resend';

  constructor(
    private readonly apiKey: string,
    private readonly fromAddress: string,
    private readonly endpoint = 'https://api.resend.com/emails',
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    try {
      const payload: Record<string, unknown> = {
        from: this.fromAddress,
        to: [message.to],
        subject: message.subject,
        text: message.textBody,
        ...(message.htmlBody ? { html: message.htmlBody } : {}),
        ...(message.attachments?.length
          ? {
              attachments: message.attachments.map((a) => ({
                filename: a.filename,
                content: a.content.toString('base64'),
                content_type: a.contentType,
              })),
            }
          : {}),
      };
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': message.idempotencyKey.slice(0, 255),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs()),
      });

      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (res.ok && typeof body.id === 'string') {
        return {
          status: 'ACCEPTED',
          provider: this.name,
          providerMessageId: body.id,
          evidence: `RESEND_HTTP_${res.status}`,
          errorMessage: null,
          retryable: false,
          attemptedAt,
        };
      }
      const retryable = res.status === 429 || res.status >= 500;
      const errMsg =
        res.status === 401 || res.status === 403
          ? 'Email provider authentication failed (check provider API key configuration).'
          : typeof body.message === 'string'
            ? body.message.slice(0, 200)
            : `Email provider returned HTTP ${res.status}`;
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: `RESEND_HTTP_${res.status}`,
        errorMessage: errMsg,
        retryable,
        attemptedAt,
      };
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: isTimeout ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK_ERROR',
        errorMessage: isTimeout ? 'Email provider request timed out.' : 'Email provider network error.',
        retryable: true,
        attemptedAt,
      };
    }
  }
}

/**
 * SendGrid HTTPS Email Provider (`POST https://api.sendgrid.com/v3/mail/send`).
 */
export class SendGridEmailProvider implements EmailProvider {
  readonly name = 'sendgrid';

  constructor(
    private readonly apiKey: string,
    private readonly fromAddress: string,
    private readonly endpoint = 'https://api.sendgrid.com/v3/mail/send',
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    try {
      const content: Array<{ type: string; value: string }> = [{ type: 'text/plain', value: message.textBody }];
      if (message.htmlBody) content.push({ type: 'text/html', value: message.htmlBody });

      const payload: Record<string, unknown> = {
        personalizations: [
          {
            to: [{ email: message.to }],
            custom_args: { idempotencyKey: message.idempotencyKey },
          },
        ],
        from: { email: this.fromAddress },
        subject: message.subject,
        content,
        ...(message.attachments?.length
          ? {
              attachments: message.attachments.map((a) => ({
                content: a.content.toString('base64'),
                type: a.contentType,
                filename: a.filename,
                disposition: 'attachment',
              })),
            }
          : {}),
      };

      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs()),
      });

      if (res.ok) {
        const msgId = res.headers?.get?.('x-message-id') || `sg-${crypto.randomUUID()}`;
        return {
          status: 'ACCEPTED',
          provider: this.name,
          providerMessageId: msgId,
          evidence: `SENDGRID_HTTP_${res.status}`,
          errorMessage: null,
          retryable: false,
          attemptedAt,
        };
      }
      const retryable = res.status === 429 || res.status >= 500;
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: `SENDGRID_HTTP_${res.status}`,
        errorMessage:
          res.status === 401 || res.status === 403
            ? 'SendGrid authentication failed (check SENDGRID_API_KEY).'
            : `SendGrid returned HTTP ${res.status}`,
        retryable,
        attemptedAt,
      };
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: isTimeout ? 'SENDGRID_TIMEOUT' : 'SENDGRID_NETWORK_ERROR',
        errorMessage: isTimeout ? 'SendGrid request timed out.' : 'SendGrid network error.',
        retryable: true,
        attemptedAt,
      };
    }
  }
}

/**
 * Generic authenticated HTTPS webhook relay provider (`EMAIL_WEBHOOK_URL`).
 */
export class WebhookEmailProvider implements EmailProvider {
  readonly name = 'webhook';

  constructor(
    private readonly webhookUrl: string,
    private readonly fromAddress: string,
    private readonly bearerToken?: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Idempotency-Key': message.idempotencyKey,
      };
      if (this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
      const mailboxRaw = message.mailbox || message.metadata?.mailbox;
      const from = mailboxRaw ? `Elite Go <${SMTP_MAILBOXES[resolveMailboxId(mailboxRaw)].address}>` : this.fromAddress;
      const res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from,
          to: message.to,
          subject: message.subject,
          textBody: message.textBody,
          htmlBody: message.htmlBody,
          idempotencyKey: message.idempotencyKey,
          metadata: message.metadata ?? {},
        }),
        signal: AbortSignal.timeout(timeoutMs()),
      });
      recordWebhookTransportResult(res.status < 500);
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (res.ok) {
        return {
          status: 'ACCEPTED',
          provider: this.name,
          providerMessageId: typeof body.messageId === 'string' ? body.messageId : `wh-${crypto.randomUUID()}`,
          evidence: `WEBHOOK_HTTP_${res.status}`,
          errorMessage: null,
          retryable: false,
          attemptedAt,
        };
      }
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: `WEBHOOK_HTTP_${res.status}`,
        errorMessage: `Webhook relay returned HTTP ${res.status}`,
        retryable: res.status === 429 || res.status >= 500,
        attemptedAt,
      };
    } catch (err) {
      recordWebhookTransportResult(false);
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: isTimeout ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_NETWORK_ERROR',
        errorMessage: isTimeout ? 'Webhook email relay timed out.' : 'Webhook email relay network error.',
        retryable: true,
        attemptedAt,
      };
    }
  }
}

function liveEmailSendAuthorized(): boolean {
  const eliteEnv = String(process.env.ELITE_ENV || '').toUpperCase();
  const live = process.env.LIVE_SEND === '1' || process.env.OTP_LIVE_SEND === '1' || process.env.EMAIL_LIVE_SEND === '1';
  if (!live) return false;
  if (eliteEnv === 'EMULATOR_PILOT' && process.env.OTP_LIVE_SEND_FORCE !== '1') return false;
  return true;
}

export function resolveEmailProvider(): EmailProvider {
  const providerName = (process.env.EMAIL_PROVIDER ?? 'dev-console').toLowerCase().trim();
  const fromAddress = (process.env.EMAIL_FROM || 'Elite Go <no-reply@elitego.co.za>').trim();

  if (providerName === 'resend') {
    const key = (process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '').trim();
    if (!key) {
      return new UnconfiguredSmtpEmailProvider('resend-unconfigured', 'RESEND_API_KEY is not configured.');
    }
    if (!liveEmailSendAuthorized()) {
      return new DevConsoleEmailProvider();
    }
    return new ResendEmailProvider(key, fromAddress);
  }
  if (providerName === 'sendgrid') {
    const key = (process.env.SENDGRID_API_KEY || process.env.EMAIL_API_KEY || '').trim();
    if (!key) {
      return new UnconfiguredSmtpEmailProvider('sendgrid-unconfigured', 'SENDGRID_API_KEY is not configured.');
    }
    if (!liveEmailSendAuthorized()) {
      return new DevConsoleEmailProvider();
    }
    return new SendGridEmailProvider(key, fromAddress);
  }
  if (providerName === 'webhook') {
    const url = (process.env.EMAIL_WEBHOOK_URL || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      return new UnconfiguredSmtpEmailProvider('webhook-unconfigured', 'EMAIL_WEBHOOK_URL is not configured.');
    }
    // Credentials / webhook URL alone never authorize paid or relayed send.
    if (!liveEmailSendAuthorized()) {
      return new DevConsoleEmailProvider();
    }
    return new WebhookEmailProvider(url, fromAddress, process.env.EMAIL_WEBHOOK_TOKEN?.trim());
  }
  if (providerName === 'smtp') {
    if (!anySmtpMailboxConfigured()) {
      return new UnconfiguredSmtpEmailProvider(
        'smtp-unconfigured',
        'SMTP mailbox passwords are not configured. No email was sent.'
      );
    }
    if (!liveEmailSendAuthorized()) {
      return new DevConsoleEmailProvider();
    }
    return new SmtpEmailProvider();
  }
  return new DevConsoleEmailProvider();
}

export class SmtpEmailProvider implements EmailProvider {
  readonly name = 'smtp';

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    const mailbox = resolveMailboxId(message.mailbox || message.metadata?.mailbox);
    if (!mailboxConfigured(mailbox)) {
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: 'SMTP_MAILBOX_UNCONFIGURED',
        errorMessage: `SMTP mailbox ${mailbox} is not configured.`,
        retryable: false,
        attemptedAt,
      };
    }
    const result = await sendSmtpMail({
      user: mailboxUser(mailbox),
      pass: mailboxPassword(mailbox),
      from: SMTP_MAILBOXES[mailbox].address,
      to: message.to,
      subject: message.subject,
      textBody: message.textBody,
      htmlBody: message.htmlBody,
      attachments: message.attachments,
    });
    if (result.accepted) {
      return {
        status: 'SMTP_ACCEPTED',
        provider: this.name,
        providerMessageId: result.messageId,
        evidence: result.evidence,
        errorMessage: null,
        retryable: false,
        attemptedAt,
      };
    }
    return {
      status: 'FAILED',
      provider: this.name,
      providerMessageId: null,
      evidence: result.evidence,
      errorMessage: result.errorMessage,
      retryable: result.retryable,
      attemptedAt,
    };
  }
}

export interface EmailDeliveryLog {
  logId: string;
  idempotencyKey: string;
  to: string;
  toMasked: string;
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
  eventType?: string | null;
  mailbox?: string | null;
  from?: string | null;
  relatedId?: string | null;
  recipientUid?: string | null;
  audience?: string | null;
}

const MAX_EMAIL_ATTEMPTS = 3;

export async function emailDeliveryLogFor(idempotencyKey: string): Promise<EmailDeliveryLog | null> {
  const logId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
  const snap = await db.collection('emailDeliveryLogs').doc(logId).get();
  return snap.exists ? (snap.data() as EmailDeliveryLog) : null;
}

/**
 * Sends an email with idempotency, email validation, bounce suppression, and retry outbox queueing.
 * Duplicate calls with the same idempotencyKey do not re-send when a prior attempt reached
 * ACCEPTED, SENT, DELIVERED, or BOUNCED.
 */
export async function sendEmailWithRetry(
  message: EmailMessage,
  provider: EmailProvider = resolveEmailProvider()
): Promise<EmailDeliveryLog> {
  const logId = crypto.createHash('sha256').update(message.idempotencyKey).digest('hex').slice(0, 24);
  const logRef = db.collection('emailDeliveryLogs').doc(logId);
  const outboxRef = db.collection('emailOutbox').doc(logId);
  const existing = await logRef.get();
  const now = Date.now();

  if (existing.exists) {
    const prev = existing.data() as EmailDeliveryLog;
    if (
      prev.status === 'SENT' ||
      prev.status === 'ACCEPTED' ||
      prev.status === 'SMTP_ACCEPTED' ||
      prev.status === 'DELIVERED' ||
      prev.status === 'DELIVERY_CONFIRMED' ||
      prev.status === 'BOUNCED'
    ) {
      return prev;
    }
    if (prev.attemptCount >= MAX_EMAIL_ATTEMPTS && prev.status === 'FAILED') {
      return prev;
    }
  }

  const attemptCount = existing.exists ? (existing.data() as EmailDeliveryLog).attemptCount + 1 : 1;
  const createdAt = existing.exists ? (existing.data() as EmailDeliveryLog).createdAt : now;

  // Validate recipient address before invoking external providers.
  if (!isValidEmailAddress(message.to)) {
    const invalidLog: EmailDeliveryLog = {
      logId,
      idempotencyKey: message.idempotencyKey,
      to: maskEmail(message.to),
      toMasked: maskEmail(message.to),
      subject: message.subject,
      status: 'FAILED',
      provider: provider.name,
      providerMessageId: null,
      evidence: 'INVALID_EMAIL_ADDRESS',
      errorMessage: 'Recipient email address is invalid.',
      attemptCount,
      createdAt,
      updatedAt: now,
      metadata: message.metadata ?? {},
    };
    await logRef.set(invalidLog);
    return invalidLog;
  }

  // Respect hard-bounce / complaint suppression list.
  const supSnap = await db.collection('emailSuppressions').doc(emailHash(message.to)).get();
  if (supSnap.exists && supSnap.data()?.active !== false) {
    const suppressedLog: EmailDeliveryLog = {
      logId,
      idempotencyKey: message.idempotencyKey,
      to: message.to,
      toMasked: maskEmail(message.to),
      subject: message.subject,
      status: 'BOUNCED',
      provider: provider.name,
      providerMessageId: null,
      evidence: `SUPPRESSED_${String(supSnap.data()?.reason ?? 'HARD_BOUNCE')}`,
      errorMessage: 'Recipient is suppressed due to a previous bounce or complaint.',
      attemptCount,
      createdAt,
      updatedAt: now,
      metadata: message.metadata ?? {},
    };
    await logRef.set(suppressedLog);
    return suppressedLog;
  }

  if (message.metadata?.sensitive !== '1') {
    await outboxRef.set(
      {
        queueId: logId,
        idempotencyKey: message.idempotencyKey,
        to: message.to,
        toMasked: maskEmail(message.to),
        subject: message.subject,
        textBody: message.textBody,
        htmlBody: message.htmlBody ?? null,
        metadata: message.metadata ?? {},
        status: 'SENDING',
        updatedAt: Date.now(),
      },
      { merge: true }
    );
  }
  await logRef.set({ status: 'SENDING', updatedAt: Date.now(), attemptCount }, { merge: true });
  const result = await provider.send(message);

  let status: EmailDeliveryStatus = result.status;
  if (result.status === 'FAILED' && result.retryable === true && attemptCount < MAX_EMAIL_ATTEMPTS) {
    if (message.metadata?.sensitive === '1') {
      status = 'FAILED';
    } else {
      status = 'RETRY_PENDING';
      const backoffMs = Math.pow(2, attemptCount) * 30_000;
      await outboxRef.set(
        {
          queueId: logId,
          idempotencyKey: message.idempotencyKey,
          to: message.to,
          toMasked: maskEmail(message.to),
          subject: message.subject,
          textBody: message.textBody,
          htmlBody: message.htmlBody ?? null,
          metadata: message.metadata ?? {},
          status: 'RETRY_PENDING',
          attemptCount,
          nextAttemptAtMs: result.attemptedAt + backoffMs,
          lastError: result.errorMessage,
          updatedAt: result.attemptedAt,
        },
        { merge: true }
      );
    }
  } else if (
    result.status === 'ACCEPTED' ||
    result.status === 'SENT' ||
    result.status === 'SMTP_ACCEPTED' ||
    (result.status === 'FAILED' && !result.retryable)
  ) {
    await outboxRef.set(
      {
        queueId: logId,
        idempotencyKey: message.idempotencyKey,
        status: result.status,
        provider: result.provider,
        providerMessageId: result.providerMessageId,
        updatedAt: result.attemptedAt,
      },
      { merge: true }
    ).catch(() => {});
  }

  const log: EmailDeliveryLog = {
    logId,
    idempotencyKey: message.idempotencyKey,
    to: message.to,
    toMasked: maskEmail(message.to),
    subject: message.subject,
    status,
    provider: result.provider,
    providerMessageId: result.providerMessageId,
    evidence: result.evidence,
    errorMessage: result.errorMessage,
    attemptCount,
    createdAt,
    updatedAt: result.attemptedAt,
    metadata: message.metadata ?? {},
    eventType: message.metadata?.eventType || message.metadata?.category || null,
    mailbox: message.metadata?.mailbox || message.mailbox || 'noreply',
    from: message.metadata?.from || null,
    relatedId: message.metadata?.relatedId || null,
    recipientUid: message.metadata?.recipientUid || null,
    audience: message.metadata?.audience || null,
  };

  await logRef.set(log);
  return log;
}

export async function listEmailDeliveryLogs(limit = 50): Promise<Array<Record<string, unknown>>> {
  const snap = await db.collection('emailDeliveryLogs').orderBy('updatedAt', 'desc').limit(Math.min(100, Math.max(1, limit))).get();
  return snap.docs.map((doc) => {
    const data = doc.data() || {};
    const sensitive = String(data.metadata?.sensitive || '') === '1';
    return {
      logId: data.logId || doc.id,
      eventType: data.eventType || data.metadata?.eventType || null,
      audience: data.audience || data.metadata?.audience || null,
      to: data.to || data.toMasked || null,
      toMasked: data.toMasked || null,
      from: data.from || data.metadata?.from || null,
      mailbox: data.mailbox || data.metadata?.mailbox || null,
      relatedId: data.relatedId || data.metadata?.relatedId || null,
      recipientUid: data.recipientUid || data.metadata?.recipientUid || null,
      subject: sensitive ? '[sensitive notification]' : data.subject || null,
      status: data.status || 'UNKNOWN',
      provider: data.provider || null,
      providerMessageId: data.providerMessageId || null,
      evidence: data.evidence || null,
      errorMessage: data.errorMessage || null,
      attemptCount: data.attemptCount || 1,
      createdAt: data.createdAt || null,
      updatedAt: data.updatedAt || null,
    };
  });
}

export async function retryEmailDelivery(logId: string): Promise<EmailDeliveryLog> {
  const snap = await db.collection('emailDeliveryLogs').doc(logId).get();
  if (!snap.exists) {
    const err: any = new Error('Email log not found.');
    err.status = 404;
    throw err;
  }
  const prev = snap.data() as EmailDeliveryLog;
  if (String(prev.metadata?.sensitive || '') === '1') {
    const err: any = new Error('Sensitive messages cannot be retried from stored content. Ask the user to request a new code.');
    err.status = 409;
    throw err;
  }
  const outbox = await db.collection('emailOutbox').doc(logId).get();
  const payload = outbox.exists ? outbox.data() || {} : {};
  const to = typeof payload.to === 'string' ? payload.to : prev.to;
  const textBody = typeof payload.textBody === 'string' ? payload.textBody : '';
  if (!textBody) {
    const err: any = new Error('Retry payload is unavailable for this email.');
    err.status = 409;
    throw err;
  }
  await snap.ref.set({ status: 'QUEUED', attemptCount: 0, updatedAt: Date.now() }, { merge: true });
  return sendEmailWithRetry({
    to,
    subject: prev.subject,
    textBody,
    htmlBody: typeof payload.htmlBody === 'string' ? payload.htmlBody : undefined,
    idempotencyKey: `${prev.idempotencyKey}:retry:${Date.now()}`,
    metadata: prev.metadata || {},
  });
}

/** Retries pending emailOutbox items whose backoff has elapsed. */
export async function processEmailOutboxTick(
  nowMs = Date.now(),
  provider: EmailProvider = resolveEmailProvider()
): Promise<{ checked: number; retried: number; sent: number; failed: number }> {
  const summary = { checked: 0, retried: 0, sent: 0, failed: 0 };
  const snap = await db
    .collection('emailOutbox')
    .where('status', '==', 'RETRY_PENDING')
    .where('nextAttemptAtMs', '<=', nowMs)
    .limit(50)
    .get()
    .catch(async () => db.collection('emailOutbox').where('status', '==', 'RETRY_PENDING').limit(50).get());

  for (const doc of snap.docs) {
    const d = doc.data() ?? {};
    if (Number(d.nextAttemptAtMs ?? 0) > nowMs) continue;
    summary.checked += 1;
    if (typeof d.to !== 'string' || typeof d.idempotencyKey !== 'string' || typeof d.subject !== 'string') {
      await doc.ref.set({ status: 'FAILED', lastError: 'Missing retry payload', updatedAt: nowMs }, { merge: true });
      summary.failed += 1;
      continue;
    }
    summary.retried += 1;
    const log = await sendEmailWithRetry(
      {
        to: d.to,
        subject: d.subject,
        textBody: String(d.textBody ?? ''),
        htmlBody: typeof d.htmlBody === 'string' ? d.htmlBody : undefined,
        idempotencyKey: d.idempotencyKey,
        metadata: (d.metadata ?? {}) as Record<string, string>,
        mailbox: ((d.metadata ?? {}) as Record<string, string>).mailbox as any,
      },
      provider
    );
    if (log.status === 'ACCEPTED' || log.status === 'SENT' || log.status === 'SMTP_ACCEPTED') summary.sent += 1;
    else if (log.status === 'FAILED' || log.status === 'BOUNCED') summary.failed += 1;
  }
  return summary;
}

/** Records delivery, bounce, or spam complaint feedback from an email provider webhook or admin action. */
export async function recordEmailProviderEvent(params: {
  idempotencyKey?: string;
  email?: string;
  event: 'DELIVERED' | 'BOUNCED' | 'COMPLAINED';
  providerMessageId?: string;
  reason?: string;
}): Promise<{ updated: boolean; suppressed: boolean }> {
  const now = Date.now();
  let updated = false;
  let suppressed = false;
  const targetStatus: EmailDeliveryStatus = params.event === 'DELIVERED' ? 'DELIVERY_CONFIRMED' : 'BOUNCED';

  if (params.idempotencyKey) {
    const logId = crypto.createHash('sha256').update(params.idempotencyKey).digest('hex').slice(0, 24);
    const ref = db.collection('emailDeliveryLogs').doc(logId);
    const snap = await ref.get();
    if (snap.exists) {
      await ref.set(
        {
          status: targetStatus,
          evidence: `PROVIDER_EVENT_${params.event}`,
          errorMessage: params.event === 'DELIVERED' ? null : (params.reason ?? params.event).slice(0, 200),
          updatedAt: now,
        },
        { merge: true }
      );
      updated = true;
    }
  } else if (params.providerMessageId) {
    const snap = await db
      .collection('emailDeliveryLogs')
      .where('providerMessageId', '==', params.providerMessageId)
      .limit(1)
      .get();
    if (!snap.empty) {
      const doc = snap.docs[0];
      await doc.ref.set(
        {
          status: targetStatus,
          evidence: `PROVIDER_EVENT_${params.event}`,
          errorMessage: params.event === 'DELIVERED' ? null : (params.reason ?? params.event).slice(0, 200),
          updatedAt: now,
        },
        { merge: true }
      );
      updated = true;
      if (!params.email && typeof doc.data().to === 'string') {
        params.email = doc.data().to;
      }
    }
  }

  if ((params.event === 'BOUNCED' || params.event === 'COMPLAINED') && params.email && isValidEmailAddress(params.email)) {
    const hash = emailHash(params.email);
    await db.collection('emailSuppressions').doc(hash).set(
      {
        emailHash: hash,
        emailMasked: maskEmail(params.email),
        reason: params.event,
        detail: (params.reason ?? '').slice(0, 200),
        active: true,
        updatedAt: now,
      },
      { merge: true }
    );
    suppressed = true;
  }

  return { updated, suppressed };
}

export function describeEmailProviderStatus() {
  const configured = (process.env.EMAIL_PROVIDER ?? 'dev-console').toLowerCase().trim();
  const provider = resolveEmailProvider();
  return {
    configuredProvider: configured,
    resolvedProvider: provider.name,
    liveConfigured:
      provider.name === 'resend' || provider.name === 'sendgrid' || provider.name === 'webhook' || provider.name === 'smtp',
    smtpMailboxes: smtpMailboxPresence(),
    note: 'SMTP_ACCEPTED means the mail server accepted the message. It is not inbox delivery.',
  };
}
