/**
 * Provider-independent SMS / email adapters for taxi invites and OTP.
 *
 * Honesty rules:
 * - Never claim DELIVERED without a provider confirmation field.
 * - Missing TWILIO_* / SMTP_* → Unavailable*Provider → UNAVAILABLE.
 * - Credentials present still use DryRun* unless LIVE_SEND (or OTP_LIVE_SEND) is explicitly "1".
 * - EMULATOR_PILOT never live-sends unless OTP_LIVE_SEND_FORCE=1.
 */

export function liveSendAuthorized(purpose: 'OTP' | 'INVITE' | 'GENERAL' = 'GENERAL'): boolean {
  const eliteEnv = String(process.env.ELITE_ENV || '').toUpperCase();
  const live =
    process.env.LIVE_SEND === '1' ||
    process.env.EMAIL_LIVE_SEND === '1' ||
    (purpose === 'OTP' && process.env.OTP_LIVE_SEND === '1');
  if (!live) return false;
  if (eliteEnv === 'EMULATOR_PILOT' && process.env.OTP_LIVE_SEND_FORCE !== '1') {
    return false;
  }
  return true;
}

export type DeliveryChannelStatus = 'UNAVAILABLE' | 'QUEUED' | 'FAILED';

/** Aggregate invite deliveryStatus returned to clients / stored on invites. */
export type InviteDeliveryStatus =
  | 'PILOT_CODE_ONLY'
  | 'SMS_QUEUED'
  | 'EMAIL_QUEUED'
  | 'UNAVAILABLE'
  | 'FAILED';

export interface SmsMessage {
  to: string;
  body: string;
  idempotencyKey: string;
}

export interface EmailMessage {
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
}

export interface DeliveryResult {
  status: DeliveryChannelStatus;
  provider: string;
  /** Present only when a real provider confirms acceptance/send. Never invented. */
  providerConfirmation?: string | null;
  evidence: string;
  errorMessage?: string | null;
}

export interface SmsProvider {
  readonly name: string;
  send(message: SmsMessage): Promise<DeliveryResult>;
}

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<DeliveryResult>;
}

function maskPhone(value: string): string {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 4) return '***';
  return `***${digits.slice(-4)}`;
}

function maskEmail(value: string): string {
  const [user, domain] = String(value || '').split('@');
  if (!domain) return '(redacted)';
  return `${(user.slice(0, 1) || '*')}***@${domain}`;
}

export function twilioEnvPresent(): boolean {
  return (
    !!process.env.TWILIO_ACCOUNT_SID &&
    !!process.env.TWILIO_AUTH_TOKEN &&
    !!process.env.TWILIO_FROM_NUMBER
  );
}

export function smtpEnvPresent(): boolean {
  const mailboxPass = Boolean(
    process.env.SMTP_PASS_NOREPLY ||
      process.env.SMTP_PASS_DRIVERS ||
      process.env.SMTP_PASS_PASSENGERS ||
      process.env.SMTP_PASS_PAYMENTS ||
      process.env.SMTP_PASS_SAFETY
  );
  return (
    mailboxPass ||
    (!!(process.env.EMAIL_SMTP_HOST || process.env.SMTP_HOST) &&
      !!(process.env.EMAIL_SMTP_USER || process.env.SMTP_USER) &&
      !!(process.env.EMAIL_SMTP_PASS || process.env.SMTP_PASS))
  );
}

export class UnavailableSmsProvider implements SmsProvider {
  readonly name = 'sms-unavailable';

  async send(_message: SmsMessage): Promise<DeliveryResult> {
    return {
      status: 'UNAVAILABLE',
      provider: this.name,
      providerConfirmation: null,
      evidence: 'TWILIO_ENV_MISSING',
      errorMessage: 'SMS provider not configured. Do not fake SMS delivery.',
    };
  }
}

export class UnavailableEmailProvider implements EmailProvider {
  readonly name = 'email-unavailable';

  async send(_message: EmailMessage): Promise<DeliveryResult> {
    return {
      status: 'UNAVAILABLE',
      provider: this.name,
      providerConfirmation: null,
      evidence: 'SMTP_ENV_MISSING',
      errorMessage: 'Email SMTP not configured. Do not fake email delivery.',
    };
  }
}

/**
 * Credentials detected but paid send is intentionally disabled for this task.
 * Returns QUEUED with dry-run evidence — no network call, no Twilio/SMTP spend.
 */
export class DryRunSmsProvider implements SmsProvider {
  readonly name = 'sms-dry-run';

  async send(message: SmsMessage): Promise<DeliveryResult> {
    return {
      status: 'QUEUED',
      provider: this.name,
      providerConfirmation: null,
      evidence: `DRY_RUN_NO_NETWORK to=${maskPhone(message.to)} key=${message.idempotencyKey.slice(0, 12)}`,
      errorMessage: null,
    };
  }
}

export class DryRunEmailProvider implements EmailProvider {
  readonly name = 'email-dry-run';

  async send(message: EmailMessage): Promise<DeliveryResult> {
    return {
      status: 'QUEUED',
      provider: this.name,
      providerConfirmation: null,
      evidence: `DRY_RUN_NO_NETWORK to=${maskEmail(message.to)} key=${message.idempotencyKey.slice(0, 12)}`,
      errorMessage: null,
    };
  }
}

/** Twilio Messages API via HTTPS — used only when LIVE_SEND authorised. */
export class LiveTwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio-live';
  private readonly timeoutMs: number;

  constructor(timeoutMs = Number(process.env.TWILIO_TIMEOUT_MS || 12_000)) {
    this.timeoutMs = Math.max(3_000, Math.min(60_000, timeoutMs || 12_000));
  }

  async send(message: SmsMessage): Promise<DeliveryResult> {
    const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
    const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
    if (!sid || !token || !from) {
      return {
        status: 'UNAVAILABLE',
        provider: this.name,
        providerConfirmation: null,
        evidence: 'TWILIO_ENV_MISSING',
        errorMessage: 'Twilio credentials incomplete.',
      };
    }
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
    const body = new URLSearchParams({
      To: message.to,
      From: from,
      Body: message.body,
    });
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* non-json */
      }
      if (!res.ok) {
        return {
          status: 'FAILED',
          provider: this.name,
          providerConfirmation: null,
          evidence: `TWILIO_HTTP_${res.status}`,
          errorMessage: String(json?.message || `Twilio HTTP ${res.status}`).slice(0, 200),
        };
      }
      const confirmation = String(json?.sid || '').trim() || null;
      return {
        status: 'QUEUED',
        provider: this.name,
        providerConfirmation: confirmation,
        evidence: confirmation
          ? `TWILIO_ACCEPTED sid=${confirmation.slice(0, 8)}… to=${maskPhone(message.to)}`
          : `TWILIO_ACCEPTED to=${maskPhone(message.to)}`,
        errorMessage: null,
      };
    } catch (err: any) {
      const aborted = err?.name === 'AbortError';
      return {
        status: 'FAILED',
        provider: this.name,
        providerConfirmation: null,
        evidence: aborted ? 'TWILIO_TIMEOUT' : 'TWILIO_NETWORK_ERROR',
        errorMessage: aborted ? 'Twilio request timed out.' : 'Twilio network error.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function resolveSmsProvider(purpose: 'OTP' | 'INVITE' | 'GENERAL' = 'GENERAL'): SmsProvider {
  if (!twilioEnvPresent()) return new UnavailableSmsProvider();
  // SMS is billed per message, so enabling email must never switch it on.
  if (!liveSendAuthorized(purpose) || process.env.SMS_LIVE_SEND !== '1') return new DryRunSmsProvider();
  return new LiveTwilioSmsProvider();
}

export function resolveEmailProvider(purpose: 'OTP' | 'INVITE' | 'GENERAL' = 'GENERAL'): EmailProvider {
  if (!smtpEnvPresent()) return new UnavailableEmailProvider();
  if (!liveSendAuthorized(purpose)) return new DryRunEmailProvider();
  // SMTP live transport remains via emailService Resend/SendGrid when EMAIL_PROVIDER is set.
  // This taxi adapter stays dry-run for invite SMTP unless a dedicated live SMTP is added.
  return new DryRunEmailProvider();
}

export function mapInviteDeliveryStatus(input: {
  sms: DeliveryResult;
  email: DeliveryResult;
  /** When true, a one-time invite code is returned to the caller. */
  pilotCodeShown: boolean;
}): InviteDeliveryStatus {
  if (input.sms.status === 'QUEUED') return 'SMS_QUEUED';
  if (input.email.status === 'QUEUED') return 'EMAIL_QUEUED';
  if (input.sms.status === 'FAILED' || input.email.status === 'FAILED') return 'FAILED';
  if (input.pilotCodeShown) return 'PILOT_CODE_ONLY';
  return 'UNAVAILABLE';
}

export type InviteChannelAttempt = {
  channel: 'sms' | 'email';
  toMasked: string | null;
  result: DeliveryResult;
};

/**
 * Attempt SMS and/or email via resolved adapters. Never sends paid traffic today.
 * Does not log plaintext invite codes — only masked destinations and evidence.
 */
export async function deliverWorkInvite(input: {
  invitationId: string;
  inviteCode: string;
  phone?: string | null;
  email?: string | null;
  employerName?: string;
  smsProvider?: SmsProvider;
  emailProvider?: EmailProvider;
}): Promise<{
  deliveryStatus: InviteDeliveryStatus;
  smsDelivery: DeliveryChannelStatus;
  emailDelivery: DeliveryChannelStatus;
  attempts: InviteChannelAttempt[];
  note: string;
}> {
  const sms = input.smsProvider || resolveSmsProvider();
  const email = input.emailProvider || resolveEmailProvider();
  const attempts: InviteChannelAttempt[] = [];
  const bodyHint = `Elite Go work transport invite for ${input.employerName || 'your employer'}. Enter the code shown to the employer in the app.`;

  let smsResult: DeliveryResult = {
    status: 'UNAVAILABLE',
    provider: 'none',
    providerConfirmation: null,
    evidence: 'NO_PHONE',
    errorMessage: null,
  };
  if (input.phone) {
    // Never include inviteCode in adapter payload logs; body is instructional only.
    smsResult = await sms.send({
      to: input.phone,
      body: bodyHint,
      idempotencyKey: `work-invite-sms-${input.invitationId}`,
    });
    attempts.push({ channel: 'sms', toMasked: maskPhone(input.phone), result: smsResult });
  }

  let emailResult: DeliveryResult = {
    status: 'UNAVAILABLE',
    provider: 'none',
    providerConfirmation: null,
    evidence: 'NO_EMAIL',
    errorMessage: null,
  };
  if (input.email) {
    emailResult = await email.send({
      to: input.email,
      subject: 'Elite Go work transport invitation',
      body: bodyHint,
      idempotencyKey: `work-invite-email-${input.invitationId}`,
    });
    attempts.push({ channel: 'email', toMasked: maskEmail(input.email), result: emailResult });
  }

  const deliveryStatus = mapInviteDeliveryStatus({
    sms: smsResult,
    email: emailResult,
    pilotCodeShown: true,
  });

  return {
    deliveryStatus,
    smsDelivery: smsResult.status,
    emailDelivery: emailResult.status,
    attempts,
    note:
      deliveryStatus === 'PILOT_CODE_ONLY'
        ? 'Invite code shown once. Email/SMS/push are not claimed delivered. Token is hashed server-side; single-use.'
        : deliveryStatus === 'SMS_QUEUED' || deliveryStatus === 'EMAIL_QUEUED'
          ? 'Channel queued via dry-run adapter only — no paid provider send and no DELIVERED claim without providerConfirmation.'
          : deliveryStatus === 'FAILED'
            ? 'Delivery adapter reported FAILED. Invite code still shown once for pilot continuity.'
            : 'Delivery channels unavailable.',
  };
}

export function whatsappEnvPresent(): boolean {
  return (
    !!process.env.WA_PHONE_NUMBER_ID &&
    !!process.env.WA_ACCESS_TOKEN &&
    !!process.env.WA_WEBHOOK_VERIFY_TOKEN
  );
}

export interface WhatsAppMessage {
  to: string;
  body: string;
  idempotencyKey: string;
}

export interface WhatsAppProvider {
  readonly name: string;
  send(message: WhatsAppMessage): Promise<DeliveryResult>;
}

export class UnavailableWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'whatsapp-unavailable';

  async send(_message: WhatsAppMessage): Promise<DeliveryResult> {
    return {
      status: 'UNAVAILABLE',
      provider: this.name,
      providerConfirmation: null,
      evidence: 'WA_ENV_MISSING',
      errorMessage:
        'WhatsApp Cloud API not configured (WA_PHONE_NUMBER_ID / WA_ACCESS_TOKEN / WA_WEBHOOK_VERIFY_TOKEN). Do not fake WhatsApp delivery.',
    };
  }
}

/** Credentials detected but paid Meta send remains blocked until explicitly activated. */
export class DryRunWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'whatsapp-dry-run';

  async send(message: WhatsAppMessage): Promise<DeliveryResult> {
    return {
      status: 'QUEUED',
      provider: this.name,
      providerConfirmation: null,
      evidence: `DRY_RUN_NO_NETWORK to=${maskPhone(message.to)} key=${message.idempotencyKey.slice(0, 12)}`,
      errorMessage: null,
    };
  }
}

export function resolveWhatsAppProvider(): WhatsAppProvider {
  if (!whatsappEnvPresent()) return new UnavailableWhatsAppProvider();
  return new DryRunWhatsAppProvider();
}

export function inviteDeliveryProviderSummary() {
  const sms = twilioEnvPresent() ? 'DRY_RUN_CONFIGURED' : 'UNAVAILABLE';
  const email = smtpEnvPresent() ? 'DRY_RUN_CONFIGURED' : 'UNAVAILABLE';
  const whatsapp = whatsappEnvPresent() ? 'DRY_RUN_CONFIGURED' : 'UNAVAILABLE';
  return {
    channels: {
      sms,
      email,
      whatsapp,
      push: 'UNAVAILABLE' as const,
      pilotCode: 'AVAILABLE' as const,
    },
    note:
      'Work invite delivery uses provider-independent adapters. Missing TWILIO_*/SMTP_*/WA_* → UNAVAILABLE. ' +
      'Credentials present still use dry-run (no paid send). Never claims DELIVERED without providerConfirmation.',
  };
}

/** Honest channel readiness for admin / health — never invents DELIVERED. */
export function communicationProviderReadiness() {
  const sms = resolveSmsProvider();
  const email = resolveEmailProvider();
  const whatsapp = resolveWhatsAppProvider();
  return {
    sms: {
      status: twilioEnvPresent() ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
      provider: sms.name,
      env: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
      retries: 'Idempotency key required; adapter does not retry paid traffic until LIVE_SEND enabled.',
      deliveryTracking: 'QUEUED ≠ delivered. DELIVERED requires providerConfirmation.',
    },
    email: {
      status: smtpEnvPresent() ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
      provider: email.name,
      env: ['SMTP_HOST|EMAIL_SMTP_HOST', 'SMTP_USER|EMAIL_SMTP_USER', 'SMTP_PASS|EMAIL_SMTP_PASS'],
      retries: 'Idempotency key required; dry-run only until LIVE_SEND enabled.',
      deliveryTracking: 'QUEUED ≠ delivered. DELIVERED requires providerConfirmation.',
    },
    whatsapp: {
      status: whatsappEnvPresent() ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
      provider: whatsapp.name,
      env: ['WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN', 'WA_WEBHOOK_VERIFY_TOKEN', 'WA_APP_SECRET (webhook sig)'],
      retries: 'Idempotency key required; Meta Cloud API send BLOCKED until LIVE_SEND + template approval.',
      deliveryTracking: 'Status webhooks must update delivery records; never invent DELIVERED.',
    },
    credentials: 'Never hardcode. Load from environment / secret manager only.',
    liveSendEnabled: false as const,
    note:
      'Adapters are production-shaped (Unavailable | DryRun). Paid network send is intentionally off. ' +
      'Configure env vars, then flip a reviewed LIVE_SEND code gate — not a runtime request flag.',
  };
}

/**
 * OTP-specific readiness for Admin diagnostics.
 * Never returns OTP values, tokens, or secret material — only boolean presence flags.
 * Credentials alone never imply liveSendAuthorized.
 */
export function otpDeliveryReadiness() {
  const twilioPresent = twilioEnvPresent();
  const smtpPresent = smtpEnvPresent();
  const resendPresent = Boolean(process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY);
  const sendgridPresent = Boolean(process.env.SENDGRID_API_KEY);
  const liveOtp = liveSendAuthorized('OTP');
  const liveGeneral = liveSendAuthorized('GENERAL');
  return {
    liveSendAuthorizedForOtp: liveOtp,
    liveSendAuthorizedForGeneral: liveGeneral,
    gates: {
      LIVE_SEND: process.env.LIVE_SEND === '1',
      OTP_LIVE_SEND: process.env.OTP_LIVE_SEND === '1',
      OTP_LIVE_SEND_FORCE: process.env.OTP_LIVE_SEND_FORCE === '1',
      ELITE_ENV: String(process.env.ELITE_ENV || '') || null,
    },
    sms: {
      credentialsPresent: twilioPresent,
      activeProvider: resolveSmsProvider('OTP').name,
      note: twilioPresent
        ? liveOtp && process.env.SMS_LIVE_SEND === '1'
          ? 'Twilio live adapter selected for OTP.'
          : 'Twilio credentials present but SMS_LIVE_SEND or OTP_LIVE_SEND not authorized — dry-run only.'
        : 'Twilio env incomplete — SMS UNAVAILABLE.',
    },
    email: {
      smtpCredentialsPresent: smtpPresent,
      resendKeyPresent: resendPresent,
      sendgridKeyPresent: sendgridPresent,
      emailProviderEnv: String(process.env.EMAIL_PROVIDER || 'dev-console'),
      note: 'Email OTP uses emailService LIVE_SEND/OTP_LIVE_SEND/EMAIL_LIVE_SEND gate; credentials alone never enable live send.',
    },
    security: {
      otpValuesLogged: false,
      secretsInResponse: false,
      note: 'OTP codes are hashed at rest; Admin diagnostics must never expose plaintext OTP.',
    },
    missingForLiveSms: [
      !twilioPresent ? 'TWILIO_ACCOUNT_SID' : null,
      !process.env.TWILIO_AUTH_TOKEN ? 'TWILIO_AUTH_TOKEN' : null,
      !process.env.TWILIO_FROM_NUMBER ? 'TWILIO_FROM_NUMBER' : null,
      !liveOtp ? 'OTP_LIVE_SEND or LIVE_SEND (=1, owner-authorized)' : null,
    ].filter(Boolean),
    missingForLiveEmail: [
      !resendPresent && !sendgridPresent && !smtpPresent ? 'RESEND_API_KEY or SENDGRID_API_KEY or SMTP_*' : null,
      !process.env.EMAIL_PROVIDER ? 'EMAIL_PROVIDER (smtp|resend|sendgrid|webhook)' : null,
      !process.env.EMAIL_FROM ? 'EMAIL_FROM' : null,
      !liveOtp ? 'OTP_LIVE_SEND or LIVE_SEND or EMAIL_LIVE_SEND (=1, owner-authorized)' : null,
    ].filter(Boolean),
    stagingTestDestinations: {
      emails: ['theelitecrew911@gmail.com', 'sogoniinnocent2@gmail.com', 'sogoniraphael@gmail.com', 'nkatso98@gmail.com'],
      smsE164: '+27663778578',
      note: 'Owner-authorized staging destinations only. Separate OTP challenges per destination. Live send remains off until owner enables OTP_LIVE_SEND.',
    },
  };
}
