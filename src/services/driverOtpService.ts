import { isStagingTestFixture } from './stagingTestFixture';
/**
 * M26 — Driver OTP Authentication (server-authoritative).
 *
 * Applies to DRIVER, TAXI_DRIVER, FLEET_DRIVER (and FLEET_OWNER when signing into taxi ops).
 * Passengers are not gated by this flow.
 *
 * Security:
 * - Cryptographically secure 6-digit OTP (crypto.randomInt)
 * - Only SHA-256 hashes stored (never plaintext)
 * - Expiry, max attempts, resend cooldown, rate limits
 * - One-time consumption + replay protection
 * - Account-enumeration-safe responses on public pre-check
 * - Device/session tracking + suspicious login alerts (email when available)
 * - Never logs OTP values
 */

import crypto from 'crypto';
import { FieldValue } from '../db/firestoreCompat';
import { db } from '../config/firebase';
import { sendEmailWithRetry, maskEmail, isValidEmailAddress } from './emailService';
import { liveSendAuthorized, resolveSmsProvider } from '../taxi/deliveryProviders';
import { logAdminAction } from '../audit/auditLogger';
import { assertStagingOtpDestinationAllowed } from './otpStagingDestinations';

export const OTP_CHALLENGES = 'auth_otp_challenges';
export const OTP_SESSIONS = 'auth_otp_sessions';
export const OTP_EVENTS = 'auth_otp_events';
export const OTP_RATE = 'auth_otp_rate';

export const DRIVER_OTP_ROLES = new Set([
  'DRIVER',
  'TAXI_DRIVER',
  'FLEET_DRIVER',
  'FLEET_OWNER',
]);

const OTP_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h sliding sign-in session
const MAX_VERIFY_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 45 * 1000;
const MAX_STARTS_PER_HOUR = 8;

export type OtpChannel = 'EMAIL' | 'SMS';

export interface OtpStartResult {
  challengeId: string;
  channel: OtpChannel;
  maskedDestination: string;
  expiresAt: number;
  resendAvailableAt: number;
  deliveryStatus: string;
  deliveryProvider: string;
  alternateChannels: OtpChannel[];
  /** Present only when ELITE_ENV is EMULATOR_PILOT and OTP_DEV_EXPOSE=1 — never in staging/prod. */
  devCode?: string;
}

function hashOtp(code: string, salt: string): string {
  return crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

function generateOtpCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function maskPhone(value: string): string {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 4) return '***';
  return `***${digits.slice(-4)}`;
}

function httpError(status: number, message: string, code: string) {
  return Object.assign(new Error(message), { status, code });
}


/**
 * OTP must not pretend a code was delivered when the provider only dry-ran or queued to console.
 * Live Twilio returns QUEUED with providerConfirmation (SID). Dev-console/dry-run QUEUED is not delivery.
 */
function assertOtpDeliveryUsable(params: {
  channel: OtpChannel;
  deliveryStatus: string;
  deliveryProvider: string;
  providerConfirmation?: string | null;
  deliveryEvidence?: string | null;
}): void {
  const status = String(params.deliveryStatus || '').toUpperCase();
  const provider = String(params.deliveryProvider || '').toLowerCase();
  const evidence = String(params.deliveryEvidence || '').toUpperCase();
  const confirmation = String(params.providerConfirmation || '').trim();
  const live =
    params.channel === 'EMAIL'
      ? liveSendAuthorized('OTP') || process.env.EMAIL_LIVE_SEND === '1'
      : liveSendAuthorized('OTP');

  if (status === 'ACCEPTED' || status === 'SMTP_ACCEPTED' || status === 'SENT' || status === 'DELIVERED' || status === 'DELIVERY_CONFIRMED') {
    return;
  }

  if (status === 'UNAVAILABLE' || status === 'FAILED' || status === 'BOUNCED') {
    throw httpError(
      503,
      params.channel === 'EMAIL'
        ? 'Email OTP cannot be delivered on this environment. Configure a live email provider and authorize OTP_LIVE_SEND.'
        : 'SMS OTP cannot be delivered on this environment. Configure Twilio and authorize OTP_LIVE_SEND.',
      'OTP_DELIVERY_UNAVAILABLE'
    );
  }

  const nonLiveProvider =
    provider.includes('dry-run') ||
    provider.includes('dev-console') ||
    provider.includes('unavailable') ||
    provider.includes('unconfigured') ||
    evidence.includes('DEV_CONSOLE_QUEUE_ONLY') ||
    evidence.includes('DRY_RUN_NO_NETWORK') ||
    evidence.includes('SMTP_ENV_MISSING') ||
    evidence.includes('TWILIO_ENV_MISSING') ||
    evidence.includes('EMAIL_PROVIDER_UNCONFIGURED');

  // Live Twilio uses QUEUED + SID confirmation. Anything else QUEUED without live auth is not delivery.
  if (status === 'QUEUED' && confirmation && live && !nonLiveProvider) {
    return;
  }

  if (!live || nonLiveProvider || status === 'QUEUED' || status === 'RETRY_PENDING') {
    throw httpError(
      503,
      params.channel === 'EMAIL'
        ? 'Email OTP was not delivered (provider not live). Do not wait for a mailbox code until EMAIL_PROVIDER + OTP_LIVE_SEND are configured.'
        : 'SMS OTP was not delivered (provider not live). Do not wait for an SMS until Twilio + OTP_LIVE_SEND are configured.',
      'OTP_DELIVERY_UNAVAILABLE'
    );
  }
}
async function writeOtpEvent(event: Record<string, unknown>): Promise<void> {
  const id = crypto.randomBytes(12).toString('hex');
  await db.collection(OTP_EVENTS).doc(id).set({
    ...event,
    eventId: id,
    createdAt: Date.now(),
  });
}

async function assertStartRate(uid: string): Promise<void> {
  const hourKey = `${uid}:${Math.floor(Date.now() / (60 * 60 * 1000))}`;
  const ref = db.collection(OTP_RATE).doc(hourKey);
  const snap = await ref.get();
  const count = snap.exists ? Number(snap.data()?.count || 0) : 0;
  if (count >= MAX_STARTS_PER_HOUR) {
    throw httpError(429, 'Too many verification requests. Please wait before trying again.', 'OTP_RATE_LIMITED');
  }
  await ref.set(
    {
      uid,
      count: count + 1,
      updatedAt: Date.now(),
      expiresAt: Date.now() + 2 * 60 * 60 * 1000,
    },
    { merge: true }
  );
}

function resolveChannels(user: FirebaseFirestore.DocumentData): {
  email?: string;
  phone?: string;
  available: OtpChannel[];
} {
  const email = typeof user.email === 'string' ? user.email.trim() : '';
  const phone = typeof user.phone === 'string'
    ? user.phone.trim()
    : typeof user.phoneNumber === 'string'
      ? user.phoneNumber.trim()
      : '';
  const available: OtpChannel[] = [];
  if (email && isValidEmailAddress(email)) available.push('EMAIL');
  if (phone.replace(/\D/g, '').length >= 9) available.push('SMS');
  return {
    email: email || undefined,
    phone: phone || undefined,
    available,
  };
}

/** Build email with real code (called once per challenge). */
async function deliverEmailOtp(email: string, code: string, uid: string, challengeId: string) {
  const log = await sendEmailWithRetry({
    to: email,
    subject: 'Elite Go sign-in verification code',
    textBody:
      `Your Elite Go verification code is ${code}.\n\n` +
      `It expires in 10 minutes. Do not share this code.\n\n` +
      `If you did not request this, secure your account immediately.\n\n` +
      `Kind regards,\nElite Go\nThe Elite Crew (Pty) Ltd\nThe Elite Crew\n\nOfficial Elite Go communication.`,
    htmlBody:
      `<p>Your <strong>Elite Go</strong> verification code:</p>` +
      `<p style="font-size:28px;letter-spacing:6px;font-weight:700;">${code}</p>` +
      `<p>Valid for 10 minutes. Do not share this code.</p>` +
      `<p>If you did not request this, secure your account immediately.</p>` +
      `<p>Kind regards,<br/><strong>Elite Go</strong><br/>The Elite Crew (Pty) Ltd<br/>The Elite Crew<br/>Official Elite Go communication.</p>`,
    idempotencyKey: `driver-otp:${challengeId}`,
    metadata: {
      purpose: 'DRIVER_OTP',
      eventType: 'EMAIL_OTP',
      mailbox: 'noreply',
      audience: 'OTP',
      sensitive: '1',
      uidHash: crypto.createHash('sha256').update(uid).digest('hex').slice(0, 16),
    },
  });
  return { deliveryStatus: log.status, deliveryProvider: log.provider, providerConfirmation: log.providerMessageId || null, deliveryEvidence: log.evidence || null };
}

export async function getDriverOtpStatus(uid: string): Promise<{
  required: boolean;
  role: string | null;
  verified: boolean;
  sessionExpiresAt: number | null;
  availableChannels: OtpChannel[];
}> {
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) {
    throw httpError(404, 'Account not found.', 'USER_NOT_FOUND');
  }
  const user = userSnap.data()!;
  const role = String(user.role || '');
  const required = DRIVER_OTP_ROLES.has(role) && !isStagingTestFixture(user);
  if (!required) {
    return { required: false, role, verified: true, sessionExpiresAt: null, availableChannels: [] };
  }
  const sessionSnap = await db.collection(OTP_SESSIONS).doc(uid).get();
  const session = sessionSnap.exists ? sessionSnap.data()! : null;
  const expiresAt = session ? Number(session.expiresAt || 0) : 0;
  const verified = !!session && session.verified === true && expiresAt > Date.now();
  const channels = resolveChannels(user);
  return {
    required: true,
    role,
    verified,
    sessionExpiresAt: verified ? expiresAt : null,
    availableChannels: channels.available,
  };
}

export async function assertDriverOtpSession(uid: string): Promise<void> {
  const status = await getDriverOtpStatus(uid);
  if (!status.required) return;
  if (!status.verified) {
    throw httpError(403, 'Driver OTP verification is required before continuing.', 'OTP_REQUIRED');
  }
}

export async function startDriverOtpChallenge(params: {
  uid: string;
  channel?: OtpChannel;
  deviceId?: string;
  deviceLabel?: string;
  ipHash?: string;
}): Promise<OtpStartResult> {
  const userSnap = await db.collection('users').doc(params.uid).get();
  if (!userSnap.exists) {
    throw httpError(404, 'Account not found.', 'USER_NOT_FOUND');
  }
  const user = userSnap.data()!;
  const role = String(user.role || '');
  if (!DRIVER_OTP_ROLES.has(role)) {
    throw httpError(403, 'OTP sign-in applies to driver accounts only.', 'OTP_NOT_APPLICABLE');
  }
  if (user.accountStatus === 'SUSPENDED' || user.status === 'SUSPENDED') {
    throw httpError(403, 'Account is suspended.', 'ACCOUNT_SUSPENDED');
  }

  await assertStartRate(params.uid);

  const channels = resolveChannels(user);
  if (channels.available.length === 0) {
    throw httpError(
      400,
      'No email or phone is available to deliver a verification code. Update your profile contact details.',
      'OTP_NO_CHANNEL'
    );
  }

  let channel: OtpChannel = params.channel || channels.available[0];
  if (!channels.available.includes(channel)) {
    channel = channels.available[0];
  }

  // Resend cooldown against latest open challenge
  const latest = await db
    .collection(OTP_CHALLENGES)
    .where('uid', '==', params.uid)
    .where('status', '==', 'PENDING')
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get()
    .catch(async () => {
      // Index may be missing locally — fall back to uid-only query.
      const snap = await db.collection(OTP_CHALLENGES).where('uid', '==', params.uid).limit(20).get();
      const pending = snap.docs
        .map((d) => d.data())
        .filter((d) => d.status === 'PENDING')
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      return { empty: pending.length === 0, docs: pending.map((data, i) => ({ id: String(data.challengeId || i), data: () => data })) } as any;
    });

  if (!latest.empty) {
    const prev = latest.docs[0].data();
    const lastSent = Number(prev.lastSentAt || prev.createdAt || 0);
    if (Date.now() - lastSent < RESEND_COOLDOWN_MS) {
      throw httpError(
        429,
        'Please wait before requesting another code.',
        'OTP_RESEND_COOLDOWN'
      );
    }
    // Invalidate previous pending challenges
    await db.collection(OTP_CHALLENGES).doc(String(prev.challengeId)).set(
      { status: 'SUPERSEDED', supersededAt: Date.now() },
      { merge: true }
    );
  }

  const rawDestination = channel === 'EMAIL' ? channels.email! : channels.phone!;
  const allow = assertStagingOtpDestinationAllowed({
    channel,
    destination: rawDestination,
  });
  if (!allow.ok) {
    throw httpError(403, allow.message, allow.code);
  }
  const destination = allow.normalized;

  const challengeId = crypto.randomBytes(16).toString('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  const code = generateOtpCode();
  const codeHash = hashOtp(code, salt);
  const now = Date.now();
  const expiresAt = now + OTP_TTL_MS;

  const maskedDestination = channel === 'EMAIL' ? maskEmail(destination) : maskPhone(destination);

  await db.collection(OTP_CHALLENGES).doc(challengeId).set({
    challengeId,
    uid: params.uid,
    role,
    channel,
    destinationMasked: maskedDestination,
    destinationHash: crypto.createHash('sha256').update(destination.toLowerCase()).digest('hex'),
    salt,
    codeHash,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: MAX_VERIFY_ATTEMPTS,
    createdAt: now,
    lastSentAt: now,
    expiresAt,
    deviceId: params.deviceId || null,
    deviceLabel: params.deviceLabel || null,
    ipHash: params.ipHash || null,
  });

  let delivery: {
    deliveryStatus: string;
    deliveryProvider: string;
    providerConfirmation?: string | null;
    deliveryEvidence?: string | null;
  };
  if (channel === 'EMAIL') {
    delivery = await deliverEmailOtp(destination, code, params.uid, challengeId);
  } else {
    const sms = resolveSmsProvider('OTP');
    const result = await sms.send({
      to: destination,
      body: `Elite Go code: ${code}. Valid 10 minutes. Do not share.`,
      idempotencyKey: `driver-otp-sms:${challengeId}`,
    });
    delivery = {
      deliveryStatus: result.status,
      deliveryProvider: result.provider,
      providerConfirmation: result.providerConfirmation ?? null,
      deliveryEvidence: result.evidence || null,
    };
    await db.collection(OTP_CHALLENGES).doc(challengeId).set(
      {
        providerConfirmation: result.providerConfirmation
          ? String(result.providerConfirmation).slice(0, 64)
          : null,
        deliveryEvidence: String(result.evidence || '').slice(0, 240),
      },
      { merge: true }
    );
  }

  await db.collection(OTP_CHALLENGES).doc(challengeId).set(
    {
      deliveryStatus: delivery.deliveryStatus,
      deliveryProvider: delivery.deliveryProvider,
    },
    { merge: true }
  );

  await writeOtpEvent({
    type: 'OTP_ISSUED',
    uid: params.uid,
    challengeId,
    channel,
    deliveryStatus: delivery.deliveryStatus,
    deliveryProvider: delivery.deliveryProvider,
    deviceId: params.deviceId || null,
  });

  try {
    assertOtpDeliveryUsable({
      channel,
      deliveryStatus: delivery.deliveryStatus,
      deliveryProvider: delivery.deliveryProvider,
      providerConfirmation: delivery.providerConfirmation ?? null,
      deliveryEvidence: delivery.deliveryEvidence ?? null,
    });
  } catch (err) {
    await db.collection(OTP_CHALLENGES).doc(challengeId).set(
      {
        status: 'FAILED',
        failedAt: Date.now(),
        failureCode: 'OTP_DELIVERY_UNAVAILABLE',
        codeHash: FieldValue.delete(),
        salt: FieldValue.delete(),
      },
      { merge: true }
    );
    await writeOtpEvent({
      type: 'OTP_DELIVERY_FAILED',
      uid: params.uid,
      challengeId,
      channel,
      deliveryStatus: delivery.deliveryStatus,
      deliveryProvider: delivery.deliveryProvider,
    });
    throw err;
  }

  const exposeDev =
    process.env.ELITE_ENV === 'EMULATOR_PILOT' && process.env.OTP_DEV_EXPOSE === '1';

  return {
    challengeId,
    channel,
    maskedDestination,
    expiresAt,
    resendAvailableAt: now + RESEND_COOLDOWN_MS,
    deliveryStatus: delivery.deliveryStatus,
    deliveryProvider: delivery.deliveryProvider,
    alternateChannels: channels.available.filter((c) => c !== channel),
    ...(exposeDev ? { devCode: code } : {}),
  };
}

export async function verifyDriverOtpChallenge(params: {
  uid: string;
  challengeId: string;
  code: string;
  deviceId?: string;
  deviceLabel?: string;
  ipHash?: string;
}): Promise<{ verified: boolean; sessionExpiresAt: number; suspiciousDeviceChange: boolean }> {
  const code = String(params.code || '').trim();
  if (!/^\d{6}$/.test(code)) {
    throw httpError(400, 'Enter the 6-digit verification code.', 'OTP_INVALID_FORMAT');
  }

  const ref = db.collection(OTP_CHALLENGES).doc(params.challengeId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw httpError(404, 'Verification challenge not found.', 'OTP_CHALLENGE_NOT_FOUND');
  }
  const challenge = snap.data()!;
  if (challenge.uid !== params.uid) {
    throw httpError(403, 'Verification challenge mismatch.', 'OTP_CHALLENGE_MISMATCH');
  }
  if (challenge.status === 'CONSUMED') {
    throw httpError(409, 'This verification code was already used.', 'OTP_REPLAY');
  }
  if (challenge.status !== 'PENDING') {
    throw httpError(400, 'This verification challenge is no longer valid.', 'OTP_CHALLENGE_INACTIVE');
  }
  if (Date.now() > Number(challenge.expiresAt || 0)) {
    await ref.set({ status: 'EXPIRED', expiredAt: Date.now() }, { merge: true });
    await writeOtpEvent({ type: 'OTP_EXPIRED', uid: params.uid, challengeId: params.challengeId });
    throw httpError(400, 'Verification code expired. Request a new code.', 'OTP_EXPIRED');
  }

  const attempts = Number(challenge.attempts || 0) + 1;
  if (attempts > Number(challenge.maxAttempts || MAX_VERIFY_ATTEMPTS)) {
    await ref.set({ status: 'LOCKED', attempts, lockedAt: Date.now() }, { merge: true });
    await writeOtpEvent({ type: 'OTP_LOCKED', uid: params.uid, challengeId: params.challengeId });
    throw httpError(429, 'Too many incorrect attempts. Request a new code.', 'OTP_LOCKED');
  }

  const expected = hashOtp(code, String(challenge.salt || ''));
  if (expected !== challenge.codeHash) {
    await ref.set({ attempts }, { merge: true });
    await writeOtpEvent({
      type: 'OTP_VERIFY_FAILED',
      uid: params.uid,
      challengeId: params.challengeId,
      attempts,
    });
    throw httpError(400, 'Incorrect verification code.', 'OTP_INVALID');
  }

  const now = Date.now();
  const sessionExpiresAt = now + SESSION_TTL_MS;

  // Detect device change vs previous verified session
  const prevSession = await db.collection(OTP_SESSIONS).doc(params.uid).get();
  const prevDevice = prevSession.exists ? String(prevSession.data()?.deviceId || '') : '';
  const suspiciousDeviceChange =
    !!params.deviceId && !!prevDevice && prevDevice !== params.deviceId;

  await ref.set(
    {
      status: 'CONSUMED',
      consumedAt: now,
      attempts,
      // Wipe hash material after success
      codeHash: FieldValue.delete(),
      salt: FieldValue.delete(),
    },
    { merge: true }
  );

  await db.collection(OTP_SESSIONS).doc(params.uid).set(
    {
      uid: params.uid,
      verified: true,
      verifiedAt: now,
      expiresAt: sessionExpiresAt,
      challengeId: params.challengeId,
      channel: challenge.channel,
      deviceId: params.deviceId || null,
      deviceLabel: params.deviceLabel || null,
      ipHash: params.ipHash || null,
      previousDeviceId: prevDevice || null,
      suspiciousDeviceChange,
      updatedAt: now,
    },
    { merge: true }
  );

  await writeOtpEvent({
    type: 'OTP_VERIFIED',
    uid: params.uid,
    challengeId: params.challengeId,
    channel: challenge.channel,
    deviceId: params.deviceId || null,
    suspiciousDeviceChange,
  });

  if (suspiciousDeviceChange) {
    await writeOtpEvent({
      type: 'SUSPICIOUS_DEVICE_CHANGE',
      uid: params.uid,
      previousDeviceId: prevDevice,
      deviceId: params.deviceId,
    });
    // Best-effort alert email — never fail verification if email unavailable.
    try {
      const userSnap = await db.collection('users').doc(params.uid).get();
      const email = userSnap.data()?.email;
      if (typeof email === 'string' && isValidEmailAddress(email)) {
        await sendEmailWithRetry({
          to: email,
          subject: 'Elite Go security alert — new device sign-in',
          textBody:
            `A new device completed Elite Go driver verification for your account.\n\n` +
            `If this was you, no action is needed. If not, reset your password and contact Elite Go support.\n\n` +
            `Kind regards,\nElite Go\nThe Elite Crew (Pty) Ltd\nThe Elite Crew\n\nOfficial Elite Go communication.`,
          idempotencyKey: `driver-otp-device-alert:${params.uid}:${params.challengeId}`,
          metadata: { purpose: 'SUSPICIOUS_LOGIN' },
        });
      }
    } catch {
      // ignore delivery failures for alerts
    }
  }

  return { verified: true, sessionExpiresAt, suspiciousDeviceChange };
}

export async function endOwnDriverOtpSession(uid: string, reason: 'LOGOUT' = 'LOGOUT'): Promise<{ ended: boolean }> {
  const ref = db.collection(OTP_SESSIONS).doc(uid);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.verified !== true) return { ended: true };
  await ref.set({ verified: false, endedAt: Date.now(), endedReason: reason, expiresAt: 0 }, { merge: true });
  const userRef = db.collection('users').doc(uid);
  if ((await userRef.get()).exists) {
    await userRef.set({ isOnline: false, matchingLocation: FieldValue.delete() }, { merge: true });
  }
  await writeOtpEvent({ type: 'OTP_SESSION_ENDED', uid, reason });
  return { ended: true };
}

export async function revokeDriverOtpSession(params: {
  adminUid: string;
  targetUid: string;
  reason: string;
}): Promise<{ revoked: boolean }> {
  const reason = String(params.reason || '').trim();
  if (reason.length < 5) {
    throw httpError(400, 'A reason of at least 5 characters is required.', 'REASON_REQUIRED');
  }
  await db.collection(OTP_SESSIONS).doc(params.targetUid).set(
    {
      verified: false,
      revokedAt: Date.now(),
      revokedBy: params.adminUid,
      revokeReason: reason,
      expiresAt: 0,
    },
    { merge: true }
  );
  await writeOtpEvent({
    type: 'OTP_SESSION_REVOKED',
    uid: params.targetUid,
    adminUid: params.adminUid,
    reason,
  });
  await logAdminAction(params.adminUid, 'OTP_SESSION_REVOKED', 'auth_otp_sessions', params.targetUid, {
    reason,
  });
  return { revoked: true };
}

export async function listOtpSecurityEvents(params: {
  uid?: string;
  limit?: number;
}): Promise<{ events: Record<string, unknown>[] }> {
  const limit = Math.min(Math.max(params.limit || 50, 1), 200);
  let query: FirebaseFirestore.Query = db.collection(OTP_EVENTS).orderBy('createdAt', 'desc').limit(limit);
  if (params.uid) {
    query = db.collection(OTP_EVENTS).where('uid', '==', params.uid).orderBy('createdAt', 'desc').limit(limit);
  }
  try {
    const snap = await query.get();
    return { events: snap.docs.map((d) => d.data()) };
  } catch {
    const snap = await db.collection(OTP_EVENTS).limit(200).get();
    let rows = snap.docs.map((d) => d.data());
    if (params.uid) rows = rows.filter((r) => r.uid === params.uid);
    rows.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    return { events: rows.slice(0, limit) };
  }
}

/** Test helper — hash verification without Firestore. */
export function __testHashOtp(code: string, salt: string): string {
  return hashOtp(code, salt);
}

export function __testGenerateOtp(): string {
  return generateOtpCode();
}
