import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import {
  emailVerificationSatisfied,
  pendingVerificationMessage,
} from '../services/emailVerificationPolicy';
import { loadTrustedEmailState } from '../services/emailVerificationService';

/**
 * Privileged operations require the authentication provider's emailVerified state.
 * Login, registration, and verification-status remain available so the user can finish verification.
 */
export async function requireEmailVerified(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const uid = req.uid || req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Unauthenticated: Missing or invalid Authorization header.' });
      return;
    }
    const state = await loadTrustedEmailState(uid, req);
    if (state.disabled) {
      res.status(403).json({
        error: 'Your account has been disabled or suspended. Please contact Elite Go support.',
        code: 'ACCOUNT_DISABLED',
      });
      return;
    }
    if (!emailVerificationSatisfied(state)) {
      const emailAvailable = state.emailDeliveryAvailable;
      res.status(403).json({
        error: pendingVerificationMessage(emailAvailable),
        code: 'EMAIL_UNVERIFIED',
        emailVerificationStatus: 'PENDING',
        emailVerified: false,
        emailDeliveryAvailable: emailAvailable,
      });
      return;
    }
    next();
  } catch (error: any) {
    console.warn('[emailVerified] trusted Auth lookup failed:', error?.message || error);
    res.status(503).json({
      error: 'Email verification status could not be confirmed. Please try again.',
      code: 'EMAIL_VERIFICATION_UNAVAILABLE',
    });
  }
}
