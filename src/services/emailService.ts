/**
 * Elite Go — Provider-independent Email Service (Phase 2 Production Hardened)
 *
 * Never report delivery as SENT / DELIVERED without provider evidence.
 * Supports:
 * - `resend` (`RESEND_API_KEY` + `EMAIL_FROM`)
 * - `sendgrid` (`SENDGRID_API_KEY` + `EMAIL_FROM`)
 * - `webhook` (`EMAIL_WEBHOOK_URL` + optional `EMAIL_WEBHOOK_TOKEN` + `EMAIL_FROM`)
 * - `dev-console` (safe queue-only development/test adapter)
 *
 * Credentials are read exclusively from process.env and are NEVER persisted in Firestore,
 * logged to stdout/stderr, or returned in API payloads.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import nodemailer, { type Transporter } from 'nodemailer';
import { db } from '../config/firebase';

export type EmailDeliveryStatus =
  | 'QUEUED'
  | 'RETRY_PENDING'
  | 'ACCEPTED' // provider accepted the send request (not necessarily mailbox-delivered)
  | 'SENT'     // provider confirmed acceptance/send
  | 'DELIVERED' // webhook confirmed mailbox delivery
  | 'BOUNCED'   // webhook/provider reported hard bounce or complaint
  | 'FAILED'
  | 'SUPPRESSED' // deliberately not sent (e.g. marketing without consent). Never reported as delivered.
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
  /** Defaults to TRANSACTIONAL (always sent). MARKETING needs recipientUid and recorded consent. */
  category?: 'SECURITY' | 'TRANSACTIONAL' | 'COMPLIANCE' | 'MARKETING';
  recipientUid?: string;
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
 * RegisterDomain Native SMTP Email Provider (`mail.elitego.co.za:465` SSL/TLS).
 */
export class RegisterDomainSmtpEmailProvider implements EmailProvider {
  readonly name = 'registerdomain-smtp';
  private transporter: Transporter | null = null;

  constructor(
    private readonly host: string = process.env.SMTP_HOST || 'mail.elitego.co.za',
    private readonly port: number = Number(process.env.SMTP_PORT || 465),
    private readonly secure: boolean = process.env.SMTP_SECURE !== 'false',
    private readonly user: string = (process.env.SMTP_USER || process.env.MAIL_USER || '').trim(),
    private readonly pass: string = (process.env.SMTP_PASS || process.env.MAIL_PASS || '').trim(),
    private readonly fromAddress: string = (process.env.MAIL_FROM || process.env.EMAIL_FROM || 'Elite Go <no-reply@elitego.co.za>').trim()
  ) {
    if (this.user && this.pass && this.host) {
      this.transporter = nodemailer.createTransport({
        host: this.host,
        port: this.port,
        secure: this.secure,
        auth: {
          user: this.user,
          pass: this.pass,
        },
        tls: {
          rejectUnauthorized: false,
        },
        connectionTimeout: timeoutMs(),
        greetingTimeout: timeoutMs(),
        socketTimeout: timeoutMs(),
      });
    }
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const attemptedAt = Date.now();
    if (!this.transporter) {
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: 'SMTP_CREDENTIALS_MISSING',
        errorMessage: 'SMTP_USER and SMTP_PASS environment variables are required.',
        retryable: false,
        attemptedAt,
      };
    }

    try {
      const logoPath = path.join(__dirname, '../assets/email-logo.png');
      const attachments: any[] = (message.attachments || []).map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType,
      }));

      if (message.htmlBody && message.htmlBody.includes('cid:elitego-logo@elitego.co.za') && fs.existsSync(logoPath)) {
        attachments.push({
          filename: 'ic_eg_logo.png',
          content: fs.readFileSync(logoPath),
          contentType: 'image/png',
          cid: 'elitego-logo@elitego.co.za',
        });
      }

      const { replyToForCategory } = await import('./brandAssets');
      const replyTo = replyToForCategory(message.category, message.metadata?.role);

      const info = await this.transporter.sendMail({
        from: this.fromAddress,
        replyTo,
        to: message.to,
        subject: message.subject,
        text: message.textBody,
        html: message.htmlBody,
        attachments,
        headers: {
          'X-Idempotency-Key': message.idempotencyKey,
        },
      });

      return {
        status: 'ACCEPTED',
        provider: this.name,
        providerMessageId: info.messageId || `smtp-${crypto.randomUUID()}`,
        evidence: `REGISTERDOMAIN_SMTP_ACCEPTED_${info.response || '250_OK'}`,
        errorMessage: null,
        retryable: false,
        attemptedAt,
      };
    } catch (err: any) {
      const msg = err?.message || 'SMTP delivery failed.';
      const isAuthError = /invalid credentials|authentication failed|535/i.test(msg);
      return {
        status: 'FAILED',
        provider: this.name,
        providerMessageId: null,
        evidence: isAuthError ? 'SMTP_AUTH_FAILED' : 'SMTP_SEND_FAILED',
        errorMessage: isAuthError ? 'RegisterDomain SMTP authentication failed (check SMTP_USER and SMTP_PASS).' : msg,
        retryable: !isAuthError,
        attemptedAt,
      };
    }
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
      const payloadString = JSON.stringify({
        from: this.fromAddress,
        to: message.to,
        subject: message.subject,
        textBody: message.textBody,
        htmlBody: message.htmlBody,
        idempotencyKey: message.idempotencyKey,
        metadata: message.metadata ?? {},
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Idempotency-Key': message.idempotencyKey,
      };
      if (this.bearerToken) {
        headers.Authorization = `Bearer ${this.bearerToken}`;
        headers['X-EliteGo-Signature'] = crypto
          .createHmac('sha256', this.bearerToken)
          .update(payloadString)
          .digest('hex');
      }
      const res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers,
        body: payloadString,
        signal: AbortSignal.timeout(timeoutMs()),
      });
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
  if (providerName === 'smtp' || providerName === 'registerdomain' || providerName === 'registerdomain-smtp' || process.env.SMTP_USER || process.env.SMTP_HOST) {
    const host = (process.env.SMTP_HOST || 'mail.elitego.co.za').trim();
    const port = Number(process.env.SMTP_PORT || 465);
    const secure = process.env.SMTP_SECURE !== 'false';
    const user = (process.env.SMTP_USER || process.env.MAIL_USER || '').trim();
    const pass = (process.env.SMTP_PASS || process.env.MAIL_PASS || '').trim();

    if (!user || !pass) {
      return new UnconfiguredSmtpEmailProvider(
        'registerdomain-smtp-unconfigured',
        'SMTP_USER and SMTP_PASS environment variables are required for RegisterDomain SMTP delivery.'
      );
    }

    if (!liveEmailSendAuthorized()) {
      return new DevConsoleEmailProvider();
    }

    return new RegisterDomainSmtpEmailProvider(host, port, secure, user, pass, fromAddress);
  }
  return new DevConsoleEmailProvider();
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
      prev.status === 'DELIVERED' ||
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

  // Marketing is the ONLY category the user can switch off. Security, transactional and compliance mail always goes.
  if (message.category === 'MARKETING') {
    const prefs = message.recipientUid ? await db.collection('email_preferences').doc(message.recipientUid).get() : null;
    if (!prefs || !prefs.exists || prefs.get('marketingOptIn') !== true) {
      const skipped: EmailDeliveryLog = {
        logId, idempotencyKey: message.idempotencyKey, to: maskEmail(message.to), toMasked: maskEmail(message.to), subject: message.subject,
        status: 'SUPPRESSED', provider: provider.name, providerMessageId: null, evidence: 'MARKETING_NOT_CONSENTED', errorMessage: null,
        attemptCount, createdAt, updatedAt: now, metadata: { ...(message.metadata ?? {}), category: 'MARKETING' },
      };
      await logRef.set(skipped);
      return skipped;
    }
  }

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

  const result = await provider.send(message);

  let status: EmailDeliveryStatus = result.status;
  if (result.status === 'FAILED' && result.retryable === true && attemptCount < MAX_EMAIL_ATTEMPTS) {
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
        category: message.category ?? null,
        recipientUid: message.recipientUid ?? null,
        // Attachment bytes are never stored. A retry cannot recreate them, so it is not sent without them (see processEmailOutboxTick).
        attachmentNames: (message.attachments ?? []).map((a) => a.filename),
        metadata: message.metadata ?? {},
        status: 'RETRY_PENDING',
        attemptCount,
        nextAttemptAtMs: result.attemptedAt + backoffMs,
        lastError: result.errorMessage,
        updatedAt: result.attemptedAt,
      },
      { merge: true }
    );
  } else if (result.status === 'ACCEPTED' || result.status === 'SENT' || (result.status === 'FAILED' && !result.retryable)) {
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
  };

  await logRef.set(log);
  return log;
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
    if (Array.isArray(d.attachmentNames) && d.attachmentNames.length > 0) {
      // Never send a statement or guide without its attachment. Mark it failed so the owner workflow can regenerate and resend.
      await doc.ref.set({ status: 'FAILED', lastError: 'ATTACHMENT_NOT_RECOVERABLE', updatedAt: nowMs }, { merge: true });
      await db.collection('emailDeliveryLogs').doc(doc.id).set({ status: 'FAILED', evidence: 'ATTACHMENT_NOT_RECOVERABLE', errorMessage: 'The attachment could not be recreated for a retry. Resend from the original workflow.', updatedAt: nowMs }, { merge: true });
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
        category: typeof d.category === 'string' ? (d.category as EmailMessage['category']) : undefined,
        recipientUid: typeof d.recipientUid === 'string' ? d.recipientUid : undefined,
        idempotencyKey: d.idempotencyKey,
        metadata: (d.metadata ?? {}) as Record<string, string>,
      },
      provider
    );
    if (log.status === 'ACCEPTED' || log.status === 'SENT') summary.sent += 1;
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
  const targetStatus: EmailDeliveryStatus = params.event === 'DELIVERED' ? 'DELIVERED' : 'BOUNCED';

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
      provider.name === 'resend' || provider.name === 'sendgrid' || provider.name === 'webhook',
  };
}
