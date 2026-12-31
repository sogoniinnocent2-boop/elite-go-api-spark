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
import { phoneEvidence } from './identityRoutes';
import { IdentityError } from '../services/identityService';
import { IdentityRegistryError } from '../services/identityRegistry';
import {
  RegistrationError,
  attachDriverRegistrationDocuments,
  getOwnAccountProfile,
  registerAccount,
} from '../services/accountRegistrationService';
import {
  resendEmailVerification,
  sendVerificationCode,
  syncTrustedEmailStatusToProfile,
  verificationStatusPayload,
  verifyVerificationCode,
} from '../services/emailVerificationService';
import { isFirestoreQuotaError, noteFirestoreQuotaExhausted } from '../platform/firestoreQuotaGuard';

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

function registrationError(res: Response, error: unknown): void {
  if (error instanceof RegistrationError) {
    res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  if (error instanceof IdentityRegistryError) {
    res.status(error.status).json({ error: error.message, code: error.code, nextStep: error.nextStep });
    return;
  }
  if (error instanceof IdentityError) {
    res.status(error.status).json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors });
    return;
  }
  const status = Number((error as any)?.status || 0);
  if (status >= 400 && status < 600) {
    res.status(status).json({ error: (error as any).message, code: (error as any).code || 'REQUEST_FAILED' });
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
  console.error('[users] registration/verification failed:', (error as any)?.message || error);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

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

router.post('/verification/code/send', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  sendVerificationCode(req.uid!, req)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/verification/code/verify', authenticate, sensitiveOperationLimiter, (req: AuthenticatedRequest, res: Response) => {
  verifyVerificationCode(req.uid!, String(req.body?.code || ''), req)
    .then((result) => res.json(result))
    .catch((error) => registrationError(res, error));
});

router.post('/delete-request', authenticate, sensitiveOperationLimiter, requestAccountDeletion);
router.post('/elite-shield/appeals', authenticate, sensitiveOperationLimiter, shieldCreateAppealHandler);

// FCM device token management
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

// Notification preferences + inbox sync
router.get('/notification-preferences', authenticate, getPrefs);
router.put('/notification-preferences', authenticate, putPrefs);
router.get('/notifications', authenticate, listInbox);
router.post('/notifications/mark-read', authenticate, markInboxRead);
router.post('/notifications/clear', authenticate, clearInbox);

// Official APK Download & Update Information Service
router.get('/app/update-info', async (_req: Request, res: Response) => {
  try {
    const { getLatestReleaseManifest } = await import('../services/appUpdateService');
    const manifest = await getLatestReleaseManifest();
    res.json(manifest);
  } catch {
    res.json({
      latestVersionCode: 19,
      latestVersionName: '1.0',
      minSupportedVersionCode: 18,
      packageName: 'com.theelitecrew.elitego',
      downloadUrl: 'https://www.elitego.co.za/downloads/elitego-latest.apk',
      fileSizeBytes: 66603566,
      fileSizeFormatted: '66.6 MB',
      sha256: '2c1ad15ee70a8342d324df727bce0fe89bf86d32bb599f21725cc489f6a14180',
      signingCertSha256: 'e6a02c1f5af2165bc1b9f254ea59e0d211d865e8e069c2cf29c685eba099d075',
      minAndroidSdk: 24,
      releaseDate: '2026-12-31',
      mandatory: false,
      releaseNotes: 'Official release (Build 19) connected directly to Railway production API & PostgreSQL DB.',
      supportEmail: 'support@elitego.co.za',
      supportWhatsapp: '+27663778578',
    });
  }
});
    signingCertSha256: '5d8d5028c0c2a9be34ac6ee67c29f5da0be67031cbce53ccf981c0e6abd57eb4',
    minAndroidSdk: 24,
    releaseDate: '2026-12-29',
    mandatory: false,
    releaseNotes: 'Official release (Build 18) connected directly to Railway production API & PostgreSQL DB with full MapLibre OpenGL maps, trip tracking, token/cash payments, and 24/7 Identity Shield.',
    supportEmail: 'support@elitego.co.za',
    supportWhatsapp: '+27663778578',
  });
});

export default router;
