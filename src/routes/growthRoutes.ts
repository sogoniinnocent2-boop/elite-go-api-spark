import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver, requirePassenger } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import { growthMutationLimiter, referralValidateLimiter } from '../middleware/rateLimiter';
import * as ctrl from '../controllers/growthRewardsController';

const router = Router();
const growthAdmin = requireRole(['SUPER_ADMIN', 'FOUNDER', 'FINANCE_ADMIN', 'OPERATIONS_ADMIN']);

// Driver Growth & Month-End Care
router.get('/driver/dashboard', authenticate, requireDriver(), ctrl.getDriverDashboard);
router.get('/driver/care', authenticate, requireDriver(), ctrl.getDriverCare);
router.put('/driver/care/goal', authenticate, requireDriver(), growthMutationLimiter, ctrl.putDriverCareGoal);
router.post('/driver/care/assistance', authenticate, requireDriver(), growthMutationLimiter, ctrl.postDriverCareAssistance);

// Passenger Growth, Welcome Promos, Loyalty & Referrals
router.get('/passenger/dashboard', authenticate, requirePassenger(), ctrl.getPassengerDashboard);
router.post('/passenger/promo-preview', authenticate, requirePassenger(), ctrl.postPassengerPromoPreview);

// M28 hourly campaign announcement (role-aware; at most one)
router.get('/announcements/eligible', authenticate, ctrl.getEligibleAnnouncement);
router.get('/driver/announcements/eligible', authenticate, requireDriver(), ctrl.getEligibleAnnouncement);
router.get('/passenger/announcements/eligible', authenticate, requirePassenger(), ctrl.getEligibleAnnouncement);

// Shared Referral Claim & POPIA Marketing Consent
router.post('/referrals/validate', referralValidateLimiter, ctrl.postValidateReferral);
router.post('/referrals/claim', authenticate, growthMutationLimiter, ctrl.postClaimReferral);
router.post('/marketing/consent', authenticate, ctrl.postMarketingConsent);
router.post('/marketing/unsubscribe', authenticate, (req, res) => {
  req.body = { ...(req.body || {}), unsubscribeAll: true };
  return ctrl.postMarketingConsent(req, res);
});

// Admin Growth & Financial Controls (Part 7)
router.get('/admin/config', authenticate, growthAdmin, ctrl.adminGetGrowthConfig);
router.put('/admin/config', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPutGrowthConfig);
router.get('/admin/campaign-templates', authenticate, growthAdmin, ctrl.adminGetGrowthCampaignTemplates);
router.get('/admin/campaigns', authenticate, growthAdmin, ctrl.adminGetGrowthCampaigns);
router.post('/admin/campaigns', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPostGrowthCampaign);
router.patch('/admin/campaigns/:campaignId', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPatchGrowthCampaign);
router.get('/admin/liabilities', authenticate, growthAdmin, ctrl.adminGetGrowthLiabilities);
router.get('/admin/export.csv', authenticate, growthAdmin, ctrl.adminExportGrowthCsv);
router.post('/admin/transactions/:transactionId/reverse', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPostReverseTransaction);
router.post('/admin/fraud/flag', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPostFlagFraud);
router.get('/admin/assistance', authenticate, growthAdmin, ctrl.adminGetAssistanceList);
router.post('/admin/assistance/:applicationId/review', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPostReviewAssistance);
router.post('/admin/driver-care/notify', authenticate, growthAdmin, growthMutationLimiter, ctrl.adminPostBroadcastDriverCare);

export default router;
