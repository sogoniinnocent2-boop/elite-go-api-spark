import { Router, Request, Response, NextFunction } from 'express';
import { authenticate } from '../middleware/auth';
import { requirePassenger } from '../middleware/roles';
import { sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { fareQuoteSchema, acceptJourneyPriceSchema, eliteSendEditRequestSchema } from '../validation/schemas';
import * as c from '../controllers/passengerPortalController';
import * as eliteSend from '../controllers/eliteSendController';
import * as eliteRides from '../controllers/driverJourneyController';
import * as bookingChat from '../controllers/bookingConversationController';
import * as elitePay from '../controllers/elitePayController';
import { requestSeatBookingSchema } from '../validation/schemas';
import { getPassengerScheduleCentre, consentSolo, passengerReady } from '../controllers/tripController';

const router = Router();

function validateBody(schema: any) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({ error: 'Validation error', details: result.error.issues });
      return;
    }
    req.body = result.data;
    next();
  };
}

const authPassenger = [authenticate, requirePassenger()];

router.get('/providers', ...authPassenger, c.providers);
router.get('/nearby-drivers', ...authPassenger, c.nearbyDrivers);
router.post(
  '/fare-quote',
  ...authPassenger,
  sensitiveOperationLimiter,
  validateBody(fareQuoteSchema),
  c.fareQuote
);
router.get('/elite-pay/wallet', ...authPassenger, elitePay.getWallet);
router.get('/elite-pay/transactions', ...authPassenger, elitePay.getTransactions);
router.post('/elite-pay/top-ups', ...authPassenger, sensitiveOperationLimiter, elitePay.createTopUp);
router.get('/trips', ...authPassenger, c.listTrips);
router.get('/trips/:tripId/driver-card', ...authPassenger, c.driverCard);
router.get('/trips/:tripId/driver-media', ...authPassenger, c.driverMedia);
router.get('/trips/:tripId/pin', ...authPassenger, c.pinCentre);
router.get('/cancel-reasons', ...authPassenger, c.cancelReasons);
router.post('/emergency-contacts/:contactId/verify/start', ...authPassenger, sensitiveOperationLimiter, c.verifyContactStart);
router.post('/emergency-contacts/:contactId/verify/confirm', ...authPassenger, sensitiveOperationLimiter, c.verifyContactConfirm);
router.post('/calls/masked', ...authPassenger, sensitiveOperationLimiter, c.maskedCall);
router.post('/safety/check-in', ...authPassenger, sensitiveOperationLimiter, c.safetyCheckIn);
router.get('/rewards', ...authPassenger, c.rewards);
router.get('/membership', ...authPassenger, c.membership);
router.get('/promotions', ...authPassenger, c.promotions);
router.get('/promotions/account', ...authPassenger, c.accountPromotions);
router.post('/promotions/codes', ...authPassenger, sensitiveOperationLimiter, c.savePromoCode);
router.delete('/promotions/codes/:promotionId', ...authPassenger, sensitiveOperationLimiter, c.removeSavedPromoCode);
router.post('/vouchers/validate', ...authPassenger, sensitiveOperationLimiter, c.validateVoucher);
router.post('/ratings', ...authPassenger, sensitiveOperationLimiter, c.rateTrip);
router.get('/insights', ...authPassenger, c.insights);
router.get('/preferences', ...authPassenger, c.getPreferences);
router.put('/preferences', ...authPassenger, c.putPreferences);
router.post('/support/cases', ...authPassenger, sensitiveOperationLimiter, c.createSupport);
router.get('/support/cases', ...authPassenger, c.listSupport);
router.post('/support/cases/:caseId/follow-up', ...authPassenger, sensitiveOperationLimiter, c.followUpSupport);
router.get('/support/safety-categories', ...authPassenger, c.listSafetyCategories);
router.post('/vehicle-defects', ...authPassenger, sensitiveOperationLimiter, c.reportVehicleDefect);
router.post('/assistant', ...authPassenger, sensitiveOperationLimiter, c.assistant);
router.get('/suggestions', ...authPassenger, c.suggestions);
router.post('/pickup-intelligence', ...authPassenger, c.pickupIntelligence);
router.post('/profile-photo', ...authPassenger, sensitiveOperationLimiter, c.profilePhoto);

// Elite Courier (legacy path elite-send kept for compatibility)
router.post('/elite-send', ...authPassenger, sensitiveOperationLimiter, eliteSend.createEliteSend);
router.get('/elite-send', ...authPassenger, eliteSend.listMyEliteSend);
router.get('/elite-send/:id', ...authPassenger, eliteSend.getMyEliteSend);
router.post('/elite-send/:id/cancel', ...authPassenger, sensitiveOperationLimiter, eliteSend.cancelMyEliteSend);
router.post(
  '/elite-send/:id/edit',
  ...authPassenger,
  sensitiveOperationLimiter,
  validateBody(eliteSendEditRequestSchema),
  eliteSend.editMyEliteSend
);
router.post('/elite-send/:id/return', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestReturnEliteSend);
router.post('/elite-courier', ...authPassenger, sensitiveOperationLimiter, eliteSend.createEliteSend);
router.get('/elite-courier', ...authPassenger, eliteSend.listMyEliteSend);
router.get('/elite-courier/:id', ...authPassenger, eliteSend.getMyEliteSend);
router.post('/elite-courier/:id/cancel', ...authPassenger, sensitiveOperationLimiter, eliteSend.cancelMyEliteSend);
router.post(
  '/elite-courier/:id/edit',
  ...authPassenger,
  sensitiveOperationLimiter,
  validateBody(eliteSendEditRequestSchema),
  eliteSend.editMyEliteSend
);
router.post('/elite-courier/:id/return', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestReturnEliteSend);
router.post('/elite-courier/:id/redeliver', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestRedeliveryEliteSend);
router.post('/elite-courier/:id/refund', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestRefundEliteSend);
router.post('/elite-courier/:id/evidence', ...authPassenger, sensitiveOperationLimiter, eliteSend.attachEvidenceAsPassenger);
router.post('/elite-send/:id/redeliver', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestRedeliveryEliteSend);
router.post('/elite-send/:id/refund', ...authPassenger, sensitiveOperationLimiter, eliteSend.requestRefundEliteSend);
router.post('/elite-send/:id/evidence', ...authPassenger, sensitiveOperationLimiter, eliteSend.attachEvidenceAsPassenger);

// Elite Rides — passenger search & seat booking
router.get('/elite-rides/search', ...authPassenger, eliteRides.searchJourneys);
router.get('/elite-rides/journeys/:id', ...authPassenger, eliteRides.getJourney);
router.post(
  '/elite-rides/journeys/:id/waitlist',
  ...authPassenger,
  sensitiveOperationLimiter,
  eliteRides.joinWaitlist
);
router.post(
  '/elite-rides/bookings',
  ...authPassenger,
  sensitiveOperationLimiter,
  validateBody(requestSeatBookingSchema),
  eliteRides.requestSeat
);
router.get('/elite-rides/bookings', ...authPassenger, eliteRides.listPassengerBookings);
router.get('/elite-rides/bookings/:id', ...authPassenger, eliteRides.getPassengerBooking);
router.get(
  '/elite-rides/bookings/:bookingId/driver-card',
  ...authPassenger,
  bookingChat.eliteRequestDriverCard
);
router.post(
  '/elite-rides/bookings/:id/cancel',
  ...authPassenger,
  sensitiveOperationLimiter,
  eliteRides.cancelPassengerSeat
);
router.post(
  '/elite-rides/bookings/:id/accept-price',
  ...authPassenger,
  sensitiveOperationLimiter,
  validateBody(acceptJourneyPriceSchema),
  eliteRides.acceptPriceIncrease
);

router.get('/schedule-centre', ...authPassenger, getPassengerScheduleCentre);
router.post(
  '/trips/:tripId/share/consent-solo',
  ...authPassenger,
  sensitiveOperationLimiter,
  consentSolo
);
router.post(
  '/trips/:tripId/ready',
  ...authPassenger,
  sensitiveOperationLimiter,
  passengerReady
);

// Booking-scoped chat (multi-service fabric — not Ride Now trip messages)
router.post('/conversations/open', ...authPassenger, sensitiveOperationLimiter, bookingChat.openConversation);
router.get('/conversations/:conversationId/messages', ...authPassenger, bookingChat.listConversationMessages);
router.post('/conversations/:conversationId/messages', ...authPassenger, sensitiveOperationLimiter, bookingChat.postConversationMessage);
router.post('/conversations/:conversationId/read', ...authPassenger, bookingChat.markConversationRead);

export default router;
