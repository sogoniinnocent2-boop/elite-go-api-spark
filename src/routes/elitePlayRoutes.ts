/** Elite Play for drivers and passengers. Mounted at /api/v1/play. */

import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { elitePlayLimiter } from '../middleware/rateLimiter';
import {
  getCatalogue,
  getDaily,
  getEligibility,
  getLeaderboardHandler,
  getPrivacyHandler,
  getRoundById,
  getSummaryHandler,
  postAnswer,
  postPause,
  postResume,
  postRound,
  postSubmit,
  putPrivacyHandler,
  putProgress,
} from '../controllers/elitePlayController';

const router = Router();

router.use(authenticate);
router.use(elitePlayLimiter);

router.get('/eligibility', getEligibility);
router.get('/catalogue', getCatalogue);
router.get('/daily', getDaily);
router.get('/summary', getSummaryHandler);
router.get('/leaderboard', getLeaderboardHandler);
router.get('/privacy', getPrivacyHandler);
router.put('/privacy', putPrivacyHandler);

router.post('/rounds', postRound);
router.get('/rounds/:roundId', getRoundById);
router.post('/rounds/:roundId/answer', postAnswer);
router.put('/rounds/:roundId/progress', putProgress);
router.post('/rounds/:roundId/pause', postPause);
router.post('/rounds/:roundId/resume', postResume);
router.post('/rounds/:roundId/submit', postSubmit);

export default router;
