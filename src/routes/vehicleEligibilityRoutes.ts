import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { decideDriverReview, listDriverHistory, listReviewQueue } from '../services/vehicleEligibilityReviewService';
import { publicResolverLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import {
  VehicleEligibilityError,
  describePolicy,
  evaluateDeclaredVehicle,
  syncDriverVehicleEligibility,
} from '../services/registrationVehicleEligibility';

export const vehicleEligibilityRouter = Router();

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    fn(req, res).catch((err: unknown) => {
      if (err instanceof VehicleEligibilityError) {
        res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
        return;
      }
      next(err);
    });
  };
}

vehicleEligibilityRouter.post('/preview', publicResolverLimiter, handle(async (req, res) => {
  res.json(await evaluateDeclaredVehicle(req.body?.audience, req.body ?? {}));
}));

vehicleEligibilityRouter.get('/public-policy', publicResolverLimiter, handle(async (_req, res) => {
  res.json(await describePolicy());
}));

vehicleEligibilityRouter.get('/policy', authenticate, handle(async (_req, res) => {
  res.json(await describePolicy());
}));

vehicleEligibilityRouter.post('/evaluate', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  res.json(await evaluateDeclaredVehicle(req.body?.audience, req.body ?? {}));
}));

vehicleEligibilityRouter.post('/sync', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  res.json(await syncDriverVehicleEligibility(req.uid!));
}));

export const adminVehicleEligibilityRouter = Router();
const reviewers = requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']);
adminVehicleEligibilityRouter.get('/queue', authenticate, reviewers, handle(async (req, res) => {
  res.json(await listReviewQueue(String(req.query.status || 'PENDING')));
}));
adminVehicleEligibilityRouter.get('/driver/:driverUid/history', authenticate, reviewers, handle(async (req, res) => {
  res.json(await listDriverHistory(String(req.params.driverUid)));
}));
adminVehicleEligibilityRouter.post('/driver/:driverUid/decide', authenticate, reviewers, handle(async (req, res) => {
  res.json(await decideDriverReview({ adminUid: req.uid!, driverUid: String(req.params.driverUid), decision: req.body?.decision, reason: req.body?.reason, corrections: req.body?.corrections ?? null }));
}));
