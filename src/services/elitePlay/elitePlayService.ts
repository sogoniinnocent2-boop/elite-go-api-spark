/**
 * ELITE PLAY — Firestore-backed rounds, scoring, rewards and leaderboards.
 *
 * Authority rules:
 * - Correct answers live only in `elitePlayRounds` (deny-all to clients).
 * - Points are computed and written here, inside one transaction per submission.
 * - A submitted round can never be awarded twice (status gate + idempotent replay).
 * - Drivers are checked for trip / movement / rest / suspension before a round starts AND before submit.
 */

import crypto from 'crypto';
import { db } from '../../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { ACTIVE_DRIVER_STATUSES } from '../tripLifecycle';
import { isDrivingNow, johannesburgClock } from '../pickupHoursPolicy';
import {
  BUILTIN_ELITE_QUESTIONS,
  CATEGORY_META,
  ELITE_PLAY_CATEGORIES,
  ELITE_PLAY_DIFFICULTIES,
  ELITE_PLAY_STAGES,
  normalizePlayStage,
  type EliteCategory,
  type EliteDifficulty,
  type ElitePlayStage,
  type EliteQuestion,
} from './elitePlayContent';
import {
  ACHIEVEMENTS,
  DAILY_CHALLENGE_PASS_RATIO,
  DAILY_LIMITS,
  DEFAULT_TIER_THRESHOLDS,
  MIN_HUMAN_ANSWER_MS,
  QUESTION_ANSWER_WINDOW_MS,
  ROUND_SIZE,
  ROUND_TTL_MS,
  STAGE_UNLOCK_PASS_RATIO,
  achievementsForAudience,
  applyDailyCaps,
  buildCategoryStages,
  dailyChallengeSeed,
  evaluatePlayEligibility,
  isStageUnlocked,
  newlyUnlockedAchievements,
  scoreRound,
  seededRandom,
  selectQuestionsWithoutRepeat,
  tierForPoints,
  weekKeyForDate,
  type AnswerInput,
  type EliteTier,
  type PlayAudience,
  type PlayStats,
  type StageRecord,
} from './elitePlayRules';

export class PlayError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly details?: unknown) {
    super(message);
    this.name = 'PlayError';
  }
}

interface StoredRound {
  uid: string;
  audience: PlayAudience;
  mode: 'CATEGORY' | 'DAILY';
  category: EliteCategory | 'DAILY';
  difficulty: EliteDifficulty | 'MIXED';
  dailyDate: string | null;
  dateKey: string;
  questions: Array<Pick<EliteQuestion, 'id' | 'category' | 'difficulty' | 'text' | 'options' | 'explanation'> & { correctIndex: number }>;
  status: 'OPEN' | 'PAUSED' | 'SUBMITTED' | 'EXPIRED';
  answers: AnswerInput[];
  /** Server-authoritative sequential question cursor & timing. */
  currentQuestionIndex?: number;
  questionStartedAtMs?: number;
  questionDeadlineMs?: number;
  pausedElapsedMs?: number;
  pausedAtMs?: number;
  totalPausedMs?: number;
  submitIdempotencyKey?: string | null;
  createdAtMs: number;
  expiresAtMs: number;
  result: null | {
    total: number;
    correct: number;
    unanswered: number;
    flagged: number;
    suspicious: boolean;
    perfect: boolean;
    points: number;
    awarded: number;
    capped: boolean;
    results: Array<{ questionId: string; correct: boolean; flagged: boolean; awarded: number }>;
    tier: EliteTier;
    newAchievements: string[];
    submittedAtMs: number;
  };
}

// ─── Content ─────────────────────────────────────────────────────────────────

async function loadQuestionBank(): Promise<EliteQuestion[]> {
  const overrides = new Map<string, Partial<EliteQuestion>>();
  try {
    const snap = await db.collection('elitePlayQuestions').limit(2000).get();
    for (const doc of snap.docs) overrides.set(doc.id, doc.data() as Partial<EliteQuestion>);
  } catch (err) {
    console.warn('[ElitePlay] Could not read question overrides, using built-in bank:', err instanceof Error ? err.message : err);
  }

  const merged = new Map<string, EliteQuestion>();
  for (const q of BUILTIN_ELITE_QUESTIONS) merged.set(q.id, q);
  for (const [id, data] of overrides) {
    if (data.status === 'INACTIVE') {
      merged.delete(id);
      continue;
    }
    if (isValidQuestion(data)) merged.set(id, { ...(data as EliteQuestion), id });
  }
  return [...merged.values()].filter((q) => q.status === 'PUBLISHED');
}

export function isValidQuestion(data: Partial<EliteQuestion>): boolean {
  return (
    typeof data.text === 'string' &&
    data.text.trim().length > 0 &&
    Array.isArray(data.options) &&
    data.options.length >= 2 &&
    data.options.length <= 5 &&
    data.options.every((o) => typeof o === 'string' && o.trim().length > 0) &&
    Number.isInteger(data.correctIndex) &&
    (data.correctIndex as number) >= 0 &&
    (data.correctIndex as number) < data.options.length &&
    (ELITE_PLAY_CATEGORIES as readonly string[]).includes(String(data.category)) &&
    (ELITE_PLAY_DIFFICULTIES as readonly string[]).includes(String(data.difficulty))
  );
}

function audienceAllows(question: EliteQuestion, audience: PlayAudience): boolean {
  if (question.audience !== 'BOTH' && question.audience !== audience) return false;
  if (audience === 'DRIVER') return CATEGORY_META[question.category].driverFriendly;
  return true;
}

/** Deterministic daily set: same questions for everyone on the same Johannesburg date. */
export function pickDailyQuestions(bank: EliteQuestion[], date: string, audience: PlayAudience): EliteQuestion[] {
  const rand = seededRandom(dailyChallengeSeed(date));
  const plan: EliteCategory[] = ['QUIZ', 'WORD_CHALLENGE', 'MIND_MASTER', 'SPORTS_ARENA', 'BRAIN_STRETCH'];
  const picked: EliteQuestion[] = [];
  for (const category of plan) {
    const pool = bank.filter((q) => q.category === category && audienceAllows(q, audience));
    if (pool.length === 0) continue;
    const index = Math.floor(rand() * pool.length);
    picked.push(pool[index]);
  }
  return picked;
}

function publicQuestion(q: StoredRound['questions'][number]) {
  return { id: q.id, category: q.category, difficulty: q.difficulty, text: q.text, options: q.options };
}

// ─── Eligibility ─────────────────────────────────────────────────────────────

export async function checkPlayEligibility(uid: string, audience: PlayAudience, nowMs = Date.now()) {
  const userSnap = await db.collection('users').doc(uid).get();
  const user = (userSnap.data() ?? {}) as Record<string, any>;
  const activeSnap = await db
    .collection('trips')
    .where('driverUid', '==', uid)
    .where('status', 'in', ACTIVE_DRIVER_STATUSES)
    .limit(1)
    .get();
  const restUntil = Number(user.mandatoryRestUntilMs ?? 0);
  const facts = {
    role: typeof user.role === 'string' ? user.role : null,
    accountSuspended: user.status === 'SUSPENDED' || user.accountStatus === 'SUSPENDED',
    hasActiveTrip: audience === 'DRIVER' && !activeSnap.empty,
    mandatoryRestActive: Number.isFinite(restUntil) && restUntil > nowMs,
    drivingNow: audience === 'DRIVER' && isDrivingNow(user.lastKnownLocation, nowMs),
  };
  return evaluatePlayEligibility(audience, facts);
}

function assertEligible(result: { canPlay: boolean; reasons: Array<{ code: string; message: string }> }): void {
  if (!result.canPlay) {
    throw new PlayError(result.reasons[0]?.message ?? 'Elite Play is unavailable right now.', 423, 'NOT_ELIGIBLE', {
      reasons: result.reasons,
    });
  }
}

export async function audienceForUid(uid: string): Promise<PlayAudience> {
  const snap = await db.collection('users').doc(uid).get();
  const role = snap.data()?.role;
  if (role === 'DRIVER') return 'DRIVER';
  if (role === 'PASSENGER') return 'PASSENGER';
  throw new PlayError('Elite Play is available to Elite Go drivers and passengers.', 403, 'WRONG_ROLE');
}

// ─── Stats ───────────────────────────────────────────────────────────────────

const MAX_RECENT_SEEN_PER_CATEGORY = 80;

interface StoredStats extends PlayStats {
  achievements: Record<string, number>;
  daily: Record<string, { points: number; rounds: number }>;
  seenQuestions?: Partial<Record<EliteCategory, string[]>>;
  stageProgress?: Partial<Record<EliteCategory, StageRecord>>;
  updatedAtMs: number;
}

function emptyStats(audience: PlayAudience): StoredStats {
  return {
    audience,
    rounds: 0,
    points: 0,
    categoryRounds: {},
    categoryPerfect: {},
    dailyChallengeCompleted: false,
    dailyChallengeWon: false,
    achievements: {},
    daily: {},
    seenQuestions: {},
    stageProgress: {},
    updatedAtMs: 0,
  };
}

async function loadStats(uid: string, audience: PlayAudience): Promise<StoredStats> {
  const snap = await db.collection('elitePlayStats').doc(uid).get();
  if (!snap.exists) return emptyStats(audience);
  return { ...emptyStats(audience), ...(snap.data() as Partial<StoredStats>), audience };
}

function todayKey(nowMs: number): string {
  return johannesburgClock(nowMs).date;
}

// ─── Rounds ──────────────────────────────────────────────────────────────────

export async function createRound(
  uid: string,
  input: { mode: 'CATEGORY' | 'DAILY'; category?: string; difficulty?: string },
  nowMs = Date.now()
) {
  const audience = await audienceForUid(uid);
  assertEligible(await checkPlayEligibility(uid, audience, nowMs));

  const date = todayKey(nowMs);
  const stats = await loadStats(uid, audience);
  const todayStats = stats.daily[date] ?? { points: 0, rounds: 0 };
  if (todayStats.rounds >= DAILY_LIMITS[audience].rounds) {
    throw new PlayError('You have reached today’s Elite Play limit. Come back tomorrow.', 429, 'DAILY_ROUND_LIMIT');
  }

  const bank = await loadQuestionBank();
  const roundId = crypto.randomUUID();
  let questions: EliteQuestion[];
  let category: StoredRound['category'];
  let difficulty: StoredRound['difficulty'];
  let dailyDate: string | null = null;

  if (input.mode === 'DAILY') {
    // One daily challenge per day: an open round for today is resumed, a finished one is final.
    const existing = await db
      .collection('elitePlayRounds')
      .where('uid', '==', uid)
      .where('dailyDate', '==', date)
      .limit(1)
      .get();
    if (!existing.empty) {
      const doc = existing.docs[0];
      if (doc.data().status === 'SUBMITTED') {
        throw new PlayError('You have already completed today’s Elite Daily Challenge.', 409, 'DAILY_ALREADY_DONE');
      }
      return { roundId: doc.id, ...publicRound(doc.data() as StoredRound) };
    }
    questions = pickDailyQuestions(bank, date, audience);
    category = 'DAILY';
    difficulty = 'MIXED';
    dailyDate = date;
  } else {
    if (!(ELITE_PLAY_CATEGORIES as readonly string[]).includes(String(input.category))) {
      throw new PlayError('Choose a valid Elite Play category.', 400, 'INVALID_CATEGORY');
    }
    const cat = input.category as EliteCategory;
    if (audience === 'DRIVER' && !CATEGORY_META[cat].driverFriendly) {
      throw new PlayError('That game is not available in driver mode.', 400, 'NOT_FOR_DRIVER');
    }
    const requestedRaw = (ELITE_PLAY_DIFFICULTIES as readonly string[]).includes(String(input.difficulty))
      ? (input.difficulty as EliteDifficulty)
      : 'EASY';
    const stage: ElitePlayStage = normalizePlayStage(requestedRaw);
    const stageRec = stats.stageProgress?.[cat];
    if (!isStageUnlocked(stageRec, stage)) {
      const prereq = stage === 'MEDIUM' ? 'Easy' : 'Medium';
      throw new PlayError(
        `Complete the ${prereq} stage (60%+) in ${CATEGORY_META[cat].title} to unlock ${stage.charAt(0) + stage.slice(1).toLowerCase()}.`,
        403,
        'STAGE_LOCKED',
        { stage, category: cat }
      );
    }
    const stagePool = bank.filter(
      (q) => q.category === cat && normalizePlayStage(q.difficulty) === stage && audienceAllows(q, audience)
    );
    const pool = stagePool.length > 0 ? stagePool : bank.filter((q) => q.category === cat && audienceAllows(q, audience));
    if (pool.length === 0) throw new PlayError('No questions are published for this category yet.', 404, 'NO_CONTENT');

    const recentSeen = stats.seenQuestions?.[cat] ?? [];
    questions = selectQuestionsWithoutRepeat(pool, recentSeen, ROUND_SIZE[audience]);
    category = cat;
    difficulty = stage;

    // Record selected question IDs immediately so back-to-back rounds never repeat questions.
    const nextSeen = [...recentSeen.filter((id) => !questions.some((q) => q.id === id)), ...questions.map((q) => q.id)]
      .slice(-MAX_RECENT_SEEN_PER_CATEGORY);
    const mergedStats: StoredStats = {
      ...stats,
      seenQuestions: { ...(stats.seenQuestions ?? {}), [cat]: nextSeen },
      updatedAtMs: nowMs,
    };
    await db.collection('elitePlayStats').doc(uid).set(mergedStats, { merge: true });
  }

  const createdAtMs = nowMs;
  const stored: StoredRound = {
    uid,
    audience,
    mode: input.mode,
    category,
    difficulty,
    dailyDate,
    dateKey: date,
    questions: questions.map((q) => ({
      id: q.id,
      category: q.category,
      difficulty: q.difficulty,
      text: q.text,
      options: q.options,
      explanation: q.explanation,
      correctIndex: q.correctIndex,
    })),
    status: 'OPEN',
    answers: [],
    currentQuestionIndex: 0,
    questionStartedAtMs: createdAtMs,
    questionDeadlineMs: createdAtMs + QUESTION_ANSWER_WINDOW_MS,
    pausedElapsedMs: 0,
    totalPausedMs: 0,
    createdAtMs,
    expiresAtMs: createdAtMs + ROUND_TTL_MS,
    result: null,
  };
  await db.collection('elitePlayRounds').doc(roundId).set({ ...stored, createdAt: FieldValue.serverTimestamp() });
  return { roundId, ...publicRound(stored) };
}

function publicRound(round: StoredRound) {
  return {
    audience: round.audience,
    mode: round.mode,
    category: round.category,
    difficulty: round.difficulty,
    status: round.status,
    expiresAtMs: round.expiresAtMs,
    currentQuestionIndex: round.currentQuestionIndex ?? round.answers.length,
    questionStartedAtMs: round.questionStartedAtMs ?? round.createdAtMs,
    questionDeadlineMs: round.questionDeadlineMs ?? (round.createdAtMs + QUESTION_ANSWER_WINDOW_MS),
    questionWindowMs: QUESTION_ANSWER_WINDOW_MS,
    questionCount: round.questions.length,
    questions: round.questions.map(publicQuestion),
    answers: round.answers.map((a) => ({
      questionId: a.questionId,
      choiceIndex: a.choiceIndex,
      late: a.late === true,
    })),
    result: round.result
      ? {
          correct: round.result.correct,
          total: round.result.total,
          points: round.result.awarded,
          capped: round.result.capped,
          tier: round.result.tier,
          suspicious: round.result.suspicious,
          newAchievements: round.result.newAchievements,
          perCorrectExplanations: round.result.results,
        }
      : null,
  };
}

async function loadOwnedRound(uid: string, roundId: string): Promise<{ ref: FirebaseFirestore.DocumentReference; round: StoredRound }> {
  const ref = db.collection('elitePlayRounds').doc(roundId);
  const snap = await ref.get();
  if (!snap.exists) throw new PlayError('Round not found.', 404, 'ROUND_NOT_FOUND');
  const round = snap.data() as StoredRound;
  if (round.uid !== uid) throw new PlayError('Round not found.', 404, 'ROUND_NOT_FOUND');
  return { ref, round };
}

export async function getRound(uid: string, roundId: string) {
  const { round } = await loadOwnedRound(uid, roundId);
  return { roundId, ...publicRound(round) };
}

export async function saveProgress(uid: string, roundId: string, answers: unknown) {
  const { ref, round } = await loadOwnedRound(uid, roundId);
  if (round.status !== 'OPEN' && round.status !== 'PAUSED') {
    throw new PlayError('This round is already finished.', 409, 'ROUND_CLOSED');
  }
  const cleaned = sanitizeAnswers(answers, round);
  await ref.set({ answers: cleaned, progressAtMs: Date.now() }, { merge: true });
  return { saved: cleaned.length };
}

export async function pauseRound(uid: string, roundId: string, nowMs = Date.now()) {
  const { ref, round } = await loadOwnedRound(uid, roundId);
  if (round.status === 'OPEN') {
    const started = round.questionStartedAtMs ?? round.createdAtMs;
    const elapsedBefore = (round.pausedElapsedMs ?? 0) + Math.max(0, nowMs - started);
    await ref.set(
      { status: 'PAUSED', pausedAtMs: nowMs, pausedElapsedMs: elapsedBefore },
      { merge: true }
    );
  }
  return { status: round.status === 'OPEN' ? 'PAUSED' : round.status };
}

export async function resumeRound(uid: string, roundId: string, nowMs = Date.now()) {
  const { ref, round } = await loadOwnedRound(uid, roundId);
  if (round.status === 'SUBMITTED') throw new PlayError('This round is already finished.', 409, 'ROUND_CLOSED');
  if (nowMs > round.expiresAtMs) {
    await ref.set({ status: 'EXPIRED' }, { merge: true });
    throw new PlayError('This round has expired. Start a new one.', 410, 'ROUND_EXPIRED');
  }
  assertEligible(await checkPlayEligibility(uid, round.audience, nowMs));
  const pausedDuration = round.pausedAtMs ? Math.max(0, nowMs - round.pausedAtMs) : 0;
  const remaining = Math.max(5_000, QUESTION_ANSWER_WINDOW_MS - (round.pausedElapsedMs ?? 0));
  await ref.set(
    {
      status: 'OPEN',
      resumedAtMs: nowMs,
      questionStartedAtMs: nowMs,
      questionDeadlineMs: nowMs + remaining,
      totalPausedMs: (round.totalPausedMs ?? 0) + pausedDuration,
    },
    { merge: true }
  );
  return getRound(uid, roundId);
}

/**
 * Server-authoritative sequential question submission.
 * - Verifies ownership, sequence, per-question deadline, and session expiry.
 * - Measures elapsed time strictly on the backend (client timing is telemetry only).
 * - Never reveals correctIndex while the round is OPEN.
 */
export async function submitAnswer(
  uid: string,
  roundId: string,
  input: unknown,
  nowMs = Date.now()
) {
  if (!input || typeof input !== 'object') throw new PlayError('Invalid answer body.', 400, 'INVALID_BODY');
  const body = input as Record<string, unknown>;
  const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : '';
  const choiceIndex = Number.isInteger(body.choiceIndex) ? (body.choiceIndex as number) : -1;
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 100)
      : undefined;
  const clientTelemetryMs =
    typeof body.answeredMs === 'number' && Number.isFinite(body.answeredMs)
      ? Math.max(0, Math.min(body.answeredMs, 600_000))
      : undefined;

  if (!questionId) throw new PlayError('questionId is required.', 400, 'INVALID_QUESTION');
  if (choiceIndex < 0) throw new PlayError('choiceIndex must be a non-negative integer.', 400, 'INVALID_CHOICE');

  const { ref, round: pre } = await loadOwnedRound(uid, roundId);
  const eligibility = await checkPlayEligibility(uid, pre.audience, nowMs);
  if (!eligibility.canPlay) {
    if (pre.status === 'OPEN') {
      await pauseRound(uid, roundId, nowMs).catch(() => {});
    }
    throw new PlayError('Elite Play paused. Your progress is saved.', 423, 'NOT_ELIGIBLE', {
      reasons: eligibility.reasons,
    });
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new PlayError('Round not found.', 404, 'ROUND_NOT_FOUND');
    const round = snap.data() as StoredRound;
    if (round.uid !== uid) throw new PlayError('Round not found.', 404, 'ROUND_NOT_FOUND');
    if (round.status === 'SUBMITTED') throw new PlayError('This round is already finished.', 409, 'ROUND_CLOSED');
    if (round.status === 'EXPIRED' || nowMs > round.expiresAtMs) {
      tx.set(ref, { status: 'EXPIRED' }, { merge: true });
      throw new PlayError('This round has expired. Start a new one.', 410, 'ROUND_EXPIRED');
    }
    if (round.status === 'PAUSED') {
      throw new PlayError('Round is paused. Resume before submitting answers.', 409, 'ROUND_PAUSED');
    }

    const existingAnswers = Array.isArray(round.answers) ? [...round.answers] : [];
    const byIdem = idempotencyKey ? existingAnswers.find((a) => a.idempotencyKey === idempotencyKey) : undefined;
    const byQuestion = existingAnswers.find((a) => a.questionId === questionId);
    if (byIdem || byQuestion) {
      const prior = byIdem ?? byQuestion!;
      return {
        roundId,
        replayed: true,
        accepted: true,
        late: prior.late === true,
        serverElapsedMs: prior.answeredMs,
        currentQuestionIndex: round.currentQuestionIndex ?? existingAnswers.length,
        nextQuestionDeadlineMs: round.questionDeadlineMs ?? nowMs + QUESTION_ANSWER_WINDOW_MS,
      };
    }

    if (!round.questions.some((q) => q.id === questionId)) {
      throw new PlayError('Question does not belong to this round.', 400, 'INVALID_QUESTION');
    }
    const idx = round.currentQuestionIndex ?? existingAnswers.length;
    const expected = round.questions[idx];
    if (!expected || expected.id !== questionId) {
      throw new PlayError('Answers must be submitted in the server-issued question order.', 409, 'INVALID_QUESTION_SEQUENCE', {
        expectedIndex: idx,
        expectedQuestionId: expected?.id ?? null,
      });
    }
    if (choiceIndex >= expected.options.length) {
      throw new PlayError('Selected choice is out of range for this question.', 400, 'INVALID_CHOICE');
    }

    const qStart = round.questionStartedAtMs ?? round.createdAtMs;
    const qDeadline = round.questionDeadlineMs ?? (qStart + QUESTION_ANSWER_WINDOW_MS);
    const serverElapsedMs = Math.max(0, nowMs - qStart + (round.pausedElapsedMs ?? 0));
    const late = nowMs > qDeadline;

    const record: AnswerInput = {
      questionId,
      choiceIndex,
      answeredMs: serverElapsedMs,
      late,
      ...(clientTelemetryMs !== undefined ? { clientTelemetryMs } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    existingAnswers.push(record);
    const nextIndex = idx + 1;
    const nextDeadline = nowMs + QUESTION_ANSWER_WINDOW_MS;

    tx.set(
      ref,
      {
        answers: existingAnswers,
        currentQuestionIndex: nextIndex,
        questionStartedAtMs: nowMs,
        questionDeadlineMs: nextDeadline,
        pausedElapsedMs: 0,
        progressAtMs: nowMs,
      },
      { merge: true }
    );

    return {
      roundId,
      replayed: false,
      accepted: true,
      late,
      serverElapsedMs,
      currentQuestionIndex: nextIndex,
      completedAllQuestions: nextIndex >= round.questions.length,
      nextQuestionDeadlineMs: nextIndex < round.questions.length ? nextDeadline : null,
    };
  });
}

function sanitizeAnswers(input: unknown, round: StoredRound, nowMs = Date.now()): AnswerInput[] {
  if (!Array.isArray(input)) throw new PlayError('answers must be an array.', 400, 'INVALID_ANSWERS');
  const validIds = new Set(round.questions.map((q) => q.id));
  const serverById = new Map((round.answers ?? []).map((a) => [a.questionId, a]));
  const out: AnswerInput[] = [];
  const seen = new Set<string>();

  // Preserve server-recorded sequential answers first; client cannot overwrite server timing or late flags.
  for (const q of round.questions) {
    const serverAns = serverById.get(q.id);
    if (serverAns) {
      out.push(serverAns);
      seen.add(q.id);
    }
  }

  // Fallback for legacy single-batch submit: clamp client telemetry strictly against real server active wall-clock time.
  const serverActiveRoundMs = Math.max(
    0,
    nowMs - round.createdAtMs - (round.totalPausedMs ?? 0)
  );
  const unrecordedBatch: Array<{ questionId: string; choiceIndex: number; clientMs: number }> = [];
  for (const raw of input.slice(0, 20)) {
    if (!raw || typeof raw !== 'object') continue;
    const a = raw as Record<string, unknown>;
    const questionId = typeof a.questionId === 'string' ? a.questionId : '';
    if (!validIds.has(questionId) || seen.has(questionId)) continue;
    const choiceIndex = Number.isInteger(a.choiceIndex) ? (a.choiceIndex as number) : -1;
    const clientMs = typeof a.answeredMs === 'number' && Number.isFinite(a.answeredMs) ? Math.max(0, Math.min(a.answeredMs, 600_000)) : 0;
    seen.add(questionId);
    unrecordedBatch.push({ questionId, choiceIndex, clientMs });
  }

  if (unrecordedBatch.length > 0) {
    const perQuestionServerAvg = serverActiveRoundMs / Math.max(1, unrecordedBatch.length);
    const totalClaimedMs = unrecordedBatch.reduce((acc, item) => acc + item.clientMs, 0);
    // If client claims more active time than actually elapsed on the server, or speed-hacks < MIN_HUMAN_ANSWER_MS
    const timeTampered = totalClaimedMs > serverActiveRoundMs + 2_000;
    for (const item of unrecordedBatch) {
      const authoritativeMs =
        perQuestionServerAvg < MIN_HUMAN_ANSWER_MS
          ? Math.round(perQuestionServerAvg)
          : timeTampered
            ? Math.min(item.clientMs, Math.round(perQuestionServerAvg))
            : item.clientMs;
      out.push({
        questionId: item.questionId,
        choiceIndex: item.choiceIndex,
        answeredMs: authoritativeMs,
        clientTelemetryMs: item.clientMs,
      });
    }
  }
  return out;
}

export async function submitRound(uid: string, roundId: string, input: unknown, nowMs = Date.now()) {
  const { ref, round } = await loadOwnedRound(uid, roundId);

  // Idempotent replay: a second submit returns the first result and awards nothing.
  if (round.status === 'SUBMITTED' && round.result) {
    return { roundId, replayed: true, ...publicRound(round) };
  }
  if (round.status === 'EXPIRED' || nowMs > round.expiresAtMs) {
    if (round.status !== 'EXPIRED') await ref.set({ status: 'EXPIRED' }, { merge: true });
    throw new PlayError('This round has expired. Start a new one.', 410, 'ROUND_EXPIRED');
  }

  // Safety re-check at the moment points are granted: a trip or movement blocks the award.
  const eligibility = await checkPlayEligibility(uid, round.audience, nowMs);
  if (!eligibility.canPlay) {
    await ref.set({ status: 'PAUSED', pausedAtMs: nowMs }, { merge: true });
    throw new PlayError('Elite Play paused. Your progress is saved.', 423, 'NOT_ELIGIBLE', { reasons: eligibility.reasons });
  }

  const bodyObj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const submitIdempotencyKey =
    typeof bodyObj.idempotencyKey === 'string' && bodyObj.idempotencyKey.trim()
      ? bodyObj.idempotencyKey.trim().slice(0, 100)
      : null;

  const statsRef = db.collection('elitePlayStats').doc(uid);
  const weekKey = weekKeyForDate(round.dateKey);
  const weeklyRef = db.collection('elitePlayWeekly').doc(`${weekKey}_${uid}`);
  const ledgerRef = db.collection('elitePlayLedger').doc(roundId);
  const privacySnap = await db.collection('users').doc(uid).collection('settings').doc('elitePlay').get();
  const privacy = privacySnap.data() ?? {};

  const outcome = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    const current = fresh.data() as StoredRound;
    if (current.status === 'SUBMITTED' && current.result) {
      return { replayed: true as const, round: current };
    }
    if (current.status === 'EXPIRED' || nowMs > current.expiresAtMs) {
      tx.set(ref, { status: 'EXPIRED' }, { merge: true });
      throw new PlayError('This round has expired. Start a new one.', 410, 'ROUND_EXPIRED');
    }

    // Never trust client-provided score/points/correct values; score strictly on backend inside tx.
    const answers = sanitizeAnswers(bodyObj.answers ?? [], current, nowMs);
    const score = scoreRound(
      current.questions.map((q) => ({ id: q.id, correctIndex: q.correctIndex, difficulty: q.difficulty as EliteDifficulty, category: q.category })),
      answers
    );

    const statsSnap = await tx.get(statsRef);
    const stats: StoredStats = { ...emptyStats(current.audience), ...(statsSnap.data() as Partial<StoredStats>) };
    const daily = stats.daily[current.dateKey] ?? { points: 0, rounds: 0 };
    const caps = applyDailyCaps({
      audience: current.audience,
      pointsToday: daily.points,
      roundsToday: daily.rounds,
      roundPoints: score.points,
    });
    const awarded = caps.awarded;

    const categoryKey = current.category === 'DAILY' ? 'DAILY' : current.category;
    const next: StoredStats = { ...stats };
    next.rounds = stats.rounds + 1;
    next.points = stats.points + awarded;
    next.updatedAtMs = nowMs;
    if (categoryKey !== 'DAILY') {
      next.categoryRounds = { ...stats.categoryRounds, [categoryKey]: (stats.categoryRounds[categoryKey] ?? 0) + 1 };
      if (score.perfect) {
        next.categoryPerfect = { ...stats.categoryPerfect, [categoryKey]: (stats.categoryPerfect[categoryKey] ?? 0) + 1 };
      }
      const stage = normalizePlayStage(current.difficulty);
      const pct = score.total > 0 && !score.suspicious ? Math.round((score.correct / score.total) * 100) : 0;
      const prevRec = stats.stageProgress?.[categoryKey] ?? {};
      const passed = score.total > 0 && !score.suspicious && score.correct / score.total >= STAGE_UNLOCK_PASS_RATIO;
      const nextRec: StageRecord = {
        easyPassed: prevRec.easyPassed === true || (stage === 'EASY' && passed),
        mediumPassed: prevRec.mediumPassed === true || (stage === 'MEDIUM' && passed),
        hardPassed: prevRec.hardPassed === true || (stage === 'HARD' && passed),
        bestPercent: {
          ...(prevRec.bestPercent ?? {}),
          [stage]: Math.max(prevRec.bestPercent?.[stage] ?? 0, pct),
        },
      };
      next.stageProgress = { ...(stats.stageProgress ?? {}), [categoryKey]: nextRec };
    } else {
      const counts = { ...stats.categoryRounds };
      const perfect = { ...stats.categoryPerfect };
      for (const r of current.questions) {
        counts[r.category] = (counts[r.category] ?? 0) + 1;
      }
      next.categoryRounds = counts;
      if (score.perfect) {
        for (const r of current.questions) perfect[r.category] = (perfect[r.category] ?? 0) + 1;
      }
      next.categoryPerfect = perfect;
    }
    if (current.mode === 'DAILY') {
      next.dailyChallengeCompleted = true;
      const passed = score.total > 0 && score.correct / score.total >= DAILY_CHALLENGE_PASS_RATIO;
      next.dailyChallengeWon = next.dailyChallengeWon || passed;
    }
    next.daily = {
      ...stats.daily,
      [current.dateKey]: { points: daily.points + awarded, rounds: daily.rounds + 1 },
    };

    const newlyUnlocked = newlyUnlockedAchievements(next, Object.keys(stats.achievements ?? {}));
    const achievements = { ...stats.achievements };
    for (const a of newlyUnlocked) achievements[a.id] = nowMs;
    next.achievements = achievements;
    const tier = tierForPoints(next.points, DEFAULT_TIER_THRESHOLDS).tier;

    const result: NonNullable<StoredRound['result']> = {
      total: score.total,
      correct: score.correct,
      unanswered: score.unanswered,
      flagged: score.flagged,
      suspicious: score.suspicious,
      perfect: score.perfect,
      points: score.points,
      awarded,
      capped: caps.capped,
      results: score.results,
      tier,
      newAchievements: newlyUnlocked.map((a) => a.id),
      submittedAtMs: nowMs,
    };

    tx.set(
      ref,
      { status: 'SUBMITTED', answers, result, submitIdempotencyKey },
      { merge: true }
    );
    tx.create(ledgerRef, {
      uid,
      roundId,
      audience: current.audience,
      points: awarded,
      dateKey: current.dateKey,
      createdAtMs: nowMs,
      submitIdempotencyKey,
      note: caps.capped ? 'DAILY_CAP_APPLIED' : 'ROUND_SCORED',
    });
    tx.set(statsRef, next);
    tx.set(
      weeklyRef,
      {
        weekKey,
        leaderboardKey: `${weekKey}_${current.audience}`,
        uid,
        audience: current.audience,
        points: FieldValue.increment(awarded),
        optIn: privacy.leaderboardOptIn === true,
        displayName: privacy.leaderboardOptIn === true && typeof privacy.displayName === 'string' ? privacy.displayName : null,
        updatedAtMs: nowMs,
      },
      { merge: true }
    );
    return { replayed: false as const, round: { ...current, status: 'SUBMITTED' as const, answers, result } };
  });

  return { roundId, replayed: outcome.replayed, ...publicRound(outcome.round) };
}

// ─── Daily challenge, summary, leaderboard, privacy ─────────────────────────

export async function getDailyChallenge(uid: string, nowMs = Date.now()) {
  const audience = await audienceForUid(uid);
  const date = todayKey(nowMs);
  const bank = await loadQuestionBank();
  const questions = pickDailyQuestions(bank, date, audience);
  const stats = await loadStats(uid, audience);
  const existing = await db.collection('elitePlayRounds').where('uid', '==', uid).where('dailyDate', '==', date).limit(1).get();
  const doc = existing.docs[0];
  return {
    date,
    audience,
    questionCount: questions.length,
    categories: questions.map((q) => q.category),
    passRatio: DAILY_CHALLENGE_PASS_RATIO,
    status: doc ? (doc.data().status === 'SUBMITTED' ? 'COMPLETED' : 'IN_PROGRESS') : 'AVAILABLE',
    roundId: doc ? doc.id : null,
    dailyChallengeWon: stats.dailyChallengeWon === true,
  };
}

export async function getSummary(uid: string, nowMs = Date.now()) {
  const audience = await audienceForUid(uid);
  const stats = await loadStats(uid, audience);
  const tier = tierForPoints(stats.points, DEFAULT_TIER_THRESHOLDS);
  const today = todayKey(nowMs);
  const recentSnap = await db
    .collection('elitePlayRounds')
    .where('uid', '==', uid)
    .orderBy('createdAtMs', 'desc')
    .limit(10)
    .get()
    .catch(() => null);
  const recent = (recentSnap?.docs ?? [])
    .map((d) => d.data() as StoredRound)
    .filter((r) => r.status === 'SUBMITTED' && r.result)
    .map((r) => ({
      category: r.category,
      difficulty: r.difficulty,
      correct: r.result!.correct,
      total: r.result!.total,
      points: r.result!.awarded,
      submittedAtMs: r.result!.submittedAtMs,
    }));
  const unlocked = stats.achievements ?? {};
  return {
    audience,
    points: stats.points,
    rounds: stats.rounds,
    tier: tier.tier,
    nextTier: tier.nextTier,
    pointsToNextTier: tier.pointsToNext,
    today: {
      date: today,
      points: stats.daily[today]?.points ?? 0,
      rounds: stats.daily[today]?.rounds ?? 0,
      pointCap: DAILY_LIMITS[audience].points,
      roundCap: DAILY_LIMITS[audience].rounds,
    },
    achievements: achievementsForAudience(audience).map((a) => ({
      id: a.id,
      title: a.title,
      description: a.description,
      unlocked: unlocked[a.id] !== undefined,
      unlockedAtMs: unlocked[a.id] ?? null,
    })),
    recent,
    categories: ELITE_PLAY_CATEGORIES.filter((c) => audience === 'PASSENGER' || CATEGORY_META[c].driverFriendly).map((c) => ({
      id: c,
      ...CATEGORY_META[c],
      rounds: stats.categoryRounds[c] ?? 0,
      stages: buildCategoryStages(stats.stageProgress?.[c]),
    })),
    stagesCatalogue: ELITE_PLAY_STAGES,
  };
}

export async function getLeaderboard(uid: string, audience: PlayAudience, nowMs = Date.now()) {
  const weekKey = weekKeyForDate(todayKey(nowMs));
  const key = `${weekKey}_${audience}`;
  const snap = await db
    .collection('elitePlayWeekly')
    .where('leaderboardKey', '==', key)
    .orderBy('points', 'desc')
    .limit(20)
    .get();
  let anonymousIndex = 0;
  const rows = snap.docs.map((d, i) => {
    const row = d.data();
    const isMe = row.uid === uid;
    if (!row.optIn) anonymousIndex += 1;
    return {
      rank: i + 1,
      name: row.optIn && row.displayName ? String(row.displayName) : `Elite Player ${anonymousIndex || i + 1}`,
      points: Number(row.points ?? 0),
      isMe,
    };
  });
  const mine = rows.find((r) => r.isMe) ?? null;
  return { weekKey, audience, rows: rows.map(({ isMe, ...r }) => r), me: mine ? { rank: mine.rank, points: mine.points } : null };
}

export async function getPrivacy(uid: string) {
  const snap = await db.collection('users').doc(uid).collection('settings').doc('elitePlay').get();
  const d = snap.data() ?? {};
  return { leaderboardOptIn: d.leaderboardOptIn === true, displayName: typeof d.displayName === 'string' ? d.displayName : '' };
}

export async function setPrivacy(uid: string, input: unknown) {
  if (!input || typeof input !== 'object') throw new PlayError('Body must be an object.', 400, 'INVALID_BODY');
  const body = input as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if (body.leaderboardOptIn !== undefined) {
    if (typeof body.leaderboardOptIn !== 'boolean') throw new PlayError('leaderboardOptIn must be true or false.', 400, 'INVALID_FIELD');
    patch.leaderboardOptIn = body.leaderboardOptIn;
  }
  if (body.displayName !== undefined) {
    const name = String(body.displayName ?? '').replace(/[^\p{L}\p{N} '-]/gu, '').trim().slice(0, 20);
    if (name.length < 2 && body.displayName !== '') throw new PlayError('Display name needs at least 2 letters or numbers.', 400, 'INVALID_FIELD');
    patch.displayName = name;
  }
  patch.updatedAt = FieldValue.serverTimestamp();
  await db.collection('users').doc(uid).collection('settings').doc('elitePlay').set(patch, { merge: true });

  // Keep this week's leaderboard row consistent with the new privacy choice (opt-out hides the name).
  const current = await getPrivacy(uid);
  const optIn = current.leaderboardOptIn;
  const audience = await audienceForUid(uid);
  const weekKey = weekKeyForDate(todayKey(Date.now()));
  await db
    .collection('elitePlayWeekly')
    .doc(`${weekKey}_${uid}`)
    .set(
      {
        optIn,
        displayName: optIn && current.displayName ? current.displayName : null,
        audience,
        leaderboardKey: `${weekKey}_${audience}`,
        uid,
      },
      { merge: true }
    );
  return current;
}

// ─── Admin content and config ───────────────────────────────────────────────

export async function upsertQuestion(adminUid: string, input: unknown) {
  if (!input || typeof input !== 'object') throw new PlayError('Body must be an object.', 400, 'INVALID_BODY');
  const body = input as Partial<EliteQuestion> & { id?: string };
  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim().slice(0, 80) : `q-${crypto.randomUUID()}`;
  const doc: EliteQuestion = {
    id,
    category: body.category as EliteCategory,
    difficulty: body.difficulty as EliteDifficulty,
    audience: (body.audience ?? 'BOTH') as EliteQuestion['audience'],
    text: String(body.text ?? '').trim().slice(0, 300),
    options: Array.isArray(body.options) ? body.options.map((o) => String(o).trim().slice(0, 120)) : [],
    correctIndex: Number(body.correctIndex),
    explanation: String(body.explanation ?? '').trim().slice(0, 400),
    language: 'en',
    status: body.status === 'INACTIVE' ? 'INACTIVE' : 'PUBLISHED',
    source: 'ELITE_GO_ORIGINAL',
  };
  if (!isValidQuestion(doc)) throw new PlayError('Question is invalid: check text, options, correct answer, category and difficulty.', 400, 'INVALID_QUESTION');
  if (!doc.explanation) throw new PlayError('Every question needs an explanation.', 400, 'INVALID_QUESTION');
  await db.collection('elitePlayQuestions').doc(id).set({ ...doc, updatedAt: FieldValue.serverTimestamp(), updatedBy: adminUid }, { merge: true });
  await db.collection('admin_audit_logs').add({ adminUid, action: 'ELITE_PLAY_QUESTION_UPSERT', targetId: id, timestamp: Date.now() });
  return doc;
}

export async function listAchievementCatalogue() {
  return ACHIEVEMENTS.map((a) => ({ id: a.id, title: a.title, audience: a.audience, description: a.description }));
}
