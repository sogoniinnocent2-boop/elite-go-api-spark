import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  postFounderMessage,
  getFounderMessages,
  getFounderMessage,
  postFounderReopen,
  postFounderDriverReply,
  getAutoAccept,
  putAutoAccept,
  postReserve,
  postReleaseReserve,
  getReservation,
  postPromoteReservation,
  getDestMode,
  putDestMode,
  getReturnTrips,
  getVerificationStudio,
  postVerificationSlot,
  postDispute,
  getDisputes,
  getSafeStop,
  adminFounderList,
  adminFounderGet,
  adminFounderReply,
  adminFounderPatch,
  adminFounderEscalate,
  adminFounderMetrics,
  adminExcellenceDisputes,
  adminExcellenceReservations,
  adminExcellenceAutoAccept,
} from '../controllers/driverExcellenceController';

const router = Router();
const asDriver = requireDriver();
const excellenceAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SUPPORT_ADMIN', 'FOUNDER', 'FOUNDER_DELEGATE']);

// Talk to the Founder (driver)
router.get('/founder/messages', authenticate, asDriver, getFounderMessages);
router.post('/founder/messages', authenticate, asDriver, postFounderMessage);
router.get('/founder/messages/:messageId', authenticate, asDriver, getFounderMessage);
router.post('/founder/messages/:messageId/reopen', authenticate, asDriver, postFounderReopen);
router.post('/founder/messages/:messageId/reply', authenticate, asDriver, postFounderDriverReply);

// Smart auto-accept
router.get('/auto-accept', authenticate, asDriver, getAutoAccept);
router.put('/auto-accept', authenticate, asDriver, putAutoAccept);

// Next-trip reservation
router.get('/reservations/active', authenticate, asDriver, getReservation);
router.post('/reservations', authenticate, asDriver, postReserve);
router.post('/reservations/:tripId/release', authenticate, asDriver, postReleaseReserve);
router.post('/reservations/promote', authenticate, asDriver, postPromoteReservation);

// Destination mode + return trips
router.get('/destination-mode', authenticate, asDriver, getDestMode);
router.put('/destination-mode', authenticate, asDriver, putDestMode);
router.get('/return-trips', authenticate, asDriver, getReturnTrips);

// Verification studio
router.get('/verification-studio', authenticate, asDriver, getVerificationStudio);
router.post('/verification-studio/confirm', authenticate, asDriver, postVerificationSlot);

// Disputes + safe stop
router.get('/disputes', authenticate, asDriver, getDisputes);
router.post('/disputes', authenticate, asDriver, postDispute);
router.get('/safe-stop-guidance', authenticate, asDriver, getSafeStop);

// Admin — Founder Inbox (role-gated in controller)
router.get('/admin/founder/messages', authenticate, excellenceAdmin, adminFounderList);
router.get('/admin/founder/messages/:messageId', authenticate, excellenceAdmin, adminFounderGet);
router.post('/admin/founder/messages/:messageId/reply', authenticate, excellenceAdmin, adminFounderReply);
router.patch('/admin/founder/messages/:messageId', authenticate, excellenceAdmin, adminFounderPatch);
router.post('/admin/founder/messages/:messageId/escalate', authenticate, excellenceAdmin, adminFounderEscalate);
router.get('/admin/founder/metrics', authenticate, excellenceAdmin, adminFounderMetrics);

// Admin — excellence ops
router.get('/admin/excellence/disputes', authenticate, excellenceAdmin, adminExcellenceDisputes);
router.get('/admin/excellence/reservations', authenticate, excellenceAdmin, adminExcellenceReservations);
router.get('/admin/excellence/auto-accept-audit', authenticate, excellenceAdmin, adminExcellenceAutoAccept);

export default router;
