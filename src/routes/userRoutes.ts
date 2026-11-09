import { Router, Request, Response, NextFunction } from 'express';
import { requestAccountDeletion } from '../controllers/userController';
import { registerToken, deregisterToken } from '../controllers/notificationController';
import { authenticate } from '../middleware/auth';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { registerDeviceTokenSchema, deregisterDeviceTokenSchema } from '../validation/schemas';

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

export default router;
