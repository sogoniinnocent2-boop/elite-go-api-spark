import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { driverOtpLimiter } from '../middleware/rateLimiter';
import {
  adminOtpEventsHandler,
  adminOtpReadinessHandler,
  adminOtpRevokeHandler,
  otpResendHandler,
  otpStartHandler,
  otpStatusHandler,
  otpVerifyHandler,
} from '../controllers/driverOtpController';

const router = Router();
const otpAdmin = requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER']);

router.get('/status', authenticate, otpStatusHandler);
router.post('/start', authenticate, driverOtpLimiter, otpStartHandler);
router.post('/resend', authenticate, driverOtpLimiter, otpResendHandler);
router.post('/verify', authenticate, driverOtpLimiter, otpVerifyHandler);

router.get('/admin/events', authenticate, otpAdmin, adminOtpEventsHandler);
router.get('/admin/readiness', authenticate, otpAdmin, adminOtpReadinessHandler);
router.post('/admin/sessions/:uid/revoke', authenticate, otpAdmin, adminOtpRevokeHandler);

export default router;
