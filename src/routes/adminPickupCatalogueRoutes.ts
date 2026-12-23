import { Router, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { logAdminAction } from '../audit/auditLogger';
import {
  PickupCatalogueError,
  decidePickupPoint,
  listAdminPickupPoints,
  submitPickupPointProposal,
} from '../services/maps/verifiedPickupCatalogue';

export const PICKUP_CATALOGUE_ROLES = ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

function handle(fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) {
  return (req: AuthenticatedRequest, res: Response) => {
    fn(req, res).catch((error) => {
      if (error instanceof PickupCatalogueError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

export const adminPickupCatalogueRouter = Router();
adminPickupCatalogueRouter.use(authenticate, requireRole(PICKUP_CATALOGUE_ROLES));

adminPickupCatalogueRouter.get(
  '/',
  handle(async (req, res) => {
    const rows = await listAdminPickupPoints({
      name: typeof req.query.name === 'string' ? req.query.name : undefined,
      city: typeof req.query.city === 'string' ? req.query.city : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
    });
    void logAdminAction(String(req.user?.uid || 'unknown'), 'PICKUP_CATALOGUE_VIEW', 'verifiedPickupPoints', 'list', {
      returned: rows.length,
    });
    res.json({
      records: rows,
      verifiedCount: rows.filter((r) => r.verificationStatus === 'VERIFIED' && r.active).length,
      note: 'Only VERIFIED and active records may be shown to passengers as verified entrances. Catalogue mall gates remain UNVERIFIED.',
    });
  }),
);

adminPickupCatalogueRouter.post(
  '/proposals',
  handle(async (req, res) => {
    const record = await submitPickupPointProposal({
      submitterUid: String(req.uid || req.user?.uid || ''),
      locationName: String(req.body?.locationName || ''),
      locationType: String(req.body?.locationType || ''),
      entranceName: String(req.body?.entranceName || ''),
      latitude: Number(req.body?.latitude),
      longitude: Number(req.body?.longitude),
      fullAddress: typeof req.body?.fullAddress === 'string' ? req.body.fullAddress : undefined,
    });
    void logAdminAction(String(req.user?.uid || 'unknown'), 'PICKUP_CATALOGUE_PROPOSE', 'verifiedPickupPoints', record.id, {
      status: record.verificationStatus,
    });
    res.status(201).json({ record: { ...record, internalReviewNotes: undefined } });
  }),
);

adminPickupCatalogueRouter.post(
  '/:id/decide',
  handle(async (req, res) => {
    const decision = String(req.body?.decision || '').toUpperCase();
    if (!['VERIFIED', 'REJECTED', 'OUTDATED', 'DISABLED'].includes(decision)) {
      throw new PickupCatalogueError(400, 'INVALID_DECISION', 'decision must be VERIFIED, REJECTED, OUTDATED or DISABLED.');
    }
    const record = await decidePickupPoint({
      id: String(req.params.id || ''),
      reviewerUid: String(req.uid || req.user?.uid || ''),
      decision: decision as 'VERIFIED' | 'REJECTED' | 'OUTDATED' | 'DISABLED',
      evidenceReference: typeof req.body?.evidenceReference === 'string' ? req.body.evidenceReference : undefined,
      internalReviewNotes: typeof req.body?.internalReviewNotes === 'string' ? req.body.internalReviewNotes : undefined,
    });
    void logAdminAction(String(req.user?.uid || 'unknown'), 'PICKUP_CATALOGUE_DECIDE', 'verifiedPickupPoints', record.id, {
      decision,
    });
    res.json({ record });
  }),
);
