import { describe, it, expect } from '@jest/globals';
import {
  generateStatementNumber,
  getAnnualPeriod,
  getDailyPeriod,
  getMonthlyPeriod,
  needsOpenPeriodRevision,
} from '../src/services/statementService';

const figures = {
  grossEarningsCents: 29600,
  commissionCents: 0,
  tipsCents: 0,
  cashCommissionOwedCents: 2960,
  withdrawalsCents: 0,
  withdrawalFeesCents: 0,
  adjustmentsCents: 0,
  reversalsCents: 0,
  tripCount: 2,
};

describe('Statement numbers use the Johannesburg calendar day', () => {
  it('daily statement for 7 Dec is numbered 20261207', () => {
    const { start } = getDailyPeriod(new Date('2026-12-07T10:00:00Z').getTime());
    expect(generateStatementNumber('DAILY', 'driver-1', start)).toMatch(/^EG-D-20261207-[0-9A-F]{4}$/);
  });

  it('annual statement for 2026 is numbered 20260101', () => {
    const { start } = getAnnualPeriod(new Date('2026-12-07T10:00:00Z').getTime());
    expect(generateStatementNumber('ANNUAL', 'driver-1', start)).toMatch(/^EG-A-20260101-/);
  });

  it('monthly statement keeps its first-of-month date', () => {
    const { start } = getMonthlyPeriod(new Date('2026-11-05T10:00:00Z').getTime());
    expect(generateStatementNumber('MONTHLY', 'driver-1', start)).toMatch(/^EG-M-20261001-/);
  });
});

describe('needsOpenPeriodRevision', () => {
  const { start, end } = getDailyPeriod(new Date('2026-12-07T10:00:00Z').getTime());

  it('revises an open-period statement after a new trip is recorded', () => {
    const existing = { ...figures, periodEnd: end, createdAt: start + 3600_000 };
    const current = { ...figures, grossEarningsCents: 52500, cashCommissionOwedCents: 5250, tripCount: 3 };
    expect(needsOpenPeriodRevision(existing, current)).toBe(true);
  });

  it('keeps an open-period statement when the ledger has not changed', () => {
    const existing = { ...figures, periodEnd: end, createdAt: start + 3600_000 };
    expect(needsOpenPeriodRevision(existing, { ...figures })).toBe(false);
  });

  it('never revises a statement issued after its period closed', () => {
    const existing = { ...figures, periodEnd: end, createdAt: end + 1 };
    const current = { ...figures, grossEarningsCents: 1, tripCount: 9 };
    expect(needsOpenPeriodRevision(existing, current)).toBe(false);
  });
});
