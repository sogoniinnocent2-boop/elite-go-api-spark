import { Router, Request, Response, NextFunction } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  getPreferences,
  putPreferences,
  postHeartbeat,
  getOnlineEligibility,
  postDailySafetyDeclaration,
  getOffers,
  getTripPassengerCard,
  getTripEarnings,
  getEarnings,
  getReferral,
  postAttributeReferral,
  getCampaigns,
  getPerformance,
  getDemand,
  getGoals,
  putGoals,
  getAnnouncements,
  postAnnouncementRead,
  postSupportCase,
  getSupportCases,
  getSafetyReportCategories,
  getTripHistory,
  getVehicleDocuments,
  postConfirmDocument,
  postEvaluateReferral,
  adminCreateCampaign,
  adminCreateAnnouncement,
  adminUpsertReferralRule,
  adminListCampaigns,
  adminListAnnouncements,
  adminListDocumentReviews,
  adminPostDocumentReview,
  adminGetDriverDocumentFile,
  adminPatchDriverDispatchEligibility,
  adminMarkReferralRewarded,
  postTripCall,
  postDriverPassengerRating,
} from '../controllers/driverPortalController';
import * as eliteSend from '../controllers/eliteSendController';
import * as eliteRides from '../controllers/driverJourneyController';
import * as bookingChat from '../controllers/bookingConversationController';
import * as vehicleChange from '../controllers/vehicleChangeController';
import { getDriverScheduleCentre } from '../controllers/tripController';
import {
  createDriverJourneySchema,
  journeyStatusSchema,
  updateDriverJourneySchema,
  verifyJourneyCodeSchema,
} from '../validation/schemas';

const router = Router();
const asDriver = requireDriver();
const portalAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'FINANCE_ADMIN']);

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

router.get('/preferences', authenticate, asDriver, getPreferences);
router.put('/preferences', authenticate, asDriver, putPreferences);
router.post('/heartbeat', authenticate, asDriver, postHeartbeat);
router.get('/online-eligibility', authenticate, asDriver, getOnlineEligibility);
router.get('/document-centre', authenticate, asDriver, async (req: any, res) => {
  try {
    const { getDriverDocumentCentre } = await import('../services/driverDocumentCentre');
    res.json(await getDriverDocumentCentre(String(req.uid || req.user?.uid || '')));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});
router.post('/daily-safety-declaration', authenticate, asDriver, postDailySafetyDeclaration);
router.get('/offers', authenticate, asDriver, getOffers);
router.get('/trips/:tripId/passenger-card', authenticate, asDriver, getTripPassengerCard);
router.get('/trips/:tripId/earnings', authenticate, asDriver, getTripEarnings);
router.post('/calls/trip', authenticate, asDriver, postTripCall);
router.get('/schedule-centre', authenticate, asDriver, getDriverScheduleCentre);
router.get('/earnings-dashboard', authenticate, asDriver, getEarnings);
router.get('/referral', authenticate, asDriver, getReferral);
router.post('/referral/attribute', authenticate, asDriver, postAttributeReferral);
router.post('/referral/evaluate', authenticate, asDriver, postEvaluateReferral);
router.get('/campaigns', authenticate, asDriver, getCampaigns);
router.get('/performance', authenticate, asDriver, getPerformance);
router.get('/demand', authenticate, asDriver, getDemand);
router.get('/goals', authenticate, asDriver, getGoals);
router.put('/goals', authenticate, asDriver, putGoals);
router.get('/announcements', authenticate, asDriver, getAnnouncements);
router.post('/announcements/:announcementId/read', authenticate, asDriver, postAnnouncementRead);
router.get('/support-cases', authenticate, asDriver, getSupportCases);
router.post('/support-cases', authenticate, asDriver, postSupportCase);
router.get('/safety-report-categories', authenticate, asDriver, getSafetyReportCategories);
router.get('/trip-history', authenticate, asDriver, getTripHistory);
router.post('/ratings', authenticate, asDriver, postDriverPassengerRating);
router.get('/vehicle-documents', authenticate, asDriver, getVehicleDocuments);
router.post('/vehicle-documents/confirm', authenticate, asDriver, postConfirmDocument);
router.get('/vehicle-change-requests', authenticate, asDriver, vehicleChange.getVehicleChangeRequests);
router.post('/vehicle-change-requests', authenticate, asDriver, vehicleChange.postVehicleChangeRequest);

// Elite Courier driver lifecycle (legacy elite-send paths retained)
router.get('/elite-courier/offers', authenticate, asDriver, eliteSend.listEliteSendOffers);
router.get('/elite-courier/active', authenticate, asDriver, eliteSend.listDriverActiveEliteSend);
router.get('/elite-send/offers', authenticate, asDriver, eliteSend.listEliteSendOffers);
router.get('/elite-send/active', authenticate, asDriver, eliteSend.listDriverActiveEliteSend);
router.post('/elite-send/:id/accept', authenticate, asDriver, eliteSend.acceptEliteSend);
router.post('/elite-send/:id/decline', authenticate, asDriver, eliteSend.declineEliteSend);
router.post('/elite-send/:id/arriving', authenticate, asDriver, eliteSend.arrivingEliteSend);
router.post('/elite-send/:id/verify-collection', authenticate, asDriver, eliteSend.verifyCollection);
router.post('/elite-send/:id/collected', authenticate, asDriver, eliteSend.collectedEliteSend);
router.post('/elite-send/:id/in-transit', authenticate, asDriver, eliteSend.inTransitEliteSend);
router.post('/elite-send/:id/arrived', authenticate, asDriver, eliteSend.arrivedEliteSend);
router.post('/elite-send/:id/verify-delivery', authenticate, asDriver, eliteSend.verifyDelivery);
router.post('/elite-send/:id/complete', authenticate, asDriver, eliteSend.completeEliteSend);
router.post('/elite-send/:id/fail', authenticate, asDriver, eliteSend.failEliteSend);
router.post('/elite-send/:id/returned', authenticate, asDriver, eliteSend.returnedEliteSend);
router.post('/elite-courier/:id/accept', authenticate, asDriver, eliteSend.acceptEliteSend);
router.post('/elite-courier/:id/decline', authenticate, asDriver, eliteSend.declineEliteSend);
router.post('/elite-courier/:id/arriving', authenticate, asDriver, eliteSend.arrivingEliteSend);
router.post('/elite-courier/:id/verify-collection', authenticate, asDriver, eliteSend.verifyCollection);
router.post('/elite-courier/:id/collected', authenticate, asDriver, eliteSend.collectedEliteSend);
router.post('/elite-courier/:id/in-transit', authenticate, asDriver, eliteSend.inTransitEliteSend);
router.post('/elite-courier/:id/arrived', authenticate, asDriver, eliteSend.arrivedEliteSend);
router.post('/elite-courier/:id/verify-delivery', authenticate, asDriver, eliteSend.verifyDelivery);
router.post('/elite-courier/:id/complete', authenticate, asDriver, eliteSend.completeEliteSend);
router.post('/elite-courier/:id/fail', authenticate, asDriver, eliteSend.failEliteSend);
router.post('/elite-courier/:id/returned', authenticate, asDriver, eliteSend.returnedEliteSend);
router.post('/elite-courier/:id/condition', authenticate, asDriver, eliteSend.recordConditionEliteSend);
router.post('/elite-courier/:id/evidence', authenticate, asDriver, eliteSend.attachEvidenceAsDriver);
router.post('/elite-send/:id/condition', authenticate, asDriver, eliteSend.recordConditionEliteSend);
router.post('/elite-send/:id/evidence', authenticate, asDriver, eliteSend.attachEvidenceAsDriver);

// Elite Rides — driver-published journeys
router.post(
  '/elite-rides/journeys',
  authenticate,
  asDriver,
  validateBody(createDriverJourneySchema),
  eliteRides.createJourney
);
router.get('/elite-rides/journeys', authenticate, asDriver, eliteRides.listMyJourneys);
router.get('/elite-rides/journeys/:id', authenticate, asDriver, eliteRides.getJourney);
router.post(
  '/elite-rides/journeys/:id/status',
  authenticate,
  asDriver,
  validateBody(journeyStatusSchema),
  eliteRides.updateJourneyStatus
);
router.patch(
  '/elite-rides/journeys/:id',
  authenticate,
  asDriver,
  validateBody(updateDriverJourneySchema),
  eliteRides.updateJourneyDetails
);
// POST alias — Android HttpURLConnection often cannot send PATCH.
router.post(
  '/elite-rides/journeys/:id/update',
  authenticate,
  asDriver,
  validateBody(updateDriverJourneySchema),
  eliteRides.updateJourneyDetails
);
router.post('/elite-rides/journeys/:id/reconfirm', authenticate, asDriver, eliteRides.reconfirmJourney);
router.post('/elite-rides/journeys/:id/duplicate', authenticate, asDriver, eliteRides.duplicateJourney);
router.get('/elite-rides/bookings', authenticate, asDriver, eliteRides.listDriverBookings);
router.get('/elite-rides/bookings/:id', authenticate, asDriver, eliteRides.getDriverBooking);
router.post('/elite-rides/bookings/:id/accept', authenticate, asDriver, eliteRides.acceptSeat);
router.post('/elite-rides/bookings/:id/reject', authenticate, asDriver, eliteRides.rejectSeat);
router.post(
  '/elite-rides/bookings/:id/approve-deviation',
  authenticate,
  asDriver,
  eliteRides.approveDeviation
);
router.post(
  '/elite-rides/bookings/:id/verify-pickup',
  authenticate,
  asDriver,
  validateBody(verifyJourneyCodeSchema),
  eliteRides.verifyPickup
);
router.post(
  '/elite-rides/bookings/:id/verify-dropoff',
  authenticate,
  asDriver,
  validateBody(verifyJourneyCodeSchema),
  eliteRides.verifyDropoff
);

router.get('/admin/campaigns', authenticate, portalAdmin, adminListCampaigns);
router.post('/admin/campaigns', authenticate, portalAdmin, adminCreateCampaign);
router.get('/admin/announcements', authenticate, portalAdmin, adminListAnnouncements);
router.post('/admin/announcements', authenticate, portalAdmin, adminCreateAnnouncement);
router.post('/admin/referral-rules', authenticate, portalAdmin, adminUpsertReferralRule);
router.get('/admin/document-reviews', authenticate, portalAdmin, adminListDocumentReviews);
router.post(
  '/admin/document-reviews/:driverUid',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  adminPostDocumentReview
);
router.get(
  '/admin/document-reviews/:driverUid/file',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']),
  adminGetDriverDocumentFile
);
router.patch(
  '/admin/drivers/:driverUid/dispatch-eligibility',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  adminPatchDriverDispatchEligibility
);
router.post('/admin/referral-rewards/mark', authenticate, portalAdmin, adminMarkReferralRewarded);
router.get(
  '/admin/vehicle-change-requests',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  vehicleChange.adminGetVehicleChangeRequests
);
router.post(
  '/admin/vehicle-change-requests/:requestId/decide',
  authenticate,
  requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']),
  vehicleChange.adminPostVehicleChangeDecision
);

// Booking-scoped chat + passenger connection profile
router.post('/conversations/open', authenticate, asDriver, bookingChat.openConversation);
router.get('/conversations/:conversationId/messages', authenticate, asDriver, bookingChat.listConversationMessages);
router.post('/conversations/:conversationId/messages', authenticate, asDriver, bookingChat.postConversationMessage);
router.post('/conversations/:conversationId/read', authenticate, asDriver, bookingChat.markConversationRead);
router.get('/connection/passenger-card', authenticate, asDriver, bookingChat.passengerCard);

export default router;

