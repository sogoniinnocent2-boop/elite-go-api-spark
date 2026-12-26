import { Router, Request, Response, NextFunction } from 'express';
import { requestAccountDeletion } from '../controllers/userController';
import {
  registerToken,
  deregisterToken,
  getPrefs,
  putPrefs,
  listInbox,
  markInboxRead,
  clearInbox,
} from '../controllers/notificationController';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { registerDeviceTokenSchema, deregisterDeviceTokenSchema } from '../validation/schemas';
import { shieldCreateAppealHandler } from '../controllers/eliteShieldController';
import { IdentityError } from '../services/identityService';
import {
  RegistrationError,
  attachDriverRegistrationDocuments,
  getOwnAccountProfile,
  registerAccount,
} from '../services/accountRegistrationService';
import {
  resendEmailVerification,
  syncTrustedEmailStatusToProfile,
  verificationStatusPayload,
} from '../services/emailVerificationService';
import { isFirestoreQuotaError, noteFirestoreQuotaExhausted } from '../platform/firestoreQuotaGuard';
import { verifyEmailVerificationOtp } from '../services/emailOtpService';
import { requestPasswordReset } from '../services/passwordResetService';

const router = Router();

function validateBody(schema: any) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({ error: 'Validation error', details: result.error.errors });
      return;
    }
    req.body = result.data;
    next();
  };
}

function phoneEvidence(req: AuthenticatedRequest, bodyPhone?: unknown) {
  const tokenPhone = String((req.user as { phone_number?: string } | undefined)?.phone_number || '').trim();
  const typed = String(bodyPhone ?? '').trim();
  if (tokenPhone && (!typed || typed === tokenPhone)) return { raw: tokenPhone, verified: true };
  return { raw: typed || tokenPhone || null, verified: false };
}

function registrationError(res: Response, error: unknown): void {
  if (error instanceof RegistrationError) {
    res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  if (error instanceof IdentityError) {
    res.status(error.status).json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors });
    return;
  }
  const status = Number((error as { status?: number })?.status || 0);
  if (status >= 400 && status < 600) {
    res.status(status).json({ error: (error as { message?: string }).message, code: (error as { code?: string }).code || 'REQUEST_FAILED' });
    return;
  }
  if (isFirestoreQuotaError(error)) {
    noteFirestoreQuotaExhausted(error);
    res.setHeader('Retry-After', '300');
    res.status(503).json({
      error: 'Account registration is temporarily unavailable. Please try again later.',
      code: 'FIRESTORE_QUOTA_EXCEEDED',
      retryAfterSeconds: 300,
    });
    return;
  }
  console.error('[users] registration/verification failed:', (error as { message?: string })?.message || error);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

router.post('/password-reset', sensitiveOperationLimiter, (req: Request, res: Response) => {
  requestPasswordReset(req.body?.email)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/register', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  registerAccount({
    uid: req.uid!,
    body: req.body ?? {},
    req,
    phone: phoneEvidence(req, req.body?.phone),
  })
    .then((result) => {
      res.status(result.replayed ? 200 : 201).json(result);
    })
    .catch((error) => registrationError(res, error));
});

router.post('/driver-documents', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  attachDriverRegistrationDocuments(req.uid!, req.body ?? {})
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.get('/me', authenticate, (req: AuthenticatedRequest, res: Response) => {
  getOwnAccountProfile(req.uid!, req)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.get('/verification-status', authenticate, (req: AuthenticatedRequest, res: Response) => {
  syncTrustedEmailStatusToProfile(req.uid!, req)
    .then(() => verificationStatusPayload(req.uid!, req))
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/verification/resend', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  resendEmailVerification(req.uid!, req)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/verification/otp', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  verifyEmailVerificationOtp(req.uid!, req.body?.code)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/delete-request', authenticate, sensitiveOperationLimiter, requestAccountDeletion);
router.post('/elite-shield/appeals', authenticate, sensitiveOperationLimiter, shieldCreateAppealHandler);

router.post(
  '/device-token',
  authenticate,
  sensitiveOperationLimiter,
  validateBody(registerDeviceTokenSchema),
  registerToken
);
router.delete(
  '/device-token',
  authenticate,
  sensitiveOperationLimiter,
  validateBody(deregisterDeviceTokenSchema),
  deregisterToken
);

router.get('/notification-preferences', authenticate, getPrefs);
router.put('/notification-preferences', authenticate, putPrefs);
router.get('/notifications', authenticate, listInbox);
router.post('/notifications/mark-read', authenticate, markInboxRead);
router.post('/notifications/clear', authenticate, clearInbox);

export default router;
