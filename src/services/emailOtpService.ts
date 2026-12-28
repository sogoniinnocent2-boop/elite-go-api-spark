/**
 * Backend email OTP for account verification.
 * Codes are hashed at rest. SMTP acceptance is not inbox delivery.
 */
import crypto from 'crypto';
import { admin, db } from '../config/firebase';
import { AuthenticatedRequest } from '../middleware/auth';
import { enqueueEmailEvent } from './emailEventService';
import { emailDeliveryAvailableNow, loadTrustedEmailState } from './emailVerificationService';
import { emailVerificationRequired, stagingVerificationBypassMessage } from './emailVerificationPolicy';

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_STARTS = 3;
const OTP_WINDOW_MS = 15 * 60 * 1000;

function hashCode(uid: string, code: string): string {
  return crypto.createHash('sha256').update(`${uid}:${code}`).digest('hex');
}

function sixDigitCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export async function startEmailVerificationOtp(uid: string, req?: AuthenticatedRequest) {
  const state = await loadTrustedEmailState(uid, req);
  if (state.emailVerified) {
    return { sent: false, emailVerified: true, message: 'Email address is already verified.' };
  }
  if (!emailVerificationRequired()) {
    return {
      sent: false,
      deliveryStatus: 'SKIPPED',
      emailVerified: false,
      verificationRequired: false,
      message: stagingVerificationBypassMessage(),
    };
  }
  if (!state.email) {
    const err: any = new Error('This account has no email address to verify.');
    err.status = 400;
    err.code = 'EMAIL_MISSING';
    throw err;
  }
  if (process.env.NODE_ENV === 'test' || !emailDeliveryAvailableNow()) {
    return {
      sent: false,
      deliveryStatus: 'UNAVAILABLE',
      emailVerified: false,
      message: 'Email verification is unavailable until SMTP is configured and live send is authorised.',
    };
  }

  const ref = db.collection('email_verification_otp').doc(uid);
  const now = Date.now();
  const code = sixDigitCode();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    if (data.lastSentAt && now - Number(data.lastSentAt) < OTP_COOLDOWN_MS) {
      const err: any = new Error('Please wait before requesting another verification code.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    const windowStart = Number(data.windowStart || 0);
    const starts = Number(data.startCount || 0);
    const inWindow = windowStart && now - windowStart < OTP_WINDOW_MS;
    if (inWindow && starts >= OTP_MAX_STARTS) {
      const err: any = new Error('Too many verification codes requested. Try again later.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    tx.set(ref, {
      uid,
      codeHash: hashCode(uid, code),
      expiresAt: now + OTP_TTL_MS,
      attempts: 0,
      used: false,
      lastSentAt: now,
      windowStart: inWindow ? windowStart : now,
      startCount: inWindow ? starts + 1 : 1,
      updatedAt: now,
    });
  });

  const challengeId = `${uid}:${now}`;
  const log = await enqueueEmailEvent({
    type: 'EMAIL_OTP',
    to: state.email,
    uid,
    relatedId: challengeId,
    idempotencyKey: `email-otp:${challengeId}`,
    intro: 'Use this one-time code to verify your Elite Go email address.',
    bodyText: `Your verification code is ${code}. It expires in 10 minutes. Do not share this code.`,
    bodyHtml: `<p style="font-size:28px;letter-spacing:6px;font-weight:700;">${code}</p><p>This code expires in 10 minutes. Do not share it.</p>`,
    sensitive: true,
    skipPrefs: true,
  });
  const accepted = log?.status === 'SMTP_ACCEPTED' || log?.status === 'ACCEPTED' || log?.status === 'SENT';
  return {
    sent: accepted,
    deliveryStatus: log?.status || 'QUEUED',
    emailVerified: false,
    message: accepted
      ? 'A verification code was accepted by the mail server. SMTP acceptance is not proof of inbox delivery.'
      : 'A verification code was not confirmed as accepted by the mail server. Do not assume it arrived.',
  };
}

export async function verifyEmailVerificationOtp(uid: string, codeRaw: unknown) {
  const code = String(codeRaw || '').trim();
  if (!/^\d{6}$/.test(code)) {
    const err: any = new Error('Enter the 6-digit verification code.');
    err.status = 400;
    err.code = 'OTP_INVALID';
    throw err;
  }
  const ref = db.collection('email_verification_otp').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    const err: any = new Error('No verification code is active. Request a new code.');
    err.status = 400;
    err.code = 'OTP_MISSING';
    throw err;
  }
  const data = snap.data() || {};
  if (data.used === true) {
    const err: any = new Error('This verification code has already been used.');
    err.status = 409;
    err.code = 'OTP_USED';
    throw err;
  }
  if (Date.now() > Number(data.expiresAt || 0)) {
    const err: any = new Error('This verification code has expired. Request a new code.');
    err.status = 400;
    err.code = 'OTP_EXPIRED';
    throw err;
  }
  const attempts = Number(data.attempts || 0) + 1;
  if (attempts > OTP_MAX_ATTEMPTS) {
    const err: any = new Error('Too many incorrect attempts. Request a new code.');
    err.status = 429;
    err.code = 'OTP_LOCKED';
    throw err;
  }
  const match = String(data.codeHash || '') === hashCode(uid, code);
  await ref.set({ attempts, updatedAt: Date.now(), used: match }, { merge: true });
  if (!match) {
    const err: any = new Error('That verification code is incorrect.');
    err.status = 400;
    err.code = 'OTP_MISMATCH';
    throw err;
  }
  await admin.auth().updateUser(uid, { emailVerified: true });
  await db.collection('users').doc(uid).set({ emailVerificationStatus: 'VERIFIED', updatedAt: Date.now() }, { merge: true });
  return { emailVerified: true, emailVerificationStatus: 'VERIFIED', message: 'Email address verified.' };
}
