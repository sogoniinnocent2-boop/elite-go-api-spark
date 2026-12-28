import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { logAdminAction } from '../audit/auditLogger';
import { PickupAuditError, pickupAuditForTrip, queryPickupAudit } from '../services/pickupVerificationAuditService';

/**
 * Admin pickup-verification audit desk. READ-ONLY.
 * Mounted at /api/v1/admin/pickup-verification (before the generic /admin router).
 */
export const PICKUP_AUDIT_ROLES = ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER', 'SUPPORT_AGENT'];

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response) => {
    fn(req, res).catch((error) => {
      if (error instanceof PickupAuditError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

export const adminPickupVerificationRouter = Router();
adminPickupVerificationRouter.use(authenticate, requireRole(PICKUP_AUDIT_ROLES));

adminPickupVerificationRouter.get(
  '/',
  handle(async (req, res) => {
    const q = req.query;
    const result = str(q.result)?.toUpperCase();
    if (result && result !== 'SUCCESS' && result !== 'REJECTED') {
      throw new PickupAuditError(400, 'INVALID_RESULT', 'result must be SUCCESS or REJECTED.');
    }
    const data = await queryPickupAudit({
      fromMs: num(q.fromMs),
      toMs: num(q.toMs),
      result: result as 'SUCCESS' | 'REJECTED' | undefined,
      driverUid: str(q.driverUid),
      tripId: str(q.tripId),
      reason: str(q.reason),
      offset: num(q.offset),
      limit: num(q.limit),
    });
    // Viewing the audit is itself recorded (who looked, with which filters) — never the rows' contents.
    void logAdminAction(String(req.user?.uid || 'unknown'), 'PICKUP_AUDIT_VIEW', 'pickupVerificationAudit', str(q.tripId) || str(q.driverUid) || 'window', {
      filters: { result: result ?? null, driverUid: str(q.driverUid) ?? null, tripId: str(q.tripId) ?? null, reason: str(q.reason) ?? null },
      window: data.window,
      returned: data.rows.length,
    });
    res.json(data);
  })
);

adminPickupVerificationRouter.get(
  '/trip/:tripId',
  handle(async (req, res) => {
    const tripId = String(req.params.tripId || '');
    const data = await pickupAuditForTrip(tripId);
    void logAdminAction(String(req.user?.uid || 'unknown'), 'PICKUP_AUDIT_VIEW_TRIP', 'trips', tripId, { attempts: data.attempts.length });
    res.json(data);
  })
);
