import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  getWorkHours,
  postWorkEvent,
  postInspection,
  getInspection,
  postSafetyIncident,
  getSafetyIncidents,
  getMaintenance,
  postMaintenance,
  getExpenses,
  postExpense,
  getSavings,
  putSavings,
  getTaxPack,
  getSchedule,
  putSchedule,
  getScheduledTrips,
  getPickupIntel,
  getCompliments,
  getAchievementsHandler,
  getLearning,
  getSync,
  postOfflineAction,
  getSecurity,
  postSecurityEvent,
  getLocale,
  adminGetPolicy,
  adminPutPolicy,
  adminGetInspections,
  adminReviewInspectionHandler,
  adminGetSafety,
  adminGetExpenses,
  adminPostLearning,
  adminGetLearning,
  adminGetSecurityEvents,
  adminGetSchedules,
  adminGetMaintenance,
  adminGetAppreciationRules,
  adminPostAppreciationRule,
} from '../controllers/driverExperienceController';

const router = Router();
const asDriver = requireDriver();
const experienceAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER', 'SUPPORT_ADMIN']);

router.get('/work-hours', authenticate, asDriver, getWorkHours);
router.post('/work-hours/events', authenticate, asDriver, postWorkEvent);
router.get('/inspections/latest', authenticate, asDriver, getInspection);
router.post('/inspections', authenticate, asDriver, postInspection);
router.get('/safety-incidents', authenticate, asDriver, getSafetyIncidents);
router.post('/safety-incidents', authenticate, asDriver, postSafetyIncident);
router.get('/maintenance', authenticate, asDriver, getMaintenance);
router.post('/maintenance', authenticate, asDriver, postMaintenance);

router.get('/expenses', authenticate, asDriver, getExpenses);
router.post('/expenses', authenticate, asDriver, postExpense);
router.get('/savings-goal', authenticate, asDriver, getSavings);
router.put('/savings-goal', authenticate, asDriver, putSavings);
router.get('/tax-documents', authenticate, asDriver, getTaxPack);

router.get('/schedule', authenticate, asDriver, getSchedule);
router.put('/schedule', authenticate, asDriver, putSchedule);
router.get('/scheduled-trips', authenticate, asDriver, getScheduledTrips);
router.get('/trips/:tripId/pickup-intel', authenticate, asDriver, getPickupIntel);

router.get('/compliments', authenticate, asDriver, getCompliments);
router.get('/achievements', authenticate, asDriver, getAchievementsHandler);
router.get('/learning', authenticate, asDriver, getLearning);
router.get('/locale', authenticate, asDriver, getLocale);

router.get('/sync-status', authenticate, asDriver, getSync);
router.post('/offline-actions', authenticate, asDriver, postOfflineAction);
router.get('/security', authenticate, asDriver, getSecurity);
router.post('/security/events', authenticate, asDriver, postSecurityEvent);

router.get('/admin/experience/work-rest-policy', authenticate, experienceAdmin, adminGetPolicy);
router.put('/admin/experience/work-rest-policy', authenticate, experienceAdmin, adminPutPolicy);
router.post('/admin/experience/work-rest-policy', authenticate, experienceAdmin, adminPutPolicy);
router.get('/admin/experience/inspections', authenticate, experienceAdmin, adminGetInspections);
router.post('/admin/experience/inspections/:inspectionId/review', authenticate, experienceAdmin, adminReviewInspectionHandler);
router.get('/admin/experience/safety-incidents', authenticate, experienceAdmin, adminGetSafety);
router.get('/admin/experience/expenses', authenticate, experienceAdmin, adminGetExpenses);
router.get('/admin/experience/learning-content', authenticate, experienceAdmin, adminGetLearning);
router.post('/admin/experience/learning-content', authenticate, experienceAdmin, adminPostLearning);
router.get('/admin/experience/security-events', authenticate, experienceAdmin, adminGetSecurityEvents);
router.get('/admin/experience/schedules', authenticate, experienceAdmin, adminGetSchedules);
router.get('/admin/experience/maintenance', authenticate, experienceAdmin, adminGetMaintenance);
router.get('/admin/experience/appreciation-rules', authenticate, experienceAdmin, adminGetAppreciationRules);
router.post('/admin/experience/appreciation-rules', authenticate, experienceAdmin, adminPostAppreciationRule);

export default router;
