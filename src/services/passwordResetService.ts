/**
 * Password reset via Elite Go SMTP from noreply@.
 * The API never reveals whether the email exists.
 */
import { admin, db } from '../config/firebase';
import { enqueueEmailEvent } from './emailEventService';
import { emailDeliveryAvailableNow } from './emailVerificationService';
import { describeEmailProviderStatus, isValidEmailAddress } from './emailService';

const WINDOW_MS = 15 * 60 * 1000;
const MAX = 3;
const COOLDOWN_MS = 60 * 1000;

const GENERIC = {
  accepted: true,
  message:
    'If that email is registered, a password reset message was requested from Elite Go. SMTP acceptance is not proof of inbox delivery.',
};

async function rateLimit(email: string): Promise<void> {
  const id = email.trim().toLowerCase();
  const ref = db.collection('password_reset_rate').doc(id);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    if (data.lastSentAt && now - Number(data.lastSentAt) < COOLDOWN_MS) {
      const err: any = new Error('Please wait before requesting another password reset.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    const windowStart = Number(data.windowStart || 0);
    const count = Number(data.count || 0);
    const inWindow = windowStart && now - windowStart < WINDOW_MS;
    if (inWindow && count >= MAX) {
      const err: any = new Error('Too many password reset requests. Try again later.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    tx.set(ref, {
      windowStart: inWindow ? windowStart : now,
      count: inWindow ? count + 1 : 1,
      lastSentAt: now,
      updatedAt: now,
    });
  });
}

export async function requestPasswordReset(emailRaw: unknown) {
  const email = String(emailRaw || '').trim().toLowerCase();
  if (!isValidEmailAddress(email)) {
    const err: any = new Error('Enter a valid email address.');
    err.status = 400;
    err.code = 'EMAIL_INVALID';
    throw err;
  }
  await rateLimit(email);

  if (describeEmailProviderStatus().liveConfigured) {
    const { refreshSmtpReachability } = await import('./smtpReachability');
    await refreshSmtpReachability().catch(() => null);
  }
  if (!emailDeliveryAvailableNow()) {
    return {
      accepted: false,
      deliveryStatus: 'UNAVAILABLE',
      message:
        'Password reset email is unavailable until SMTP is configured and live send is authorised. Do not wait for a message.',
    };
  }

  let uid: string | null = null;
  try {
    const user = await admin.auth().getUserByEmail(email);
    uid = user.uid;
  } catch {
    return GENERIC;
  }

  let link = '';
  try {
    link = await admin.auth().generatePasswordResetLink(email);
  } catch {
    return {
      accepted: false,
      deliveryStatus: 'FAILED',
      message: 'A password reset message was not sent. The authentication provider could not create a reset link.',
    };
  }

  await enqueueEmailEvent({
    type: 'PASSWORD_RESET',
    to: email,
    uid,
    relatedId: uid,
    idempotencyKey: `password-reset:${uid}:${Math.floor(Date.now() / COOLDOWN_MS)}`,
    intro: 'A password reset was requested for your Elite Go account.',
    bodyText: `Open this link to choose a new password:\n${link}\nIf you did not request this, ignore this message.`,
    bodyHtml: `<p>Open this link to choose a new password:</p><p><a href="${link}">Reset password</a></p><p>If you did not request this, ignore this message.</p>`,
    ctaLabel: 'Reset password',
    ctaUrl: link,
    sensitive: true,
    skipPrefs: true,
  });

  return GENERIC;
}
