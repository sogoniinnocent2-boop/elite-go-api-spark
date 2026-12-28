/**
 * Shared Elite Taxi notify helper.
 * Always writes an in-app taxi_notifications row, then attempts FCM via
 * notificationService. pushDelivery is honest: never claim SENT without provider success.
 * On emulator / Jest expect EMULATOR_SKIP.
 */
import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import {
  communicationProviderReadiness,
  inviteDeliveryProviderSummary,
  smtpEnvPresent,
  twilioEnvPresent,
  whatsappEnvPresent,
} from './deliveryProviders';
import { smtpTransportKnownUnreachable } from '../services/smtpReachability';

export type TaxiPushDelivery = 'SENT' | 'PARTIAL' | 'EMULATOR_SKIP' | 'UNAVAILABLE' | 'FAILED';

const NOTIFICATIONS = 'taxi_notifications';

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function now(): number {
  return Date.now();
}

function isEmulatorNotifyRuntime(): boolean {
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    !!process.env.JEST_WORKER_ID
  );
}

function mapProviderStatus(status: string | undefined): TaxiPushDelivery {
  switch (status) {
    case 'SENT':
      return 'SENT';
    case 'PARTIAL':
      return 'PARTIAL';
    case 'EMULATOR_SKIP':
      return 'EMULATOR_SKIP';
    case 'NO_TOKENS':
      return 'UNAVAILABLE';
    case 'FAILED':
      return 'FAILED';
    default:
      return 'UNAVAILABLE';
  }
}

function mapTaxiEventType(type: string):
  | 'TAXI_BOOKING'
  | 'TAXI_CANCEL'
  | 'TAXI_BOARDING'
  | 'TAXI_DEPARTURE'
  | 'FLEET_INVITE'
  | 'FLEET_ACTIVATION'
  | 'SAFETY_UPDATE'
  | 'ACCOUNT_VERIFICATION'
  | 'BROADCAST_ANNOUNCEMENT' {
  const t = String(type || '').toUpperCase();
  if (t.includes('CANCEL') || t.includes('DECLINE')) return 'TAXI_CANCEL';
  if (t.includes('BOARD') || t.includes('PAYMENT') || t.includes('CONFIRM')) return 'TAXI_BOARDING';
  if (t.includes('DEPART') || t.includes('REMIND')) return 'TAXI_DEPARTURE';
  if (t.includes('FLEET') && t.includes('INVITE')) return 'FLEET_INVITE';
  if (t.includes('FLEET') || t.includes('ACTIV')) return 'FLEET_ACTIVATION';
  if (t.includes('INCIDENT') || t.includes('SOS') || t.includes('SAFETY')) return 'SAFETY_UPDATE';
  if (t.includes('APPLICATION') || t.includes('VERIFY') || t.includes('CERT') || t.includes('INSPECT')) {
    return 'ACCOUNT_VERIFICATION';
  }
  if (t.includes('BOOK') || t.includes('SEAT') || t.includes('REQUEST') || t.includes('ACCEPT')) {
    return 'TAXI_BOOKING';
  }
  return 'BROADCAST_ANNOUNCEMENT';
}

async function attemptPush(
  uid: string,
  type: string,
  title: string,
  body: string
): Promise<TaxiPushDelivery> {
  // Always go through notificationService so inbox is written even under emulator (EMULATOR_SKIP).
  try {
    const mod = await import('../services/notificationService');
    const eventType = mapTaxiEventType(type);
    const stable = createHash('sha256').update(`${type}|${uid}|${title}|${body}`).digest('hex').slice(0, 20);
    const status = await mod.sendNotificationToUser(
      uid,
      'TAXI_USER',
      { title, body, data: { taxiType: type, screen: 'TaxiHome' } },
      {
        eventType,
        subjectId: type,
        idempotencyKey: `taxi-${eventType}-${uid}-${stable}`,
      }
    );
    return mapProviderStatus(status);
  } catch {
    return 'FAILED';
  }
}

export async function taxiNotify(
  db: TaxiDb,
  uid: string,
  type: string,
  title: string,
  body: string
): Promise<{ notificationId: string; pushDelivery: TaxiPushDelivery }> {
  const pushDelivery = await attemptPush(uid, type, title, body);
  const notificationId = id('ntf');
  await db.set(NOTIFICATIONS, notificationId, {
    notificationId,
    uid,
    type,
    title,
    body,
    status: 'IN_APP_RECORDED',
    channel: 'IN_APP',
    pushDelivery,
    attempts: 1,
    lastError:
      pushDelivery === 'FAILED'
        ? 'Push provider failed or unavailable'
        : pushDelivery === 'PARTIAL'
          ? 'FCM accepted at least one token and rejected at least one. Not a full delivery.'
          : null,
    createdAt: now(),
    read: false,
    readAt: null,
  });
  return { notificationId, pushDelivery };
}

export function taxiNotificationProviders() {
  const twilio = twilioEnvPresent();
  const smtp = smtpEnvPresent();
  const wa = whatsappEnvPresent();
  const postgres = String(process.env.ELITE_DATA_BACKEND || '').trim().toLowerCase() === 'postgres';
  const pushConfigured = !postgres && (!!process.env.FIREBASE_PROJECT_ID || !!process.env.GOOGLE_APPLICATION_CREDENTIALS);
  const onEmulator = isEmulatorNotifyRuntime();
  const smsNote = twilio
    ? 'SMS provider env present — dry-run adapter only; paid Twilio send BLOCKED. OTP still requires an explicit taxi OTP sender path.'
    : 'SMS OTP BLOCKED: TWILIO env not configured. Do not fake SMS delivery.';
  const emailProvider = String(process.env.EMAIL_PROVIDER || '').toLowerCase();
  const liveGate = process.env.EMAIL_LIVE_SEND === '1' || process.env.OTP_LIVE_SEND === '1' || process.env.LIVE_SEND === '1';
  const bridge = emailProvider === 'webhook' && /^https?:\/\//i.test(String(process.env.EMAIL_WEBHOOK_URL || '')) && liveGate;
  const emailLive = smtp && emailProvider === 'smtp' && liveGate;
  const emailUnreachable = smtpTransportKnownUnreachable();
  const emailNote = bridge
    ? emailUnreachable
      ? 'The HTTPS mail bridge is not reachable. No email is being sent.'
      : 'Email goes through the HTTPS mail bridge to the Elite Go mail server. Acceptance is not inbox delivery.'
    : smtp
    ? emailUnreachable
      ? 'SMTP mailboxes are configured, but this host cannot reach the mail server. No inbox delivery is claimed.'
      : emailLive
        ? 'SMTP mailboxes are configured and live send is authorised. SMTP acceptance is not inbox delivery.'
        : 'SMTP mailbox credentials present. Live send still requires EMAIL_PROVIDER=smtp and EMAIL_LIVE_SEND/OTP_LIVE_SEND. SMTP acceptance is not inbox delivery.'
    : 'Email UNAVAILABLE: SMTP mailbox passwords are not configured.';
  const waNote = wa
    ? 'WhatsApp Cloud API env present — dry-run adapter only; paid Meta send BLOCKED until LIVE_SEND + template approval.'
    : 'WhatsApp UNAVAILABLE: WA_PHONE_NUMBER_ID / WA_ACCESS_TOKEN / WA_WEBHOOK_VERIFY_TOKEN not configured.';
  const pushNote = onEmulator
    ? 'Real device push requires a non-emulator API (no FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST / USE_EMULATOR). Emulator path records EMULATOR_SKIP only. EMULATOR_SKIP is not delivery.'
    : pushConfigured
      ? 'Firebase project id or credentials are present. Delivery is not claimed until FCM returns a message id.'
      : postgres
        ? 'Background push UNAVAILABLE. In-app inbox and live updates are active.'
        : 'Push UNAVAILABLE: Firebase project credentials not configured.';
  const inviteDelivery = inviteDeliveryProviderSummary();
  return {
    sms: twilio ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
    push: onEmulator ? ('EMULATOR_SKIP' as const) : pushConfigured ? ('CREDENTIALS_PRESENT' as const) : ('UNAVAILABLE' as const),
    email: bridge
      ? emailUnreachable
        ? ('MAIL_BRIDGE_UNREACHABLE' as const)
        : ('MAIL_BRIDGE_CONFIGURED' as const)
      : !smtp
      ? ('UNAVAILABLE' as const)
      : emailUnreachable
        ? ('SMTP_UNREACHABLE' as const)
        : emailLive
          ? ('SMTP_CONFIGURED' as const)
          : ('DRY_RUN_CONFIGURED' as const),
    whatsapp: wa ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
    /** Never true from this summary. SENT requires an FCM message id on a send attempt. */
    deliveryClaimed: false as const,
    inviteDelivery,
    communication: communicationProviderReadiness(),
    note: `${smsNote} ${emailNote} ${waNote} ${pushNote}`,
    pushHonesty: pushNote,
  };
}
