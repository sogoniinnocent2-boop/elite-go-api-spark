import { decideRenewalHandler, listRenewalsHandler } from '../controllers/documentRenewalController';
import { db } from '../config/firebase';
import { CursorError, pageMeta, parsePageRequest, readPage } from '../services/adminPagination';
import { tripDisplayReference } from '../services/tripReference';
import { Router, Request, Response, NextFunction } from 'express';
import {
  approveDriverApplication,
  rejectDriverApplication,
  updateDriverAccountStatus,
  updatePassengerStatus,
  listAdminStaff,
  inviteStaff,
  activateStaff,
  suspendStaff,
  assignStaffRole,
  setStaffPermissions,
  updateSupportCaseStatus,
  sendBroadcastNotification,
  cleanupAccounts,
  getAdminSession,
  getAdminOverview,
  getAdminTrips,
  getAdminLiveOps,
  getAdminPassengers,
  getAdminPassengerDetails,
  getAdminAnalytics,
  getAdminDrivers,
  listFounderVaultHandler,
  createFounderVaultHandler,
  updateFounderVaultHandler,
  deleteFounderVaultHandler,
  listAdminNotificationLogs
} from '../controllers/adminController';
import {
  listPassengerSupportCases,
  listPassengerSosIncidents,
  listAdminSafetyIncidents,
  listPassengerRatings,
  listPassengerPromotions,
  createPassengerPromotion,
  patchPassengerPromotion,
  getPassengerRewardsWallet
} from '../controllers/passengerAdminController';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import {
  rejectDriverSchema,
  updateDriverAccountStatusSchema,
  updatePassengerStatusSchema,
  updateSupportCaseStatusSchema,
  broadcastNotificationSchema
} from '../validation/schemas';
import {
  checkDriverApprovalGateHandler,
  decideEliteScanHandler,
  getEliteScanConfigHandler,
  getEliteScanHandler,
  listEliteScansHandler,
  migrateLegacyEliteScanHandler,
} from '../controllers/eliteScanController';
import {
  clearVehicleComplianceOverrideHandler,
  getVehicleComplianceHandler,
  listVehicleComplianceHandler,
  setDriverDocumentRequirementsHandler,
  setVehicleComplianceOverrideHandler,
} from '../controllers/vehicleComplianceController';
import {
  adminEliteSendOverview,
  adminListEliteSend,
  confirmRefundEliteSend,
} from '../controllers/eliteSendController';
import {
  adminJourneys,
  adminBookings,
  runMaintenance,
} from '../controllers/driverJourneyController';
import {
  getAdminScheduleCommand,
  getAdminBookingLifecycleQueues,
  getJourneyGuardAlerts,
  postJourneyGuardScan,
  promoteBackup,
} from '../controllers/tripController';
import {
  shieldAppealsHandler,
  shieldDecideFindingHandler,
  shieldDocumentsHandler,
  shieldFindingsHandler,
  shieldOverviewHandler,
  shieldRiskScanHandler,
  fraudAlertsHandler,
  fraudScanHandler,
  shieldTrustPassportHandler,
} from '../controllers/eliteShieldController';
import {
  adminDecideIdentityChallengeHandler,
  adminIdentityChallengeEvidenceHandler,
  adminListIdentityChallengeAppealsHandler,
  adminListIdentityChallengesHandler,
} from '../controllers/identityChallengeController';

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

router.get('/session', authenticate, getAdminSession);
router.get(
  '/overview',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT', 'FINANCE_ADMIN', 'MARKETING_ADMIN']),
  getAdminOverview
);
router.get(
  '/trips',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT', 'FINANCE_ADMIN']),
  getAdminTrips
);
router.get(
  '/live-ops',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT']),
  getAdminLiveOps
);
router.get(
  '/passengers',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT']),
  getAdminPassengers
);
router.get(
  '/passengers/:passengerUid/details',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT']),
  getAdminPassengerDetails
);
router.get(
  '/analytics',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT', 'FINANCE_ADMIN', 'MARKETING_ADMIN']),
  getAdminAnalytics
);
router.get(
  '/drivers',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'SAFETY_OFFICER', 'SUPPORT_AGENT']),
  getAdminDrivers
);
router.get('/founder-vault', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), listFounderVaultHandler);
router.post('/founder-vault', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), createFounderVaultHandler);
router.put('/founder-vault/:id', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), updateFounderVaultHandler);
router.delete('/founder-vault/:id', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), deleteFounderVaultHandler);
router.get(
  '/notification-logs',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER', 'MARKETING_ADMIN', 'SUPPORT_AGENT']),
  listAdminNotificationLogs
);
router.post('/cleanup-accounts', authenticate, requireRole(['SUPER_ADMIN']), cleanupAccounts);
router.post('/drivers/:driverUid/approve', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']), approveDriverApplication);
router.post('/drivers/:driverUid/reject', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']), validateBody(rejectDriverSchema), rejectDriverApplication);
router.patch(
  '/drivers/:driverUid/account-status',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  validateBody(updateDriverAccountStatusSchema),
  updateDriverAccountStatus
);

router.get('/elite-scan/config', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']), getEliteScanConfigHandler);
router.post('/elite-scan/migrate-legacy', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']), migrateLegacyEliteScanHandler);
router.get('/elite-scan', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']), listEliteScansHandler);
router.get('/elite-scan/:scanId', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']), getEliteScanHandler);
router.post('/elite-scan/:scanId/decide', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']), decideEliteScanHandler);

router.get(
  '/vehicle-compliance',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  listVehicleComplianceHandler
);
router.get(
  '/vehicle-compliance/:driverUid',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  getVehicleComplianceHandler
);
router.post(
  '/vehicle-compliance/:driverUid/override',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  setVehicleComplianceOverrideHandler
);
router.delete(
  '/vehicle-compliance/:driverUid/override',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  clearVehicleComplianceOverrideHandler
);
router.patch(
  '/vehicle-compliance/:driverUid/document-requirements',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  setDriverDocumentRequirementsHandler
);
router.get(
  '/vehicle-defects',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  async (req, res) => {
    try {
      const { listVehicleDefectReports } = await import('../services/vehicleDefectReportService');
      const reports = await listVehicleDefectReports({
        status: req.query.status ? String(req.query.status) : undefined,
        driverUid: req.query.driverUid ? String(req.query.driverUid) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      });
      res.status(200).json({ reports });
    } catch (e: any) {
      res.status(e?.status || 500).json({ error: e?.message || 'Failed to list vehicle defects.' });
    }
  }
);
router.get('/drivers/:driverUid/approval-gate', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']), checkDriverApprovalGateHandler);
router.patch('/passengers/:passengerUid/status', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']), validateBody(updatePassengerStatusSchema), updatePassengerStatus);
router.get('/staff', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FOUNDER']), listAdminStaff);
router.post('/staff/invite', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), inviteStaff);
router.post('/staff/:uid/activate', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), activateStaff);
router.post('/staff/:uid/suspend', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), suspendStaff);
router.patch('/staff/:uid/role', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), assignStaffRole);
router.patch('/staff/:uid/permissions', authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER']), setStaffPermissions);
router.patch('/support-cases/:caseId/status', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER', 'SUPPORT_AGENT']), validateBody(updateSupportCaseStatusSchema), updateSupportCaseStatus);
router.post('/notifications/broadcast', authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'MARKETING_ADMIN']), validateBody(broadcastNotificationSchema), sendBroadcastNotification);

/** Passenger ops (30-feature programme) — admin list/CRUD surfaces */
const passengerOpsRoles = [
  'SUPER_ADMIN',
  'OPERATIONS_ADMIN',
  'SAFETY_OFFICER',
  'SUPPORT_AGENT',
  'MARKETING_ADMIN',
] as const;
const passengerOpsAuth = [authenticate, requireRole([...passengerOpsRoles])];
const passengerPromoAuth = [
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'MARKETING_ADMIN']),
];

router.get('/passenger-support-cases', ...passengerOpsAuth, listPassengerSupportCases);
/** SOS lists are ops/safety/support only. Marketing must not read incident records. */
const passengerSosAuth = [
  authenticate,
  requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER', 'SUPPORT_AGENT']),
];
router.get('/passenger-sos-incidents', ...passengerSosAuth, listPassengerSosIncidents);
/** Full safety_incidents desk — Admin SDK only (do not client-list under Firestore L761). */
router.get('/safety-incidents', ...passengerSosAuth, listAdminSafetyIncidents);
router.get('/passenger-ratings', ...passengerOpsAuth, listPassengerRatings);
router.get('/passenger-promotions', ...passengerOpsAuth, listPassengerPromotions);
router.post('/passenger-promotions', ...passengerPromoAuth, createPassengerPromotion);
router.patch('/passenger-promotions/:promoId', ...passengerPromoAuth, patchPassengerPromotion);
router.get('/passenger-rewards/:uid', ...passengerOpsAuth, getPassengerRewardsWallet);

router.get(
  '/elite-send/overview',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminEliteSendOverview
);
router.get(
  '/elite-send',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminListEliteSend
);
router.get(
  '/elite-courier/overview',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminEliteSendOverview
);
router.get(
  '/elite-courier',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminListEliteSend
);
/** Founder/ops financial confirm only — staff list access does not imply refund confirm. */
router.post(
  '/elite-courier/:id/refund/confirm',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  confirmRefundEliteSend
);
router.get(
  '/elite-rides/journeys',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminJourneys
);
router.get(
  '/elite-rides/bookings',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  adminBookings
);
router.post(
  '/elite-rides/maintenance',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  runMaintenance
);

async function interveneTrip(req: Request, res: Response): Promise<void> {
  const adminUid = (req as Request & { uid?: string }).uid || '';
  const tripId = String(req.params.tripId || '');
  const action = String(req.body?.action || 'NOTE').toUpperCase();
  const note = String(req.body?.note || '').slice(0, 500);
  if (!['NOTE', 'CANCEL'].includes(action)) {
    res.status(400).json({ error: 'action must be NOTE or CANCEL' });
    return;
  }
  const ref = db.collection('trips').doc(tripId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Trip not found' });
    return;
  }
  const data = snap.data() || {};
  if (action === 'CANCEL') {
    if (!['REQUESTED', 'ACCEPTED', 'ARRIVED'].includes(String(data.status))) {
      res.status(409).json({ error: `Cannot admin-cancel status ${data.status}` });
      return;
    }
    await ref.set(
      {
        status: 'CANCELLED',
        cancelledByRole: 'ADMIN',
        cancelledByUid: adminUid,
        adminCancelNote: note,
        cancelledAt: Date.now(),
        updatedAt: Date.now(),
      },
      { merge: true }
    );
    const { revokeTravellerContact } = await import('../services/travellerContactService');
    await revokeTravellerContact(tripId, 'ADMIN_CANCEL');
    await import('../services/pickupReminderService')
      .then((m) => m.cancelPickupRemindersForTrip(tripId))
      .catch(() => {});
    await import('../services/elitePay/elitePayService')
      .then((m) => m.releaseEliteHoldForTrip(tripId, 'TRIP_CANCELLED_BY_ADMIN'))
      .catch((err) => console.error(`[ElitePay] Hold release failed for admin-cancelled trip ${tripId}:`, err));
  }
  await db.collection('admin_audit_logs').add({
    action: action === 'CANCEL' ? 'TRIP_ADMIN_CANCEL' : 'TRIP_ADMIN_NOTE',
    tripId,
    adminUid,
    note,
    previousStatus: data.status || null,
    createdAt: Date.now(),
  });
  res.json({
    ok: true,
    tripId,
    action,
    emergencyServicesContacted: false,
    message:
      action === 'CANCEL'
        ? 'Trip cancelled by admin and audited. Emergency services were not contacted.'
        : 'Investigation note stored. No passenger or driver state was changed.',
  });
}

router.post(
  '/trips/:tripId/intervention',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  interveneTrip
);

router.get(
  '/schedule-command',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  getAdminScheduleCommand
);
router.get(
  '/booking-lifecycle-queues',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT', 'SAFETY_OFFICER']),
  getAdminBookingLifecycleQueues
);
router.get(
  '/journey-guard/alerts',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'SUPPORT_AGENT']),
  getJourneyGuardAlerts
);
router.post(
  '/journey-guard/scan',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN']),
  postJourneyGuardScan
);
router.post(
  '/trips/:tripId/backup/promote',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  promoteBackup
);

/** Elite Shield — Trust & Safety Command Centre (API-authoritative). */
const shieldRoles = ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'] as const;
const shieldAuth = [authenticate, requireRole([...shieldRoles])];
const shieldFounderScan = [authenticate, requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN'])];

router.get('/elite-shield/overview', ...shieldAuth, shieldOverviewHandler);
router.get('/elite-shield/findings', ...shieldAuth, shieldFindingsHandler);
router.post('/elite-shield/findings/:findingId/decide', ...shieldAuth, shieldDecideFindingHandler);
router.post('/elite-shield/risk-scan', ...shieldFounderScan, shieldRiskScanHandler);
const renewalReviewers = [authenticate, requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'])];
router.get('/document-renewals', ...renewalReviewers, listRenewalsHandler);
router.post('/document-renewals/:submissionId/decide', ...renewalReviewers, decideRenewalHandler);
router.get('/elite-shield/fraud-alerts', ...shieldAuth, fraudAlertsHandler);
router.post('/elite-shield/fraud-scan', ...shieldFounderScan, fraudScanHandler);
router.get('/elite-shield/documents', ...shieldAuth, shieldDocumentsHandler);
router.get('/elite-shield/appeals', ...shieldAuth, shieldAppealsHandler);
router.get('/elite-shield/trust/:uid', ...shieldAuth, shieldTrustPassportHandler);
router.get('/elite-shield/identity-challenges', ...shieldAuth, adminListIdentityChallengesHandler);
router.get(
  '/elite-shield/identity-challenges/:challengeId/evidence',
  ...shieldAuth,
  adminIdentityChallengeEvidenceHandler
);
router.post(
  '/elite-shield/identity-challenges/:challengeId/decide',
  ...shieldAuth,
  adminDecideIdentityChallengeHandler
);
router.get(
  '/elite-shield/identity-challenge-appeals',
  ...shieldAuth,
  adminListIdentityChallengeAppealsHandler
);

const arrivalReviewRoles = ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'] as const;

router.get(
  '/arrival-reviews',
  authenticate,
  requireRole([...arrivalReviewRoles]),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      const snap = await db.collection('tripArrivalReviews').orderBy('createdAt', 'desc').limit(60).get();
      const filtered = snap.docs.filter((doc) => {
        if (!statusFilter) return true;
        return String(doc.data()?.status || '').toUpperCase() === statusFilter;
      });
      const reviews = await Promise.all(
        filtered.map(async (doc) => {
          const d = doc.data() || {};
          const tripSnap = await db.collection('trips').doc(doc.id).get().catch(() => null);
          const tripData = tripSnap?.data() || {};
          return {
            tripId: doc.id,
            bookingReference: tripDisplayReference(tripData.bookingReference, doc.id),
            tripStatus: tripData.status || null,
            ...d,
          };
        })
      );
      res.json({ reviews });
    } catch (err) {
      console.error('[AdminArrivalReviews] list error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Failed to load arrival reviews.' });
    }
  }
);

router.post(
  '/arrival-reviews/:tripId/resolve',
  authenticate,
  requireRole([...arrivalReviewRoles]),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const tripId = String(req.params.tripId || '').trim();
      if (!tripId) {
        res.status(400).json({ error: 'tripId is required.' });
        return;
      }
      const ref = db.collection('tripArrivalReviews').doc(tripId);
      const snap = await ref.get();
      if (!snap.exists) {
        res.status(404).json({ error: 'Arrival review not found.' });
        return;
      }
      const adminUid = (req as Request & { uid?: string }).uid || 'unknown';
      const resolution = String(req.body?.resolution || 'REVIEWED').toUpperCase();
      const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
      const now = Date.now();
      await ref.set(
        {
          status: 'RESOLVED',
          resolution,
          resolutionNote: note || null,
          resolvedBy: adminUid,
          resolvedAt: now,
          updatedAt: now,
        },
        { merge: true }
      );
      await db.collection('admin_audit_logs').add({
        action: 'ARRIVAL_REVIEW_RESOLVED',
        tripId,
        adminUid,
        resolution,
        note: note || null,
        createdAt: now,
      });
      res.json({ ok: true, tripId, status: 'RESOLVED', resolution, resolvedAt: now });
    } catch (err) {
      console.error('[AdminArrivalReviews] resolve error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Failed to resolve arrival review.' });
    }
  }
);

/** M32 — Pickup reminder delivery monitoring (no OTP/secrets). */
router.get(
  '/pickup-reminders',
  authenticate,
  requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN']),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const tripId = typeof req.query.tripId === 'string' ? req.query.tripId.trim() : '';
      const pageReq = parsePageRequest(req.query, { limit: 50, max: 100 });
      const base = db.collection('pickupReminderDeliveries');
      // Cursor-paged (newest claim first when browsing; id order for one trip) so older deliveries are reachable.
      const snap = tripId
        ? await readPage(base.where('tripId', '==', tripId), pageReq)
        : await readPage(base, pageReq, { orderField: 'claimedAt', direction: 'desc' });
      const items = snap.docs.map((d) => {
        const data = d.data() || {};
        return {
          deliveryId: d.id,
          tripId: data.tripId || null,
          audience: data.audience || null,
          offsetKey: data.offsetKey || null,
          uid: data.uid || null,
          claimedAt: data.claimedAt || null,
          status: data.status || 'CLAIMED',
          cancelledAt: data.cancelledAt || null,
        };
      });
      res.json({
        items,
        count: items.length,
        ...pageMeta(snap),
        note: 'Deliveries are claim records. Actual FCM/inbox status lives in notificationLogs under SCHEDULED_RIDE_REMINDER.',
      });
    } catch (err) {
      console.error('[AdminPickupReminders] list error:', err instanceof Error ? err.message : err);
      if (err instanceof CursorError) {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load pickup reminder deliveries.' });
    }
  }
);

export default router;
