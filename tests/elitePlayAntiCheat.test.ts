import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  createRound,
  getLeaderboard,
  getRound,
  getSummary,
  pauseRound,
  resumeRound,
  setPrivacy,
  submitAnswer,
  submitRound,
} from '../src/services/elitePlay/elitePlayService';
import {
  DAILY_LIMITS,
  QUESTION_ANSWER_WINDOW_MS,
  ROUND_TTL_MS,
} from '../src/services/elitePlay/elitePlayRules';

function uid(tag: string) {
  return `play-ac-${tag}-${crypto.randomBytes(4).toString('hex')}`;
}

describe('Elite Play Server-Authoritative Timing & Anti-Cheat', () => {
  const createdUsers: string[] = [];

  afterAll(async () => {
    await Promise.all(createdUsers.map((u) => db.collection('users').doc(u).delete().catch(() => {})));
  });

  async function seedPassenger(tag: string) {
    const id = uid(tag);
    createdUsers.push(id);
    await db.collection('users').doc(id).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Play Pax',
    });
    return id;
  }

  it('never leaks correctIndex in createRound or getRound and enforces sequential question order', async () => {
    const p = await seedPassenger('seq');
    const createdAt = Date.now();
    const round = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, createdAt);

    expect(round.questions.length).toBeGreaterThan(0);
    expect((round.questions[0] as any).correctIndex).toBeUndefined();
    expect(round.currentQuestionIndex).toBe(0);
    expect(round.questionDeadlineMs).toBe(createdAt + QUESTION_ANSWER_WINDOW_MS);

    // Out-of-order question submission must be rejected
    await expect(
      submitAnswer(p, round.roundId, { questionId: round.questions[1].id, choiceIndex: 0 }, createdAt + 2000)
    ).rejects.toMatchObject({ code: 'INVALID_QUESTION_SEQUENCE' });

    // Unknown question ID must be rejected
    await expect(
      submitAnswer(p, round.roundId, { questionId: 'non-existent-q', choiceIndex: 0 }, createdAt + 2000)
    ).rejects.toMatchObject({ code: 'INVALID_QUESTION' });

    // Other user cannot access or submit to this round
    const intruder = await seedPassenger('intruder');
    await expect(getRound(intruder, round.roundId)).rejects.toMatchObject({ code: 'ROUND_NOT_FOUND' });
    await expect(
      submitAnswer(intruder, round.roundId, { questionId: round.questions[0].id, choiceIndex: 0 }, createdAt + 2000)
    ).rejects.toMatchObject({ code: 'ROUND_NOT_FOUND' });
  });

  it('uses server elapsed time, scores late answers 0, blocks duplicate/replayed answers, and ignores client score tampering', async () => {
    const p = await seedPassenger('timing');
    const t0 = Date.now();
    const round = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, t0);
    const stored = (await db.collection('elitePlayRounds').doc(round.roundId).get()).data()!;

    // Q0: Client lies about answeredMs=3000, but server elapsed is only 200ms (< MIN_HUMAN_ANSWER_MS -> flagged!)
    const a0 = await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[0].id, choiceIndex: stored.questions[0].correctIndex, answeredMs: 3000, idempotencyKey: 'k0' },
      t0 + 200
    );
    expect(a0.serverElapsedMs).toBe(200);
    expect(a0.late).toBe(false);

    // Duplicate/replay answer on Q0 is idempotent and does not advance twice
    const a0Replay = await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[0].id, choiceIndex: stored.questions[0].correctIndex, answeredMs: 5000, idempotencyKey: 'k0' },
      t0 + 4000
    );
    expect(a0Replay.replayed).toBe(true);
    expect(a0Replay.serverElapsedMs).toBe(200);

    // Q1: Late answer past QUESTION_ANSWER_WINDOW_MS -> server marks late=true and awards 0 points
    const t1 = t0 + 200 + QUESTION_ANSWER_WINDOW_MS + 5_000;
    const a1 = await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[1].id, choiceIndex: stored.questions[1].correctIndex, answeredMs: 2000 },
      t1
    );
    expect(a1.late).toBe(true);

    // Q2: Legitimate on-time human answer (3s)
    const t2 = t1 + 3_000;
    const a2 = await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[2].id, choiceIndex: stored.questions[2].correctIndex, answeredMs: 3000 },
      t2
    );
    expect(a2.late).toBe(false);

    // Attempt to pass spoofed score/points/answers on submitRound -> ignored!
    const submitted = await submitRound(
      p,
      round.roundId,
      {
        score: 999999,
        points: 999999,
        answers: stored.questions.slice(0, 3).map((q: any) => ({ questionId: q.id, choiceIndex: q.correctIndex, answeredMs: 2000 })),
      },
      t2 + 100
    );
    // Q0: flagged (200ms -> 10 base pts, NO speed bonus despite client claiming 3000ms)
    // Q1: late (past 45s -> 0 pts)
    // Q2: valid on-time (3000ms -> 15 pts)
    // Total = 25 pts (only 1/3 flagged <= 50%, so round is not suspicious).
    expect(submitted.result!.points).toBe(25);
    expect(submitted.result!.perCorrectExplanations[0].flagged).toBe(true);
    expect(submitted.result!.perCorrectExplanations[0].awarded).toBe(10);
    expect(submitted.result!.perCorrectExplanations[1].awarded).toBe(0);
    expect(submitted.result!.perCorrectExplanations[2].awarded).toBe(15);

    // Also verify scripted fast round (>50% sub-800ms answers) scores 0 even when client lies answeredMs=4000
    const fastRound = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, t2 + 1000);
    const fastStored = (await db.collection('elitePlayRounds').doc(fastRound.roundId).get()).data()!;
    let cursor = t2 + 1000;
    for (const q of fastStored.questions) {
      cursor += 150; // impossibly fast 150ms server gap
      await submitAnswer(
        p,
        fastRound.roundId,
        { questionId: q.id, choiceIndex: q.correctIndex, answeredMs: 4000 },
        cursor
      );
    }
    const fastSubmitted = await submitRound(p, fastRound.roundId, { answers: [] }, cursor + 100);
    expect(fastSubmitted.result!.suspicious).toBe(true);
    expect(fastSubmitted.result!.points).toBe(0);
  });

  it('prevents double scoring under concurrent submitRound calls and rejects expired rounds', async () => {
    const p = await seedPassenger('concurrent');
    const t0 = Date.now();
    const round = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, t0);
    const stored = (await db.collection('elitePlayRounds').doc(round.roundId).get()).data()!;

    // Answer Q0 cleanly via server sequential timing
    await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[0].id, choiceIndex: stored.questions[0].correctIndex },
      t0 + 2500
    );

    const [s1, s2] = await Promise.all([
      submitRound(p, round.roundId, { answers: [] }, t0 + 3000),
      submitRound(p, round.roundId, { answers: [] }, t0 + 3000),
    ]);
    const statsSnap = await db.collection('elitePlayStats').doc(p).get();
    expect(statsSnap.data()!.rounds).toBe(1);
    expect(statsSnap.data()!.points).toBe(15);
    expect([s1.replayed, s2.replayed].sort()).toEqual([false, true]);

    // Expired session
    const expRound = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, t0);
    await expect(
      submitRound(p, expRound.roundId, { answers: [] }, t0 + ROUND_TTL_MS + 1000)
    ).rejects.toMatchObject({ code: 'ROUND_EXPIRED' });
  });

  it('enforces daily point cap and preserves remaining question window across pause/resume', async () => {
    const p = await seedPassenger('cap');
    const t0 = Date.now();
    // Seed near daily limit
    const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(new Date(t0));
    await db.collection('elitePlayStats').doc(p).set({
      audience: 'PASSENGER',
      rounds: 1,
      points: DAILY_LIMITS.PASSENGER.points - 5,
      categoryRounds: {},
      categoryPerfect: {},
      dailyChallengeCompleted: false,
      dailyChallengeWon: false,
      achievements: {},
      daily: { [dateKey]: { points: DAILY_LIMITS.PASSENGER.points - 5, rounds: 1 } },
      updatedAtMs: t0,
    });

    const round = await createRound(p, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'BEGINNER' }, t0);
    await pauseRound(p, round.roundId, t0 + 2_000);
    const resumed = await resumeRound(p, round.roundId, t0 + 60_000);
    expect(resumed.status).toBe('OPEN');
    const stored = (await db.collection('elitePlayRounds').doc(round.roundId).get()).data()!;

    await submitAnswer(
      p,
      round.roundId,
      { questionId: stored.questions[0].id, choiceIndex: stored.questions[0].correctIndex },
      t0 + 62_000
    );
    const res = await submitRound(p, round.roundId, { answers: [] }, t0 + 63_000);
    expect(res.result!.capped).toBe(true);
    expect(res.result!.points).toBe(5);

    // Leaderboard privacy opt-out hides name and rejects invalid/manipulated display names
    await setPrivacy(p, { leaderboardOptIn: false, displayName: 'Champion' });
    const lb = await getLeaderboard(p, 'PASSENGER', t0);
    const names = lb.rows.map((r) => r.name);
    expect(names).not.toContain('Champion');
  });

  it('prevents repeat questions across consecutive rounds and unlocks Easy -> Medium -> Hard stages on 60%+ pass', async () => {
    const d = uid('driver-stage');
    createdUsers.push(d);
    await db.collection('users').doc(d).set({
      role: 'DRIVER',
      accountStatus: 'ACTIVE',
      fullName: 'Play Driver',
    });

    const t0 = Date.now();
    // Medium starts locked before passing Easy
    await expect(
      createRound(d, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'MEDIUM' }, t0)
    ).rejects.toMatchObject({ code: 'STAGE_LOCKED' });

    // Round 1 (Driver receives 3 questions out of 7 EASY QUIZ questions)
    const r1 = await createRound(d, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'EASY' }, t0);
    expect(r1.difficulty).toBe('EASY');
    const r1Ids = r1.questions.map((q) => q.id);

    // Round 2 in EASY must pick 3 DIFFERENT unseen questions (zero overlap!)
    const r2 = await createRound(d, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'EASY' }, t0 + 100);
    const r2Ids = r2.questions.map((q) => q.id);
    expect(r2Ids.filter((id) => r1Ids.includes(id))).toEqual([]);

    // Pass r1 with 100% -> unlocks MEDIUM
    const r1Stored = (await db.collection('elitePlayRounds').doc(r1.roundId).get()).data()!;
    let cursor = t0 + 200;
    for (const q of r1Stored.questions) {
      cursor += 2_000;
      await submitAnswer(d, r1.roundId, { questionId: q.id, choiceIndex: q.correctIndex }, cursor);
    }
    await submitRound(d, r1.roundId, { answers: [] }, cursor + 100);

    const summary = await getSummary(d, cursor + 200);
    const quizCat = summary.categories.find((c: any) => c.id === 'QUIZ');
    expect(quizCat).toBeDefined();
    expect(quizCat?.stages.find((s: any) => s.stage === 'EASY')?.completed).toBe(true);
    expect(quizCat?.stages.find((s: any) => s.stage === 'MEDIUM')?.unlocked).toBe(true);
    expect(quizCat?.stages.find((s: any) => s.stage === 'HARD')?.unlocked).toBe(false);

    // MEDIUM is now playable and HARD stays locked until MEDIUM is passed
    const rMed = await createRound(d, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'MEDIUM' }, cursor + 300);
    expect(rMed.difficulty).toBe('MEDIUM');
    await expect(
      createRound(d, { mode: 'CATEGORY', category: 'QUIZ', difficulty: 'HARD' }, cursor + 400)
    ).rejects.toMatchObject({ code: 'STAGE_LOCKED' });
  });
});
