import { Router } from 'express';
import { triggerPassengerSos, updateSafetyIncidentStatus } from '../controllers/safetyController';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { requirePassenger } from '../middleware/roles';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { sosSchema, updateSafetyIncidentStatusSchema } from '../validation/schemas';
import { Request, Response, NextFunction } from 'express';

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

router.post(
  '/sos',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(sosSchema),
  triggerPassengerSos
);
router.patch('/admin/safety-incidents/:incidentId/status', authenticate, requireRole(['SUPER_ADMIN', 'SAFETY_OFFICER']), validateBody(updateSafetyIncidentStatusSchema), updateSafetyIncidentStatus);

export default router;
