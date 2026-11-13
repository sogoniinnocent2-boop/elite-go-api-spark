/**
 * Shared Elite Taxi notify helper.
 * Always writes an in-app taxi_notifications row, then attempts FCM via
 * notificationService. pushDelivery is honest: never claim SENT without provider success.
 * On emulator / Jest expect EMULATOR_SKIP.
 */
import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { inviteDeliveryProviderSummary, smtpEnvPresent, twilioEnvPresent } from './deliveryProviders';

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

async function attemptPush(
  uid: string,
  type: string,
  title: string,
  body: string
): Promise<TaxiPushDelivery> {
  if (isEmulatorNotifyRuntime()) {
    return 'EMULATOR_SKIP';
  }
  try {
    const mod = await import('../services/notificationService');
    const status = await mod.sendNotificationToUser(
      uid,
      'TAXI_USER',
      { title, body, data: { taxiType: type } },
      {
        eventType: 'BROADCAST_ANNOUNCEMENT',
        idempotencyKey: `taxi-${type}-${uid}-${createHash('sha256').update(`${title}|${body}|${now()}`).digest('hex').slice(0, 16)}`,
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
  const pushConfigured = !!process.env.FIREBASE_PROJECT_ID || !!process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const onEmulator = isEmulatorNotifyRuntime();
  const smsNote = twilio
    ? 'SMS provider env present — dry-run adapter only; paid Twilio send BLOCKED. OTP still requires an explicit taxi OTP sender path.'
    : 'SMS OTP BLOCKED: TWILIO env not configured. Do not fake SMS delivery.';
  const emailNote = smtp
    ? 'SMTP env present — dry-run adapter only; paid email send BLOCKED.'
    : 'Email UNAVAILABLE: SMTP env not configured.';
  const pushNote = onEmulator
    ? 'Real device push requires a non-emulator API (no FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST / USE_EMULATOR). Emulator path records EMULATOR_SKIP only. EMULATOR_SKIP is not delivery.'
    : pushConfigured
      ? 'Firebase project id or credentials are present. Delivery is not claimed until FCM returns a message id.'
      : 'Push UNAVAILABLE: Firebase project credentials not configured.';
  const inviteDelivery = inviteDeliveryProviderSummary();
  return {
    sms: twilio ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
    push: onEmulator ? ('EMULATOR_SKIP' as const) : pushConfigured ? ('CREDENTIALS_PRESENT' as const) : ('UNAVAILABLE' as const),
    email: smtp ? ('DRY_RUN_CONFIGURED' as const) : ('UNAVAILABLE' as const),
    /** Never true from this summary. SENT requires an FCM message id on a send attempt. */
    deliveryClaimed: false as const,
    inviteDelivery,
    note: `${smsNote} ${emailNote} ${pushNote}`,
    pushHonesty: pushNote,
  };
}
