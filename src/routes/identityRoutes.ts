import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { identityRevealLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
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
      res.status(500).json({ error: 'Identity service error.' });
    });
  };
}

/** Mounted at /api/v1/identity */
export const identityRouter = Router();

identityRouter.post('/', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const result = await recordOwnIdentity(req.uid!, req.body ?? {});
  res.status(result.replayed ? 200 : 201).json(result);
  if (!result.replayed) void welcomeAfterIdentity(req.uid!, req.body?.purpose);
}));

identityRouter.get('/me', authenticate, handle(async (req, res) => {
  res.json(await getOwnIdentity(req.uid!));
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
