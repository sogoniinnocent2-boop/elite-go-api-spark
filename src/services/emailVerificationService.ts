import { admin } from '../config/firebase';
import { AuthenticatedRequest } from '../middleware/auth';
import { describeEmailProviderStatus } from './emailService';
import {
  emailVerificationRequired,
  pendingVerificationMessage,
  stagingVerificationBypassMessage,
  TrustedEmailState,
} from './emailVerificationPolicy';
import { db } from '../config/firebase';
import { smtpTransportKnownUnreachable } from './smtpReachability';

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
  if (status.liveConfigured !== true) return false;
  return !smtpTransportKnownUnreachable();
}

export async function loadTrustedEmailState(
  uid: string,
  req?: AuthenticatedRequest
): Promise<TrustedEmailLookup> {
  const mocked = mockTestState(uid, req);
  if (mocked) return mocked;

  const user = await admin.auth().getUser(uid);
  const verified = user.emailVerified === true && user.disabled !== true;
  const { refreshSmtpReachability } = await import('./smtpReachability');
  await refreshSmtpReachability().catch(() => null);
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
  const required = emailVerificationRequired();
  return {
    uid,
    email: state.email,
    emailVerified: state.emailVerified,
    emailVerificationStatus: state.emailVerificationStatus,
    emailDeliveryAvailable: state.emailDeliveryAvailable,
    verificationRequired: required,
    pending: required && !state.emailVerified,
    message: state.emailVerified
      ? 'Email address is verified by the authentication provider.'
      : required
        ? pendingVerificationMessage(state.emailDeliveryAvailable)
        : stagingVerificationBypassMessage(),
  };
}

export async function resendEmailVerification(uid: string, req?: AuthenticatedRequest) {
  const { startEmailVerificationOtp } = await import('./emailOtpService');
  const state = await loadTrustedEmailState(uid, req);
  if (state.disabled) {
    const err: any = new Error('Your account has been disabled or suspended. Please contact Elite Go support.');
    err.status = 403;
    err.code = 'ACCOUNT_DISABLED';
    throw err;
  }
  return startEmailVerificationOtp(uid, req);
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
