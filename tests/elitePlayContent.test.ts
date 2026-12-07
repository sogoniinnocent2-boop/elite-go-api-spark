import {
  BUILTIN_ELITE_QUESTIONS,
  ELITE_PLAY_CATEGORIES,
  ELITE_PLAY_DIFFICULTIES,
  CATEGORY_META,
  builtinQuestionById,
} from '../src/services/elitePlay/elitePlayContent';

describe('Elite Play built-in question bank', () => {
  it('has unique ids', () => {
    const ids = BUILTIN_ELITE_QUESTIONS.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has at least one published question in every category', () => {
    for (const category of ELITE_PLAY_CATEGORIES) {
      const count = BUILTIN_ELITE_QUESTIONS.filter((q) => q.category === category && q.status === 'PUBLISHED').length;
      expect(count).toBeGreaterThan(0);
    }
  });

  it('keeps every question well-formed: four distinct options, valid answer index, known difficulty', () => {
    for (const q of BUILTIN_ELITE_QUESTIONS) {
      expect(q.options).toHaveLength(4);
      expect(new Set(q.options).size).toBe(4);
      expect(q.correctIndex).toBeGreaterThanOrEqual(0);
      expect(q.correctIndex).toBeLessThan(q.options.length);
      expect(ELITE_PLAY_DIFFICULTIES).toContain(q.difficulty);
      expect(q.text.trim().length).toBeGreaterThan(5);
      expect(q.explanation.trim().length).toBeGreaterThan(5);
      expect(q.source).toBe('ELITE_GO_ORIGINAL');
    }
  });

  it('keeps all question text free of markup', () => {
    for (const q of BUILTIN_ELITE_QUESTIONS) {
      expect(q.text).not.toMatch(/<[a-z]/i);
      expect(q.explanation).not.toMatch(/<[a-z]/i);
      for (const option of q.options) expect(option).not.toMatch(/<[a-z]/i);
    }
  });

  it('gives each category a driver-friendly, non-empty title and subtitle', () => {
    for (const category of ELITE_PLAY_CATEGORIES) {
      expect(CATEGORY_META[category].title.length).toBeGreaterThan(0);
      expect(CATEGORY_META[category].subtitle.length).toBeGreaterThan(0);
    }
  });

  it('looks up built-in questions by id', () => {
    const first = BUILTIN_ELITE_QUESTIONS[0];
    expect(builtinQuestionById(first.id)?.id).toBe(first.id);
    expect(builtinQuestionById('missing-id')).toBeUndefined();
  });
});
