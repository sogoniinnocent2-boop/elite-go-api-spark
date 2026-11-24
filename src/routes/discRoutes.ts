import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  issueDiscHandler,
  renewDiscHandler,
  verifyDiscHandler,
  getMyDiscsHandler,
  getDiscPDF,
  adminListDiscsHandler,
  adminSuspendDiscHandler,
  adminRevokeDiscHandler,
  adminReinstateDiscHandler,
} from '../controllers/discController';

const router = Router();
const asDriver = requireDriver();
const discAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN']);

router.get('/verify/:discNumber', verifyDiscHandler);

router.post('/issue', authenticate, asDriver, issueDiscHandler);
router.post('/:discId/renew', authenticate, asDriver, renewDiscHandler);
router.get('/my', authenticate, asDriver, getMyDiscsHandler);
router.get('/my/active/pdf', authenticate, asDriver, getDiscPDF);

router.get('/admin', authenticate, discAdmin, adminListDiscsHandler);
router.post('/admin/:discId/suspend', authenticate, discAdmin, adminSuspendDiscHandler);
router.post('/admin/:discId/revoke', authenticate, discAdmin, adminRevokeDiscHandler);
router.post('/admin/:discId/reinstate', authenticate, discAdmin, adminReinstateDiscHandler);

export default router;
