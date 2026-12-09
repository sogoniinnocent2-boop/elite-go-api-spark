import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { identityRevealLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import {
  isFirestoreQuotaError,
  noteFirestoreQuotaExhausted,
  noteFirestoreQuotaRecovered,
} from '../platform/firestoreQuotaGuard';
import {
  IDENTITY_REVEAL_ROLES,
  IdentityError,
  adminIdentityView,
  getOwnIdentity,
  recordOwnIdentity,
  revealIdentity,
} from '../services/identityService';
import { welcomeAfterIdentity } from '../services/welcomeEmailService';

export const IDENTITY_VIEW_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response) => {
    fn(req, res).catch((error) => {
      if (error instanceof IdentityError) {
        res.status(error.status).json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors });
        return;
      }
      const raw = error instanceof Error ? error.message : String(error ?? 'unknown');
      // Never log identity numbers / tokens — only the operational failure class.
      if (isFirestoreQuotaError(error)) {
        noteFirestoreQuotaExhausted(error);
        console.error('[identity] FIRESTORE_QUOTA_EXCEEDED', raw.slice(0, 160));
        res.status(503).json({
          error:
            'Identity temporarily unavailable: Firestore free-tier daily quota exhausted. Retry after the Pacific midnight reset.',
          code: 'FIRESTORE_QUOTA_EXCEEDED',
        });
        return;
      }
      console.error('[identity] INTERNAL', raw.slice(0, 200));
      res.status(500).json({ error: 'Identity service error.', code: 'IDENTITY_INTERNAL' });
    });
  };
}

/** Mounted at /api/v1/identity */
export const identityRouter = Router();

identityRouter.post('/', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const result = await recordOwnIdentity(req.uid!, req.body ?? {});
  noteFirestoreQuotaRecovered();
  res.status(result.replayed ? 200 : 201).json(result);
  if (!result.replayed) void welcomeAfterIdentity(req.uid!, req.body?.purpose);
}));

identityRouter.get('/me', authenticate, handle(async (req, res) => {
  const view = await getOwnIdentity(req.uid!);
  noteFirestoreQuotaRecovered();
  res.json(view);
}));

/** Mounted at /api/v1/admin/identity */
export const adminIdentityRouter = Router();

adminIdentityRouter.get('/:uid', authenticate, requireRole(IDENTITY_VIEW_ROLES), handle(async (req, res) => {
  res.json(await adminIdentityView(String(req.params.uid)));
}));

adminIdentityRouter.post(
  '/:key/reveal',
  authenticate,
  requireRole([...IDENTITY_REVEAL_ROLES]),
  identityRevealLimiter,
  handle(async (req, res) => {
    res.json(await revealIdentity(req.uid!, String(req.params.key), req.body?.reason));
  })
);
