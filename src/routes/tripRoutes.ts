import { Router, Request, Response, NextFunction } from 'express';
import {
  generateTripShareToken,
  revokeTripShareToken,
  getPassengerTripShares,
  resolveTripShare,
  verifyPickupPin,
  verifyPickupQr,
  issuePickupQrCredential,
  createTrip,
  acceptTrip,
  declineTrip,
  markArrived,
  confirmDriverArrival,
  completeTrip,
  cancelTrip,
  expireTrip,
  getTripWaiting,
  tipTrip,
  confirmTip,
  confirmCashFare,
  changePickup,
  editTrip,
  resolveTripEdit,
  proposeFare,
  increaseFare,
  getTrip,
  tripReceipt,
  consentSolo,
  setBackup,
  promoteBackup,
  publishDriverLocation,
  postTripMessage,
  markTripMessagesRead,
  tripQuickMessages,
  reportTripChatMessage,
  tripChatAccess
} from '../controllers/tripController';
import { authenticate } from '../middleware/auth';
import { requirePassenger, requireDriver } from '../middleware/roles';
import {
  sensitiveOperationLimiter,
  publicResolverLimiter,
  driverLocationLimiter
} from '../middleware/rateLimiter';
import {
  generateTripShareSchema,
  verifyPinSchema,
  verifyQrSchema,
  createTripSchema,
  cancelTripSchema,
  tipTripSchema,
  changePickupSchema,
  tripEditRequestSchema,
  tripEditDecisionSchema,
  tripFareProposalSchema,
  tripFareIncreaseSchema,
} from '../validation/schemas';

const router = Router();

function validateBody(schema: any) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      console.error('[createTrip validation]', JSON.stringify(result.error.errors));
      res.status(400).json({
        error: `Validation error: ${result.error.errors.map((e: any) => `${(e.path || []).join('.')}: ${e.message}`).join('; ')}`,
        details: result.error.errors
      });
      return;
    }
    req.body = result.data;
    next();
  };
}

router.post(
  '/',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(createTripSchema),
  createTrip
);
// The passenger's share list must be registered before `/:tripId`, or "share" is read as a trip id (Mission 8 defect).
router.get('/share', authenticate, getPassengerTripShares);
router.get('/:tripId/waiting', authenticate, getTripWaiting);
router.get('/:tripId/receipt', authenticate, tripReceipt);
// Register after /waiting and /receipt so those paths are not captured by :tripId.
router.get('/:tripId', authenticate, getTrip);
router.post(
  '/:tripId/tip',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(tipTripSchema),
  tipTrip
);
router.post(
  '/:tripId/tip/confirm',
  authenticate,
  requireDriver(),
  sensitiveOperationLimiter,
  confirmTip
);
router.post('/:tripId/cash/confirm', authenticate, requireDriver(), sensitiveOperationLimiter, confirmCashFare);
router.post(
  '/:tripId/pickup',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(changePickupSchema),
  changePickup
);
router.post(
  '/:tripId/edit',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(tripEditRequestSchema),
  editTrip
);
router.post(
  '/:tripId/edit/resolve',
  authenticate,
  requireDriver(),
  sensitiveOperationLimiter,
  validateBody(tripEditDecisionSchema),
  resolveTripEdit
);
router.post(
  '/:tripId/fare-proposal',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(tripFareProposalSchema),
  proposeFare
);
router.post(
  '/:tripId/fare-increase',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  validateBody(tripFareIncreaseSchema),
  increaseFare
);
router.post('/:tripId/accept', authenticate, requireDriver(), sensitiveOperationLimiter, acceptTrip);
router.post('/:tripId/decline', authenticate, requireDriver(), sensitiveOperationLimiter, declineTrip);
router.post('/:tripId/arrive', authenticate, requireDriver(), sensitiveOperationLimiter, markArrived);
router.post(
  '/:tripId/confirm-arrival',
  authenticate,
  requirePassenger(),
  sensitiveOperationLimiter,
  confirmDriverArrival
);
router.get('/:tripId/quick-messages', authenticate, tripQuickMessages);
router.get('/:tripId/chat-access', authenticate, tripChatAccess);
router.post('/:tripId/messages', authenticate, sensitiveOperationLimiter, postTripMessage);
router.post('/:tripId/messages/read', authenticate, markTripMessagesRead);
router.post(
  '/:tripId/messages/:messageId/report',
  authenticate,
  sensitiveOperationLimiter,
  reportTripChatMessage
);
router.post(
  '/:tripId/driver-location',
  authenticate,
  requireDriver(),
  driverLocationLimiter,
  publishDriverLocation
);
router.post('/:tripId/complete', authenticate, requireDriver(), sensitiveOperationLimiter, completeTrip);
router.post('/:tripId/cancel', authenticate, sensitiveOperationLimiter, validateBody(cancelTripSchema), cancelTrip);
router.post('/:tripId/share/consent-solo', authenticate, requirePassenger(), sensitiveOperationLimiter, consentSolo);
router.post('/:tripId/backup', authenticate, requireDriver(), sensitiveOperationLimiter, setBackup);
router.post('/:tripId/backup/promote', authenticate, requireDriver(), sensitiveOperationLimiter, promoteBackup);
router.post('/:tripId/expire', authenticate, expireTrip);

router.post('/share', authenticate, sensitiveOperationLimiter, validateBody(generateTripShareSchema), generateTripShareToken);
router.delete('/share/:shareId', authenticate, revokeTripShareToken);
router.get('/share/resolve/:token', publicResolverLimiter, resolveTripShare);
router.get('/share/resolve', publicResolverLimiter, resolveTripShare);
router.post('/verify-pin', authenticate, sensitiveOperationLimiter, validateBody(verifyPinSchema), verifyPickupPin);
// QR pickup verification: second method, same boarding result as the PIN.
router.post('/verify-qr', authenticate, sensitiveOperationLimiter, validateBody(verifyQrSchema), verifyPickupQr);
router.post('/:tripId/pickup-qr', authenticate, requirePassenger(), sensitiveOperationLimiter, issuePickupQrCredential);

export default router;
