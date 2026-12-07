/**
 * ELITE PLAY / ELITE REWARDS — pure rules (no Firestore access; unit-testable).
 *
 * The backend is the only authority for points, tiers and achievements. Clients never submit
 * scores; they submit answers, which are checked against the server-held round.
 */

import {
  normalizePlayStage,
  type EliteCategory,
  type EliteDifficulty,
  type ElitePlayStage,
} from './elitePlayContent';

export type PlayAudience = 'DRIVER' | 'PASSENGER';

export const POINTS_PER_CORRECT = 10;
export const SPEED_BONUS_POINTS = 5;
/** Answers faster than this are treated as non-human (scripted) and earn no points. */
export const MIN_HUMAN_ANSWER_MS = 800;
/** Answers within this window earn the speed bonus. */
export const SPEED_BONUS_WINDOW_MS = 8_000;
/** Server-authoritative per-question deadline window. Answers after this earn 0 points. */
export const QUESTION_ANSWER_WINDOW_MS = 45_000;
export const MAX_ROUND_POINTS = 100;
export const ROUND_TTL_MS = 30 * 60 * 1000;
/** Passing accuracy (60%) unlocks the next difficulty stage (Easy -> Medium -> Hard). */
export const STAGE_UNLOCK_PASS_RATIO = 0.6;

export const DIFFICULTY_MULTIPLIER: Record<EliteDifficulty, number> = {
  EASY: 1,
  MEDIUM: 1.5,
  HARD: 2,
  BEGINNER: 1,
  INTERMEDIATE: 1.5,
  ADVANCED: 2,
  EXPERT: 3,
};

/** Round sizes. Drivers get short rounds so play stays brief and never encourages extra online time. */
export const ROUND_SIZE: Record<PlayAudience, number> = { DRIVER: 3, PASSENGER: 5 };

/** Daily caps protect drivers from chasing points and staying online. */
export const DAILY_LIMITS: Record<PlayAudience, { points: number; rounds: number }> = {
  DRIVER: { points: 100, rounds: 8 },
  PASSENGER: { points: 600, rounds: 40 },
};

export const DAILY_CHALLENGE_PASS_RATIO = 0.8;

export interface StageRecord {
  easyPassed?: boolean;
  mediumPassed?: boolean;
  hardPassed?: boolean;
  bestPercent?: Partial<Record<ElitePlayStage, number>>;
}

export interface CategoryStageView {
  stage: ElitePlayStage;
  label: string;
  multiplier: number;
  unlocked: boolean;
  completed: boolean;
  bestPercent: number;
}

export function buildCategoryStages(record?: StageRecord | null): CategoryStageView[] {
  const r = record ?? {};
  const best = r.bestPercent ?? {};
  const easyDone = r.easyPassed === true;
  const mediumDone = r.mediumPassed === true;
  const hardDone = r.hardPassed === true;
  return [
    {
      stage: 'EASY',
      label: 'Easy',
      multiplier: DIFFICULTY_MULTIPLIER.EASY,
      unlocked: true,
      completed: easyDone,
      bestPercent: Math.round(best.EASY ?? 0),
    },
    {
      stage: 'MEDIUM',
      label: 'Medium',
      multiplier: DIFFICULTY_MULTIPLIER.MEDIUM,
      unlocked: easyDone,
      completed: mediumDone,
      bestPercent: Math.round(best.MEDIUM ?? 0),
    },
    {
      stage: 'HARD',
      label: 'Hard',
      multiplier: DIFFICULTY_MULTIPLIER.HARD,
      unlocked: mediumDone,
      completed: hardDone,
      bestPercent: Math.round(best.HARD ?? 0),
    },
  ];
}

export function isStageUnlocked(record: StageRecord | null | undefined, stage: ElitePlayStage): boolean {
  if (stage === 'EASY') return true;
  if (stage === 'MEDIUM') return record?.easyPassed === true;
  return record?.mediumPassed === true;
}

/**
 * Selects non-repeating questions for a round: prioritizes unseen IDs first,
 * then fills any shortfall from least-recently-seen questions.
 */
export function selectQuestionsWithoutRepeat<T extends { id: string }>(
  pool: T[],
  recentSeenIds: readonly string[],
  count: number,
  randomFn: () => number = Math.random
): T[] {
  if (pool.length === 0 || count <= 0) return [];
  const seenSet = new Set(recentSeenIds);
  const unseen = [...pool.filter((item) => !seenSet.has(item.id))];
  for (let i = unseen.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [unseen[i], unseen[j]] = [unseen[j], unseen[i]];
  }
  if (unseen.length >= count) {
    return unseen.slice(0, count);
  }
  const seenRank = new Map<string, number>();
  recentSeenIds.forEach((id, idx) => seenRank.set(id, idx));
  const seenRemainder = pool
    .filter((item) => seenSet.has(item.id))
    .sort((a, b) => (seenRank.get(a.id) ?? -1) - (seenRank.get(b.id) ?? -1));
  return [...unseen, ...seenRemainder].slice(0, count);
}

export function stageOfDifficulty(difficulty: EliteDifficulty | string | undefined): ElitePlayStage {
  return normalizePlayStage(difficulty);
}

export interface AnswerInput {
  questionId: string;
  choiceIndex: number;
  answeredMs: number;
  /** Server-determined flag when answer arrived after the per-question server deadline. */
  late?: boolean;
  /** Optional diagnostic telemetry from client; never trusted for scoring or anti-cheat. */
  clientTelemetryMs?: number;
  /** Optional idempotency key from client to prevent duplicate processing. */
  idempotencyKey?: string;
}

export interface RoundQuestion {
  id: string;
  correctIndex: number;
  difficulty: EliteDifficulty;
  category: EliteCategory;
}

export interface RoundScore {
  total: number;
  correct: number;
  unanswered: number;
  /** Answers faster than MIN_HUMAN_ANSWER_MS. */
  flagged: number;
  /** Too many flagged answers. The round is scored at zero for review. */
  suspicious: boolean;
  perfect: boolean;
  points: number;
  /** Per-question result, in the round's question order. */
  results: Array<{ questionId: string; correct: boolean; flagged: boolean; awarded: number }>;
}

export function scoreRound(questions: RoundQuestion[], answers: AnswerInput[]): RoundScore {
  const byId = new Map<string, AnswerInput>();
  for (const a of answers) {
    // The first answer for a question wins. Duplicates are ignored to block replay.
    if (!byId.has(a.questionId)) byId.set(a.questionId, a);
  }

  let correct = 0;
  let unanswered = 0;
  let flagged = 0;
  let rawPoints = 0;
  const results: RoundScore['results'] = [];

  for (const question of questions) {
    const answer = byId.get(question.id);
    if (!answer) {
      unanswered += 1;
      results.push({ questionId: question.id, correct: false, flagged: false, awarded: 0 });
      continue;
    }
    const isCorrect = Number.isInteger(answer.choiceIndex) && answer.choiceIndex === question.correctIndex;
    const answeredMs = Number.isFinite(answer.answeredMs) ? Math.max(0, answer.answeredMs) : 0;
    const isLate = answer.late === true;
    const isFlagged = answeredMs < MIN_HUMAN_ANSWER_MS;
    if (isFlagged) flagged += 1;
    if (isCorrect && !isLate) {
      correct += 1;
      const bonus = answeredMs >= MIN_HUMAN_ANSWER_MS && answeredMs <= SPEED_BONUS_WINDOW_MS ? SPEED_BONUS_POINTS : 0;
      const mult = DIFFICULTY_MULTIPLIER[question.difficulty] ?? DIFFICULTY_MULTIPLIER[normalizePlayStage(question.difficulty)];
      const awarded = Math.round((POINTS_PER_CORRECT + bonus) * mult);
      rawPoints += awarded;
      results.push({ questionId: question.id, correct: true, flagged: isFlagged, awarded });
    } else {
      results.push({ questionId: question.id, correct: isCorrect && !isLate, flagged: isFlagged, awarded: 0 });
    }
  }

  const answered = questions.length - unanswered;
  const suspicious = answered >= 2 && flagged / answered > 0.5;
  const points = suspicious ? 0 : Math.min(MAX_ROUND_POINTS, rawPoints);
  return {
    total: questions.length,
    correct,
    unanswered,
    flagged,
    suspicious,
    perfect: questions.length > 0 && correct === questions.length && !suspicious,
    points,
    results: suspicious ? results.map((r) => ({ ...r, awarded: 0 })) : results,
  };
}

/** Applies the audience's daily point and round caps. */
export function applyDailyCaps(input: {
  audience: PlayAudience;
  pointsToday: number;
  roundsToday: number;
  roundPoints: number;
}): { awarded: number; capped: boolean; roundLimitReached: boolean } {
  const limits = DAILY_LIMITS[input.audience];
  const remainingPoints = Math.max(0, limits.points - input.pointsToday);
  const awarded = Math.min(Math.max(0, input.roundPoints), remainingPoints);
  return {
    awarded,
    capped: awarded < input.roundPoints,
    roundLimitReached: input.roundsToday >= limits.rounds,
  };
}

// ─── Tiers ────────────────────────────────────────────────────────────────────

export type EliteTier = 'ELITE_BRONZE' | 'ELITE_SILVER' | 'ELITE_GOLD' | 'ELITE_PLATINUM' | 'ELITE_LEGEND';

export const DEFAULT_TIER_THRESHOLDS: Array<{ tier: EliteTier; minPoints: number }> = [
  { tier: 'ELITE_BRONZE', minPoints: 0 },
  { tier: 'ELITE_SILVER', minPoints: 500 },
  { tier: 'ELITE_GOLD', minPoints: 1500 },
  { tier: 'ELITE_PLATINUM', minPoints: 4000 },
  { tier: 'ELITE_LEGEND', minPoints: 10000 },
];

export function tierForPoints(
  points: number,
  thresholds: Array<{ tier: EliteTier; minPoints: number }> = DEFAULT_TIER_THRESHOLDS
): { tier: EliteTier; nextTier: EliteTier | null; pointsToNext: number | null } {
  const sorted = [...thresholds].sort((a, b) => a.minPoints - b.minPoints);
  let idx = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (points >= sorted[i].minPoints) idx = i;
  }
  const next = sorted[idx + 1] ?? null;
  return {
    tier: sorted[idx].tier,
    nextTier: next ? next.tier : null,
    pointsToNext: next ? Math.max(0, next.minPoints - points) : null,
  };
}

// ─── Achievements ─────────────────────────────────────────────────────────────

export interface PlayStats {
  audience: PlayAudience;
  rounds: number;
  points: number;
  categoryRounds: Partial<Record<EliteCategory, number>>;
  categoryPerfect: Partial<Record<EliteCategory, number>>;
  /** Finished at least one Elite Daily Challenge. */
  dailyChallengeCompleted: boolean;
  /** Passed an Elite Daily Challenge with at least DAILY_CHALLENGE_PASS_RATIO correct. */
  dailyChallengeWon: boolean;
}

export interface AchievementDefinition {
  id: string;
  title: string;
  audience: PlayAudience | 'BOTH';
  description: string;
  unlocked: (stats: PlayStats) => boolean;
}

export const ACHIEVEMENTS: AchievementDefinition[] = [
  {
    id: 'ELITE_PLAY_PARTICIPANT',
    title: 'Elite Play Participant',
    audience: 'DRIVER',
    description: 'Complete your first Elite Play round.',
    unlocked: (s) => s.rounds >= 1,
  },
  {
    id: 'FIRST_QUIZ_COMPLETED',
    title: 'First Quiz Completed',
    audience: 'BOTH',
    description: 'Complete your first Elite Play round.',
    unlocked: (s) => s.rounds >= 1,
  },
  {
    id: 'ELITE_QUIZ_MASTER',
    title: 'Elite Quiz Master',
    audience: 'DRIVER',
    description: 'Get three perfect Elite Quiz rounds.',
    unlocked: (s) => (s.categoryPerfect.QUIZ ?? 0) >= 3,
  },
  {
    id: 'BRAIN_STRETCH_CHAMPION',
    title: 'Brain Stretch Champion',
    audience: 'DRIVER',
    description: 'Finish five Brain Stretch rounds.',
    unlocked: (s) => (s.categoryRounds.BRAIN_STRETCH ?? 0) >= 5,
  },
  {
    id: 'BRAIN_MASTER',
    title: 'Brain Master',
    audience: 'PASSENGER',
    description: 'Finish five Mind Master rounds.',
    unlocked: (s) => (s.categoryRounds.MIND_MASTER ?? 0) >= 5,
  },
  {
    id: 'SPORTS_CHAMPION',
    title: 'Sports Champion',
    audience: 'BOTH',
    description: 'Get a perfect Sports Arena round.',
    unlocked: (s) => (s.categoryPerfect.SPORTS_ARENA ?? 0) >= 1,
  },
  {
    id: 'SPORTS_ARENA_CHAMPION',
    title: 'Sports Arena Champion',
    audience: 'DRIVER',
    description: 'Get three perfect Sports Arena rounds.',
    unlocked: (s) => (s.categoryPerfect.SPORTS_ARENA ?? 0) >= 3,
  },
  {
    id: 'DAILY_CHALLENGE_COMPLETED',
    title: 'Daily Challenge Completed',
    audience: 'BOTH',
    description: 'Finish today’s Elite Daily Challenge.',
    unlocked: (s) => s.dailyChallengeCompleted,
  },
  {
    id: 'DAILY_CHALLENGE_WINNER',
    title: 'Daily Challenge Winner',
    audience: 'PASSENGER',
    description: 'Pass today’s Elite Daily Challenge with 80% or better.',
    unlocked: (s) => s.dailyChallengeWon,
  },
  {
    id: 'WORD_WIZARD',
    title: 'Word Wizard',
    audience: 'BOTH',
    description: 'Finish five Word Challenge rounds.',
    unlocked: (s) => (s.categoryRounds.WORD_CHALLENGE ?? 0) >= 5,
  },
  {
    id: 'ELITE_EXPLORER',
    title: 'Elite Explorer',
    audience: 'BOTH',
    description: 'Play five different Elite Play categories.',
    unlocked: (s) => Object.values(s.categoryRounds).filter((n) => (n ?? 0) > 0).length >= 5,
  },
  {
    id: 'KNOWLEDGE_CHAMPION',
    title: 'Knowledge Champion',
    audience: 'BOTH',
    description: 'Reach 1,000 Elite Points.',
    unlocked: (s) => s.points >= 1000,
  },
];

export function achievementsForAudience(audience: PlayAudience): AchievementDefinition[] {
  return ACHIEVEMENTS.filter((a) => a.audience === 'BOTH' || a.audience === audience);
}

/** Achievements that this audience has just earned and does not already hold. */
export function newlyUnlockedAchievements(stats: PlayStats, alreadyUnlocked: string[]): AchievementDefinition[] {
  const held = new Set(alreadyUnlocked);
  return achievementsForAudience(stats.audience).filter((a) => !held.has(a.id) && a.unlocked(stats));
}

// ─── Driver play eligibility ─────────────────────────────────────────────────

export interface PlayEligibilityFacts {
  role: string | null;
  accountSuspended: boolean;
  hasActiveTrip: boolean;
  mandatoryRestActive: boolean;
  drivingNow: boolean;
}

export interface PlayEligibilityResult {
  canPlay: boolean;
  reasons: Array<{ code: string; message: string }>;
}

/**
 * Drivers may play only when parked, off trip, not suspended and not in mandatory rest.
 * Passengers may play during trips, which is the point of Elite Play Passenger.
 */
export function evaluatePlayEligibility(audience: PlayAudience, facts: PlayEligibilityFacts): PlayEligibilityResult {
  const reasons: PlayEligibilityResult['reasons'] = [];
  const expectedRole = audience === 'DRIVER' ? 'DRIVER' : 'PASSENGER';
  if (facts.role !== expectedRole) {
    reasons.push({ code: 'WRONG_ROLE', message: `This game is for ${expectedRole.toLowerCase()} accounts.` });
  }
  if (facts.accountSuspended) {
    reasons.push({ code: 'SUSPENDED', message: 'Your account is suspended, so Elite Play is unavailable.' });
  }
  if (audience === 'DRIVER') {
    if (facts.hasActiveTrip) {
      reasons.push({ code: 'ACTIVE_TRIP', message: 'Elite Play is available after your current trip is complete.' });
    }
    if (facts.drivingNow) {
      reasons.push({ code: 'VEHICLE_MOVING', message: 'Park safely before playing. Elite Play is paused while the vehicle is moving.' });
    }
    if (facts.mandatoryRestActive) {
      reasons.push({ code: 'MANDATORY_REST', message: 'You are in a required rest period. Elite Play is paused until it ends.' });
    }
  }
  return { canPlay: reasons.length === 0, reasons };
}

/** The Elite Daily Challenge is deterministic per Johannesburg date, so it needs no stored state. */
export function dailyChallengeSeed(date: string): number {
  let h = 2166136261;
  for (let i = 0; i < date.length; i += 1) {
    h ^= date.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic PRNG (mulberry32) so the same date always produces the same challenge. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** ISO week key, e.g. 2026-W49, for weekly leaderboards (Johannesburg local date). */
export function weekKeyForDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
