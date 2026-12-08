import { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import {
  PlayError,
  audienceForUid,
  checkPlayEligibility,
  createRound,
  getDailyChallenge,
  getLeaderboard,
  getPrivacy,
  getRound,
  getSummary,
  pauseRound,
  resumeRound,
  saveProgress,
  setPrivacy,
  submitAnswer,
  submitRound,
} from '../services/elitePlay/elitePlayService';
import { ELITE_PLAY_CATEGORIES, CATEGORY_META, ELITE_PLAY_DIFFICULTIES, ELITE_PLAY_STAGES } from '../services/elitePlay/elitePlayContent';
import { ACHIEVEMENTS, buildCategoryStages } from '../services/elitePlay/elitePlayRules';

function sendError(res: Response, err: unknown): void {
  if (err instanceof PlayError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
    return;
  }
  console.error('[ElitePlay] Unexpected error:', err instanceof Error ? err.message : err);
  res.status(500).json({ error: 'Elite Play is unavailable right now. Please try again.', code: 'INTERNAL' });
}

function uidOf(req: AuthenticatedRequest): string {
  const uid = req.uid || req.user?.uid;
  if (!uid) throw new PlayError('Authentication required.', 401, 'UNAUTHENTICATED');
  return uid;
}

export async function getEligibility(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = uidOf(req);
    const audience = await audienceForUid(uid);
    res.json({ audience, ...(await checkPlayEligibility(uid, audience)) });
  } catch (err) {
    sendError(res, err);
  }
}

export async function getCatalogue(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const audience = await audienceForUid(uidOf(req));
    res.json({
      audience,
      categories: ELITE_PLAY_CATEGORIES.filter((c) => audience === 'PASSENGER' || CATEGORY_META[c].driverFriendly).map((c) => ({
        id: c,
        ...CATEGORY_META[c],
        stages: buildCategoryStages(null),
      })),
      stages: ELITE_PLAY_STAGES,
      difficulties: ELITE_PLAY_DIFFICULTIES,
      achievements: ACHIEVEMENTS.map((a) => ({ id: a.id, title: a.title, audience: a.audience, description: a.description })),
    });
  } catch (err) {
    sendError(res, err);
  }
}

export async function getDaily(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getDailyChallenge(uidOf(req)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function postRound(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mode = body.mode === 'DAILY' ? 'DAILY' : 'CATEGORY';
    res.status(201).json(
      await createRound(uidOf(req), {
        mode,
        category: typeof body.category === 'string' ? body.category : undefined,
        difficulty: typeof body.difficulty === 'string' ? body.difficulty : undefined,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function getRoundById(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getRound(uidOf(req), String(req.params.roundId)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function putProgress(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await saveProgress(uidOf(req), String(req.params.roundId), (req.body ?? {}).answers));
  } catch (err) {
    sendError(res, err);
  }
}

export async function postPause(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await pauseRound(uidOf(req), String(req.params.roundId)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function postResume(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await resumeRound(uidOf(req), String(req.params.roundId)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function postAnswer(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await submitAnswer(uidOf(req), String(req.params.roundId), req.body ?? {}));
  } catch (err) {
    sendError(res, err);
  }
}

export async function postSubmit(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await submitRound(uidOf(req), String(req.params.roundId), req.body ?? {}));
  } catch (err) {
    sendError(res, err);
  }
}

export async function getSummaryHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getSummary(uidOf(req)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function getLeaderboardHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = uidOf(req);
    const audience = await audienceForUid(uid);
    res.json(await getLeaderboard(uid, audience));
  } catch (err) {
    sendError(res, err);
  }
}

export async function getPrivacyHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getPrivacy(uidOf(req)));
  } catch (err) {
    sendError(res, err);
  }
}

export async function putPrivacyHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await setPrivacy(uidOf(req), req.body));
  } catch (err) {
    sendError(res, err);
  }
}
