import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import {
  identityChallengeAppealHandler,
  identityChallengeMaybeIssueHandler,
  identityChallengeStatusHandler,
  identityChallengeSubmitHandler,
} from '../controllers/identityChallengeController';

const router = Router();
const asDriver = requireDriver();

/** Driver Identity Shield selfie challenges — mounted at /api/v1/driver/identity-shield */
router.get('/status', authenticate, asDriver, identityChallengeStatusHandler);
router.post('/challenges/maybe-issue', authenticate, asDriver, identityChallengeMaybeIssueHandler);
router.post('/challenges/:challengeId/submit', authenticate, asDriver, identityChallengeSubmitHandler);
router.post('/challenges/:challengeId/appeal', authenticate, asDriver, identityChallengeAppealHandler);
router.post('/appeals', authenticate, asDriver, identityChallengeAppealHandler);

export default router;
