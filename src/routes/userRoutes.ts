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
import { authenticate } from '../middleware/auth';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { registerDeviceTokenSchema, deregisterDeviceTokenSchema } from '../validation/schemas';
import { shieldCreateAppealHandler } from '../controllers/eliteShieldController';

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

export default router;
