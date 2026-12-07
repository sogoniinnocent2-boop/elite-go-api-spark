import {
  BUILTIN_ELITE_QUESTIONS,
  ELITE_PLAY_CATEGORIES,
  ELITE_PLAY_STAGES,
  normalizePlayStage,
} from '../src/services/elitePlay/elitePlayContent';
import {
  ACHIEVEMENTS,
  DAILY_LIMITS,
  DIFFICULTY_MULTIPLIER,
  MAX_ROUND_POINTS,
  MIN_HUMAN_ANSWER_MS,
  POINTS_PER_CORRECT,
  SPEED_BONUS_POINTS,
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
  type PlayStats,
  type RoundQuestion,
} from '../src/services/elitePlay/elitePlayRules';

const q = (id: string, correctIndex = 0, difficulty: RoundQuestion['difficulty'] = 'BEGINNER'): RoundQuestion => ({
  id,
  correctIndex,
  difficulty,
  category: 'QUIZ',
});

const SLOW = 2_000;
const FAST = 100;

describe('Elite Play: scoring', () => {
  it('awards base points plus speed bonus scaled by difficulty for correct, human-paced answers', () => {
    const score = scoreRound([q('a', 1, 'INTERMEDIATE')], [{ questionId: 'a', choiceIndex: 1, answeredMs: SLOW }]);
    const expected = Math.round((POINTS_PER_CORRECT + SPEED_BONUS_POINTS) * DIFFICULTY_MULTIPLIER.INTERMEDIATE);
    expect(score.correct).toBe(1);
    expect(score.points).toBe(expected);
    expect(score.suspicious).toBe(false);
  });

  it('gives no speed bonus for answers faster than the human threshold', () => {
    const score = scoreRound([q('a', 0), q('b', 0), q('c', 0)], [
      { questionId: 'a', choiceIndex: 0, answeredMs: FAST },
      { questionId: 'b', choiceIndex: 0, answeredMs: SLOW },
      { questionId: 'c', choiceIndex: 0, answeredMs: SLOW },
    ]);
    // One flagged of three answered is not suspicious (needs >50%).
    expect(score.flagged).toBe(1);
    expect(score.results[0].awarded).toBe(POINTS_PER_CORRECT * DIFFICULTY_MULTIPLIER.BEGINNER);
    expect(score.suspicious).toBe(false);
  });

  it('scores wrong and unanswered questions at zero and counts them', () => {
    const score = scoreRound([q('a', 0), q('b', 0)], [{ questionId: 'a', choiceIndex: 3, answeredMs: SLOW }]);
    expect(score.correct).toBe(0);
    expect(score.unanswered).toBe(1);
    expect(score.points).toBe(0);
  });

  it('only counts the first answer for a question, so replays cannot double-score', () => {
    const score = scoreRound([q('a', 0)], [
      { questionId: 'a', choiceIndex: 0, answeredMs: SLOW },
      { questionId: 'a', choiceIndex: 0, answeredMs: SLOW },
    ]);
    expect(score.correct).toBe(1);
    expect(score.points).toBe(Math.round((POINTS_PER_CORRECT + SPEED_BONUS_POINTS) * DIFFICULTY_MULTIPLIER.BEGINNER));
  });

  it('zeroes a round where most answers are impossibly fast (anti-cheat)', () => {
    const questions = [q('a', 0), q('b', 0), q('c', 0)];
    const score = scoreRound(questions, questions.map((x) => ({ questionId: x.id, choiceIndex: 0, answeredMs: FAST })));
    expect(score.suspicious).toBe(true);
    expect(score.points).toBe(0);
    expect(score.results.every((r) => r.awarded === 0)).toBe(true);
  });

  it('treats an answer at exactly the threshold as human', () => {
    const score = scoreRound([q('a', 0)], [{ questionId: 'a', choiceIndex: 0, answeredMs: MIN_HUMAN_ANSWER_MS }]);
    expect(score.flagged).toBe(0);
  });

  it('caps a single round at MAX_ROUND_POINTS', () => {
    const questions = Array.from({ length: 30 }, (_, i) => q(`x${i}`, 0, 'EXPERT'));
    const score = scoreRound(questions, questions.map((x) => ({ questionId: x.id, choiceIndex: 0, answeredMs: SLOW })));
    expect(score.points).toBeLessThanOrEqual(MAX_ROUND_POINTS);
  });

  it('flags a perfect round only when it is not suspicious', () => {
    const questions = [q('a', 0), q('b', 0)];
    const slow = scoreRound(questions, questions.map((x) => ({ questionId: x.id, choiceIndex: 0, answeredMs: SLOW })));
    expect(slow.perfect).toBe(true);
  });
});

describe('Elite Play: daily caps', () => {
  it('never awards more than the daily point cap', () => {
    const result = applyDailyCaps({
      audience: 'DRIVER',
      pointsToday: DAILY_LIMITS.DRIVER.points - 10,
      roundsToday: 0,
      roundPoints: 100,
    });
    expect(result.awarded).toBe(10);
    expect(result.capped).toBe(true);
  });

  it('reports when the round limit has been reached', () => {
    const result = applyDailyCaps({
      audience: 'PASSENGER',
      pointsToday: 0,
      roundsToday: DAILY_LIMITS.PASSENGER.rounds,
      roundPoints: 20,
    });
    expect(result.roundLimitReached).toBe(true);
    expect(result.awarded).toBe(20);
  });
});

describe('Elite Play: tiers', () => {
  it('starts at Bronze with the next tier and points needed', () => {
    expect(tierForPoints(0)).toEqual({ tier: 'ELITE_BRONZE', nextTier: 'ELITE_SILVER', pointsToNext: 500 });
  });

  it('moves up at each threshold', () => {
    expect(tierForPoints(500).tier).toBe('ELITE_SILVER');
    expect(tierForPoints(1499).tier).toBe('ELITE_SILVER');
    expect(tierForPoints(1500).tier).toBe('ELITE_GOLD');
  });

  it('caps at Legend with no next tier', () => {
    expect(tierForPoints(10_000)).toEqual({ tier: 'ELITE_LEGEND', nextTier: null, pointsToNext: null });
  });
});

describe('Elite Play: achievements', () => {
  const baseStats: PlayStats = {
    audience: 'PASSENGER',
    rounds: 0,
    points: 0,
    categoryRounds: {},
    categoryPerfect: {},
    dailyChallengeCompleted: false,
    dailyChallengeWon: false,
  };

  it('has unique achievement ids', () => {
    const ids = ACHIEVEMENTS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('does not re-award an achievement the player already holds', () => {
    const stats: PlayStats = { ...baseStats, rounds: 1000, points: 100000, dailyChallengeCompleted: true, dailyChallengeWon: true };
    const everything = ACHIEVEMENTS.map((a) => a.id);
    expect(newlyUnlockedAchievements(stats, everything)).toEqual([]);
  });

  it('awards nothing to a brand-new player', () => {
    expect(newlyUnlockedAchievements(baseStats, [])).toEqual([]);
  });
});

describe('Elite Play: eligibility and safety gating', () => {
  it('lets a parked driver with no trip play', () => {
    const result = evaluatePlayEligibility('DRIVER', {
      role: 'DRIVER',
      accountSuspended: false,
      hasActiveTrip: false,
      mandatoryRestActive: false,
      drivingNow: false,
    });
    expect(result.canPlay).toBe(true);
  });

  it('blocks a driver while the vehicle is moving, on a trip or in mandatory rest', () => {
    const base = { role: 'DRIVER', accountSuspended: false, hasActiveTrip: false, mandatoryRestActive: false, drivingNow: false };
    expect(evaluatePlayEligibility('DRIVER', { ...base, drivingNow: true }).reasons.map((r) => r.code)).toContain('VEHICLE_MOVING');
    expect(evaluatePlayEligibility('DRIVER', { ...base, hasActiveTrip: true }).reasons.map((r) => r.code)).toContain('ACTIVE_TRIP');
    expect(evaluatePlayEligibility('DRIVER', { ...base, mandatoryRestActive: true }).reasons.map((r) => r.code)).toContain('MANDATORY_REST');
  });

  it('lets a passenger play during a trip but not when suspended', () => {
    const base = { role: 'PASSENGER', accountSuspended: false, hasActiveTrip: true, mandatoryRestActive: false, drivingNow: true };
    expect(evaluatePlayEligibility('PASSENGER', base).canPlay).toBe(true);
    expect(evaluatePlayEligibility('PASSENGER', { ...base, accountSuspended: true }).canPlay).toBe(false);
  });

  it('rejects a driver account trying to open the passenger game', () => {
    const result = evaluatePlayEligibility('PASSENGER', {
      role: 'DRIVER',
      accountSuspended: false,
      hasActiveTrip: false,
      mandatoryRestActive: false,
      drivingNow: false,
    });
    expect(result.reasons.map((r) => r.code)).toContain('WRONG_ROLE');
  });
});

describe('Elite Play: daily challenge determinism and weeks', () => {
  it('produces the same seed for the same date and different seeds for different dates', () => {
    expect(dailyChallengeSeed('2026-12-07')).toBe(dailyChallengeSeed('2026-12-07'));
    expect(dailyChallengeSeed('2026-12-07')).not.toBe(dailyChallengeSeed('2026-12-08'));
  });

  it('produces an identical sequence for the same seed, all within [0, 1)', () => {
    const a = seededRandom(dailyChallengeSeed('2026-12-07'));
    const b = seededRandom(dailyChallengeSeed('2026-12-07'));
    const seqA = Array.from({ length: 20 }, () => a());
    const seqB = Array.from({ length: 20 }, () => b());
    expect(seqA).toEqual(seqB);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('uses ISO week keys, including year boundaries', () => {
    expect(weekKeyForDate('2026-12-07')).toBe('2026-W50');
    expect(weekKeyForDate('2027-01-01')).toBe('2026-W53');
  });
});

describe('Elite Play: content bank, Easy/Medium/Hard stages & anti-repeat', () => {
  it('ships at least 10 distinct questions per stage for every category (210 total)', () => {
    expect(BUILTIN_ELITE_QUESTIONS.length).toBeGreaterThanOrEqual(210);
    const ids = BUILTIN_ELITE_QUESTIONS.map((item) => item.id);
    const texts = BUILTIN_ELITE_QUESTIONS.map((item) => item.text.trim().toLowerCase());
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(texts).size).toBe(texts.length);
    for (const cat of ELITE_PLAY_CATEGORIES) {
      for (const stage of ELITE_PLAY_STAGES) {
        const count = BUILTIN_ELITE_QUESTIONS.filter(
          (item) => item.category === cat && normalizePlayStage(item.difficulty) === stage
        ).length;
        expect(count).toBeGreaterThanOrEqual(10);
      }
    }
  });

  it('unlocks Medium after Easy and Hard after Medium cleanly', () => {
    expect(isStageUnlocked(null, 'EASY')).toBe(true);
    expect(isStageUnlocked(null, 'MEDIUM')).toBe(false);
    expect(isStageUnlocked(null, 'HARD')).toBe(false);
    expect(isStageUnlocked({ easyPassed: true }, 'MEDIUM')).toBe(true);
    expect(isStageUnlocked({ easyPassed: true }, 'HARD')).toBe(false);
    expect(isStageUnlocked({ easyPassed: true, mediumPassed: true }, 'HARD')).toBe(true);
    const view = buildCategoryStages({ easyPassed: true, bestPercent: { EASY: 80 } });
    expect(view.map((v) => ({ stage: v.stage, unlocked: v.unlocked, completed: v.completed, bestPercent: v.bestPercent }))).toEqual([
      { stage: 'EASY', unlocked: true, completed: true, bestPercent: 80 },
      { stage: 'MEDIUM', unlocked: true, completed: false, bestPercent: 0 },
      { stage: 'HARD', unlocked: false, completed: false, bestPercent: 0 },
    ]);
  });

  it('avoids recently seen questions until the pool is exhausted', () => {
    const pool = Array.from({ length: 8 }, (_, idx) => ({ id: `q-${idx}` }));
    const first = selectQuestionsWithoutRepeat(pool, [], 5, () => 0.3);
    const second = selectQuestionsWithoutRepeat(pool, first.map((x) => x.id), 3, () => 0.3);
    const overlap = second.filter((x) => first.some((f) => f.id === x.id));
    expect(overlap).toEqual([]);
  });
});
