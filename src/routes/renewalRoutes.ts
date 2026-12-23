import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import {
  OPERATING_LICENCE_REVIEW_ROLES,
  RenewalCentreError,
  adminOperatingLicenceOverview,
  decideOperatingLicence,
  fleetOperatingLicenceOverview,
  getRenewalCentre,
  listOperatingLicenceQueue,
  submitOperatingLicence,
} from '../services/renewals/renewalService';
import { assessImageQuality } from '../services/renewals/renewalPolicy';
import { listFailedReminders } from '../services/renewals/renewalReminders';

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response) => {
    fn(req, res).catch((error) => {
      if (error instanceof RenewalCentreError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

/** Mounted at /api/v1/renewals — the signed-in user's own Renewal Centre. */
export const renewalRouter = Router();

renewalRouter.get('/centre', authenticate, handle(async (req, res) => {
  res.json(await getRenewalCentre(req.uid!));
}));

renewalRouter.post('/operating-licence', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const out = await submitOperatingLicence(req.uid!, req.body ?? {});
  res.status(out.replayed ? 200 : 201).json(out);
}));

/** A fleet manager / operator sees ONLY vehicles they own. */
renewalRouter.get('/operating-licence/overview', authenticate, handle(async (req, res) => {
  res.json(await fleetOperatingLicenceOverview(req.uid!));
}));

/** Photo-quality advice. Not OCR, not an approval. */
renewalRouter.post('/quality-check', authenticate, sensitiveOperationLimiter, handle(async (req, res) => {
  const b = req.body ?? {};
  res.json(
    assessImageQuality({
      mime: String(b.mime ?? ''),
      width: Number(b.width),
      height: Number(b.height),
      bytes: Number(b.bytes),
      sharpness: b.sharpness === undefined ? undefined : Number(b.sharpness),
      brightness: b.brightness === undefined ? undefined : Number(b.brightness),
      fullyInFrame: typeof b.fullyInFrame === 'boolean' ? b.fullyInFrame : undefined,
      rotationDegrees: b.rotationDegrees === undefined ? undefined : Number(b.rotationDegrees),
    })
  );
}));

/** Mounted at /api/v1/admin/renewals — staff work queues. */
export const adminRenewalRouter = Router();
const reviewers = [...OPERATING_LICENCE_REVIEW_ROLES];

adminRenewalRouter.get('/operating-licence/queue', authenticate, requireRole(reviewers), handle(async (_req, res) => {
  res.json(await listOperatingLicenceQueue());
}));

adminRenewalRouter.get('/operating-licence/overview', authenticate, requireRole(reviewers), handle(async (req, res) => {
  res.json(await adminOperatingLicenceOverview({ ownerUid: req.query.ownerUid ? String(req.query.ownerUid) : undefined, status: req.query.status ? String(req.query.status) : undefined }));
}));

adminRenewalRouter.post('/operating-licence/:recordId/decision', authenticate, requireRole(reviewers), handle(async (req, res) => {
  res.json(await decideOperatingLicence(req.uid!, String(req.params.recordId), req.body ?? {}));
}));

adminRenewalRouter.get('/failed-reminders', authenticate, requireRole(reviewers), handle(async (_req, res) => {
  res.json({ reminders: await listFailedReminders() });
}));
