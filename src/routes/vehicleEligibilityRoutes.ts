import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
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
