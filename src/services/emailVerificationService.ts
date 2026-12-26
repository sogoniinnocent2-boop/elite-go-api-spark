import { admin } from '../config/firebase';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  describeEmailProviderStatus,
  sendEmailWithRetry,
} from './emailService';
import {
  classifyDeliveryStatus,
  deliveryWasConfirmed,
} from './registrationPolicy';
import {
  pendingVerificationMessage,
  resendUnavailableMessage,
  TrustedEmailState,
} from './emailVerificationPolicy';
import { db } from '../config/firebase';

const RESEND_WINDOW_MS = 15 * 60 * 1000;
const RESEND_MAX = 3;
const RESEND_COOLDOWN_MS = 60 * 1000;

export type TrustedEmailLookup = TrustedEmailState & {
  emailDeliveryAvailable: boolean;
  emailVerificationStatus: 'VERIFIED' | 'PENDING';
};

function mockTestState(uid: string, req?: AuthenticatedRequest): TrustedEmailLookup | null {
  if (process.env.NODE_ENV !== 'test') return null;
  const authHeader = String(req?.headers?.authorization || '');
  if (!authHeader.includes('mock-token-')) return null;
  const unverified = req?.headers?.['x-mock-email-unverified'] === '1';
  const verified = !unverified && req?.user?.email_verified !== false;
  return {
    email: req?.user?.email || `${uid}@example.com`,
    emailVerified: verified,
    disabled: false,
    emailDeliveryAvailable: false,
    emailVerificationStatus: verified ? 'VERIFIED' : 'PENDING',
  };
}

export function emailDeliveryAvailableNow(): boolean {
  const status = describeEmailProviderStatus();
  return status.liveConfigured === true;
}

export async function loadTrustedEmailState(
  uid: string,
  req?: AuthenticatedRequest
): Promise<TrustedEmailLookup> {
  const mocked = mockTestState(uid, req);
  if (mocked) return mocked;

  const user = await admin.auth().getUser(uid);
  const verified = user.emailVerified === true && user.disabled !== true;
  return {
    email: user.email || null,
    emailVerified: verified,
    disabled: user.disabled === true,
    emailDeliveryAvailable: emailDeliveryAvailableNow(),
    emailVerificationStatus: verified ? 'VERIFIED' : 'PENDING',
  };
}

export async function verificationStatusPayload(uid: string, req?: AuthenticatedRequest) {
  const state = await loadTrustedEmailState(uid, req);
  return {
    uid,
    email: state.email,
    emailVerified: state.emailVerified,
    emailVerificationStatus: state.emailVerificationStatus,
    emailDeliveryAvailable: state.emailDeliveryAvailable,
    pending: !state.emailVerified,
    message: state.emailVerified
      ? 'Email address is verified by the authentication provider.'
      : pendingVerificationMessage(state.emailDeliveryAvailable),
  };
}

async function assertResendAllowed(uid: string): Promise<void> {
  const ref = db.collection('email_verification_resend').doc(uid);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    const windowStart = Number(data.windowStart || 0);
    const count = Number(data.count || 0);
    const lastSentAt = Number(data.lastSentAt || 0);
    if (lastSentAt && now - lastSentAt < RESEND_COOLDOWN_MS) {
      const err: any = new Error('Please wait before requesting another verification email.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    const inWindow = windowStart && now - windowStart < RESEND_WINDOW_MS;
    const nextCount = inWindow ? count + 1 : 1;
    if (inWindow && count >= RESEND_MAX) {
      const err: any = new Error('Too many verification emails requested. Try again later.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
    tx.set(ref, {
      uid,
      windowStart: inWindow ? windowStart : now,
      count: nextCount,
      lastSentAt: now,
      updatedAt: now,
    });
  });
}

export async function resendEmailVerification(uid: string, req?: AuthenticatedRequest) {
  const state = await loadTrustedEmailState(uid, req);
  if (state.disabled) {
    const err: any = new Error('Your account has been disabled or suspended. Please contact Elite Go support.');
    err.status = 403;
    err.code = 'ACCOUNT_DISABLED';
    throw err;
  }
  if (state.emailVerified) {
    return {
      sent: false,
      deliveryStatus: 'UNAVAILABLE' as const,
      emailVerified: true,
      emailVerificationStatus: 'VERIFIED' as const,
      message: 'Email address is already verified by the authentication provider.',
    };
  }
  if (!state.email) {
    const err: any = new Error('This account has no email address to verify.');
    err.status = 400;
    err.code = 'EMAIL_MISSING';
    throw err;
  }

  await assertResendAllowed(uid);

  if (!state.emailDeliveryAvailable) {
    return {
      sent: false,
      deliveryStatus: 'UNAVAILABLE' as const,
      emailVerified: false,
      emailVerificationStatus: 'PENDING' as const,
      emailDeliveryAvailable: false,
      message: resendUnavailableMessage(),
    };
  }

  if (process.env.NODE_ENV === 'test') {
    return {
      sent: false,
      deliveryStatus: 'UNAVAILABLE' as const,
      emailVerified: false,
      emailVerificationStatus: 'PENDING' as const,
      message: resendUnavailableMessage(),
    };
  }

  let link = '';
  try {
    link = await admin.auth().generateEmailVerificationLink(state.email);
  } catch (error: any) {
    return {
      sent: false,
      deliveryStatus: 'FAILED' as const,
      emailVerified: false,
      emailVerificationStatus: 'PENDING' as const,
      message:
        'A verification email was not sent. The authentication provider could not create a verification link.',
      providerError: String(error?.code || 'LINK_FAILED'),
    };
  }

  const log = await sendEmailWithRetry({
    to: state.email,
    subject: 'Verify your Elite Go email address',
    textBody:
      `Verify your Elite Go email address by opening this link:\n\n${link}\n\n` +
      'If you did not create an Elite Go account, ignore this message.',
    idempotencyKey: `email-verify:${uid}:${Math.floor(Date.now() / RESEND_COOLDOWN_MS)}`,
    metadata: { category: 'SECURITY', recipientUid: uid },
  });

  const classification = classifyDeliveryStatus({
    status: log.status,
    provider: log.provider,
    evidence: log.evidence,
  });
  const confirmed = deliveryWasConfirmed(classification);
  return {
    sent: confirmed,
    deliveryStatus: classification,
    provider: log.provider,
    emailVerified: false,
    emailVerificationStatus: 'PENDING' as const,
    emailDeliveryAvailable: true,
    message: confirmed
      ? 'A verification email was accepted by the email provider. Open the link in that message, then refresh verification status.'
      : classification === 'QUEUED'
        ? 'A verification email was queued, not confirmed as delivered. Check your inbox later, then refresh verification status.'
        : classification === 'DRY_RUN'
          ? 'A verification email was not delivered. This environment is in dry-run. Do not wait for a message.'
          : resendUnavailableMessage(),
  };
}

/** Persist the provider-confirmed state onto the profile. Never writes VERIFIED from a client claim. */
export async function syncTrustedEmailStatusToProfile(uid: string, req?: AuthenticatedRequest) {
  const state = await loadTrustedEmailState(uid, req);
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (snap.exists) {
    const current = String(snap.data()?.emailVerificationStatus || '');
    if (current !== state.emailVerificationStatus) {
      await ref.set(
        {
          emailVerificationStatus: state.emailVerificationStatus,
          updatedAt: Date.now(),
        },
        { merge: true }
      );
    }
  }
  return state;
}
