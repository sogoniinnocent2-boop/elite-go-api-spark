import { Router, Response, NextFunction } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { publicVehiclePreviewLimiter, vehicleEligibilityLimiter } from '../middleware/rateLimiter';
import {
  VehicleEligibilityError,
  decideDriverReview,
  describePolicy,
  evaluateDeclaredVehicle,
  listDriverHistory,
  listReviewQueue,
  syncDriverVehicleEligibility,
} from '../services/vehicleEligibilityReviewService';

/** Mounted at /api/v1/vehicle-eligibility */
export const vehicleEligibilityRouter = Router();
/** Mounted at /api/v1/admin/vehicle-eligibility */
export const adminVehicleEligibilityRouter = Router();

const reviewers = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']);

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

/**
 * PUBLIC, stateless preview so a person can check a vehicle before they have an account. Same evaluator as
 * the authenticated route; persists nothing and grants nothing. IP rate limited.
 */
vehicleEligibilityRouter.post('/preview', publicVehiclePreviewLimiter, handle(async (req, res) => {
  res.json(await evaluateDeclaredVehicle(req.body?.audience, req.body ?? {}));
}));

vehicleEligibilityRouter.get('/public-policy', publicVehiclePreviewLimiter, handle(async (_req, res) => {
  res.json(await describePolicy());
}));
vehicleEligibilityRouter.get('/policy', authenticate, handle(async (_req, res) => {
  res.json(await describePolicy());
}));

/** Stateless preview for registration forms. The client verdict is never persisted or trusted. */
vehicleEligibilityRouter.post('/evaluate', authenticate, vehicleEligibilityLimiter, handle(async (req, res) => {
  res.json(await evaluateDeclaredVehicle(req.body?.audience, req.body ?? {}));
}));

/** Server re-evaluates the vehicle stored on the caller's own profile. The caller cannot choose the outcome. */
vehicleEligibilityRouter.post('/sync', authenticate, vehicleEligibilityLimiter, handle(async (req, res) => {
  res.json(await syncDriverVehicleEligibility(req.uid!));
}));

adminVehicleEligibilityRouter.get('/queue', authenticate, reviewers, handle(async (req, res) => {
  res.json(await listReviewQueue(String(req.query.status || 'PENDING')));
}));

adminVehicleEligibilityRouter.get('/driver/:driverUid/history', authenticate, reviewers, handle(async (req, res) => {
  res.json(await listDriverHistory(String(req.params.driverUid)));
}));

adminVehicleEligibilityRouter.post('/driver/:driverUid/decide', authenticate, reviewers, handle(async (req, res) => {
  res.json(
    await decideDriverReview({
      adminUid: req.uid!,
      driverUid: String(req.params.driverUid),
      decision: req.body?.decision,
      reason: req.body?.reason,
      corrections: req.body?.corrections ?? null,
    })
  );
}));
