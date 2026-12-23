/** Driver-facing Elite Pickup Hours and document expiry alerts. Mounted at /api/v1/driver. */

import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import {
  getDocumentExpiry,
  getPickupHours,
  getQuietHours,
  postDocumentRenewal,
  postRenewalSubmitted,
  putPickupHours,
  putQuietHours,
} from '../controllers/driverAlertsController';

const router = Router();

router.get('/pickup-hours', authenticate, requireDriver(), getPickupHours);
router.put('/pickup-hours', authenticate, requireDriver(), putPickupHours);
router.get('/quiet-hours', authenticate, requireDriver(), getQuietHours);
router.put('/quiet-hours', authenticate, requireDriver(), putQuietHours);
router.get('/document-expiry', authenticate, requireDriver(), getDocumentExpiry);
router.post('/document-expiry/renewal-submitted', authenticate, requireDriver(), postRenewalSubmitted);
router.post('/document-expiry/:kind/renewal', authenticate, requireDriver(), postDocumentRenewal);
router.post('/document-expiry/:kind/renewal-submitted', authenticate, requireDriver(), postRenewalSubmitted);

export default router;
