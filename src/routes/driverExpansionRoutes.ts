import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  postProcessOfflineQueue,
  getCoach,
  getHeatmap,
  getHealth,
  postMileage,
  postDowntime,
  getVault,
  postVaultConfirm,
  getFuel,
  postFuel,
  getEvidence,
  postEvidence,
  getPlanner,
  postAvailability,
  getBenefits,
  postBenefitReport,
  postFairness,
  getFairness,
  postCheckInStart,
  postCheckInConfirm,
  getCheckIns,
  getMembershipHandler,
  getRecognitionHandler,
  getDriverClubHandler,
  getDemandIntelligenceHandler,
  adminDriverClubConfigGet,
  adminDriverClubConfigPut,
  adminDemandIntelligenceHandler,
  getIntelligence,
  getSupportCaseDetail,
  postSupportReply,
  postSupportReopen,
  getSupportCasesExpanded,
  adminGetIntelligence,
  adminVaultList,
  adminVaultReview,
  adminBenefitsUpsert,
  adminBenefitsList,
  adminBenefitsPatch,
  adminMembershipRule,
  adminFairnessPatch,
  adminFairnessList,
  adminCheckIns,
  adminSupportList,
  adminSupportPatch,
} from '../controllers/driverExpansionController';

const router = Router();
const asDriver = requireDriver();
const expansionAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_ADMIN', 'SAFETY_OFFICER']);

router.post('/offline-actions/process', authenticate, asDriver, postProcessOfflineQueue);
router.get('/earnings-coach', authenticate, asDriver, getCoach);
router.get('/demand-heatmap', authenticate, asDriver, getHeatmap);
router.get('/demand-intelligence', authenticate, asDriver, getDemandIntelligenceHandler);
router.get('/vehicle-health', authenticate, asDriver, getHealth);
router.post('/vehicle-health/mileage', authenticate, asDriver, postMileage);
router.post('/vehicle-health/downtime', authenticate, asDriver, postDowntime);
router.get('/vault', authenticate, asDriver, getVault);
router.post('/vault/confirm', authenticate, asDriver, postVaultConfirm);
router.get('/support-centre/cases', authenticate, asDriver, getSupportCasesExpanded);
router.get('/support-centre/cases/:caseId', authenticate, asDriver, getSupportCaseDetail);
router.post('/support-centre/cases/:caseId/reply', authenticate, asDriver, postSupportReply);
router.post('/support-centre/cases/:caseId/reopen', authenticate, asDriver, postSupportReopen);
router.get('/trips/:tripId/evidence', authenticate, asDriver, getEvidence);
router.post('/trips/:tripId/evidence', authenticate, asDriver, postEvidence);
router.get('/fuel-intelligence', authenticate, asDriver, getFuel);
router.post('/fuel-purchases', authenticate, asDriver, postFuel);
router.get('/shift-planner', authenticate, asDriver, getPlanner);
router.post('/shift-planner/availability', authenticate, asDriver, postAvailability);
router.get('/benefits', authenticate, asDriver, getBenefits);
router.post('/benefits/:providerId/report', authenticate, asDriver, postBenefitReport);
router.get('/fairness-disputes', authenticate, asDriver, getFairness);
router.post('/fairness-disputes', authenticate, asDriver, postFairness);
router.get('/safety-check-ins', authenticate, asDriver, getCheckIns);
router.post('/safety-check-ins', authenticate, asDriver, postCheckInStart);
router.post('/safety-check-ins/:id/confirm', authenticate, asDriver, postCheckInConfirm);
router.get('/membership', authenticate, asDriver, getMembershipHandler);
router.get('/recognition', authenticate, asDriver, getRecognitionHandler);
router.get('/driver-club', authenticate, asDriver, getDriverClubHandler);
router.get('/intelligence', authenticate, asDriver, getIntelligence);

router.get('/admin/intelligence/overview', authenticate, expansionAdmin, adminGetIntelligence);
router.get('/admin/vault/reviews', authenticate, expansionAdmin, adminVaultList);
router.post('/admin/vault/:driverUid/:slot/review', authenticate, expansionAdmin, adminVaultReview);
router.post('/admin/vault/reviews/:driverUid/:slot', authenticate, expansionAdmin, adminVaultReview);
router.post('/admin/benefits', authenticate, expansionAdmin, adminBenefitsUpsert);
router.post('/admin/benefits/providers', authenticate, expansionAdmin, adminBenefitsUpsert);
router.get('/admin/benefits/providers', authenticate, expansionAdmin, adminBenefitsList);
router.patch('/admin/benefits/providers/:providerId', authenticate, expansionAdmin, adminBenefitsPatch);
router.post('/admin/membership/rules', authenticate, expansionAdmin, adminMembershipRule);
router.get('/admin/driver-club', authenticate, expansionAdmin, adminDriverClubConfigGet);
router.put('/admin/driver-club', authenticate, expansionAdmin, adminDriverClubConfigPut);
router.get('/admin/demand-intelligence', authenticate, expansionAdmin, adminDemandIntelligenceHandler);
router.get('/admin/membership/rules', authenticate, expansionAdmin, async (req, res, next) => {
  try {
    const { db } = await import('../config/firebase');
    const { collectAll } = await import('../services/firestoreScan');
    const docs = await collectAll(db.collection('driverMembershipRules'), { label: 'driver-membership-rules', ceiling: 10_000 });
    res.json({ rules: docs.map((d) => d.data()), complete: true });
  } catch (e) {
    next(e);
  }
});
router.get('/admin/fairness-disputes', authenticate, expansionAdmin, adminFairnessList);
router.get('/admin/disputes', authenticate, expansionAdmin, adminFairnessList);
router.patch('/admin/fairness-disputes/:disputeId', authenticate, expansionAdmin, adminFairnessPatch);
router.patch('/admin/disputes/:disputeId', authenticate, expansionAdmin, adminFairnessPatch);
router.get('/admin/safety-check-ins', authenticate, expansionAdmin, adminCheckIns);
router.get('/admin/safety-checkins', authenticate, expansionAdmin, adminCheckIns);
router.get('/admin/support-centre/cases', authenticate, expansionAdmin, adminSupportList);
router.patch('/admin/support-centre/cases/:caseId', authenticate, expansionAdmin, adminSupportPatch);
router.get('/admin/fuel-expenses', authenticate, expansionAdmin, async (req, res, next) => {
  try {
    const { db } = await import('../config/firebase');
    const { parsePageRequest, readPage, pageMeta } = await import('../services/adminPagination');
    const page = await readPage(db.collection('driverFuelPurchases'), parsePageRequest(req.query, { limit: 100 }));
    res.json({
      purchases: page.docs.map((d) => d.data()),
      ...pageMeta(page),
      note: 'Personal fuel logs — not ledger transactions.',
    });
  } catch (e) {
    next(e);
  }
});
router.get('/admin/vehicle-health', authenticate, expansionAdmin, async (req, res, next) => {
  try {
    const driverUid = typeof req.query.driverUid === 'string' ? req.query.driverUid : '';
    if (!driverUid) {
      res.json({ records: [], note: 'Provide driverUid to inspect a driver vehicle health record.' });
      return;
    }
    const { getVehicleHealth } = await import('../services/driverIntelligenceService');
    res.json(await getVehicleHealth(driverUid));
  } catch (e) {
    next(e);
  }
});
router.get('/admin/trip-evidence/:tripId', authenticate, expansionAdmin, getEvidence);

export default router;
