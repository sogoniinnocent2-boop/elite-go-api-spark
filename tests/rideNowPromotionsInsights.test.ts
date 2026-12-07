import {
  bestAccountDiscount,
  type AccountDiscountCandidate,
} from '../src/services/passengerPromotionsService';
import {
  buildRideOptionInsights,
  discountPercentDisplay,
  estimatePickupMinutes,
  rideOptionLabels,
} from '../src/services/pricing/rideOptionInsights';
import {
  isReferralCodeFormat,
  normalizeReferralCode,
  passengerReferralRewardSummary,
} from '../src/services/growth/growthProgramService';
import { DEFAULT_GROWTH_CONFIG } from '../src/services/growth/growthPolicy';

describe('Ride Now discount percent display', () => {
  it('floors so badges never overstate savings', () => {
    expect(discountPercentDisplay(1999, 10_000)).toBe(19);
    expect(discountPercentDisplay(2500, 10_000)).toBe(25);
    expect(discountPercentDisplay(0, 10_000)).toBe(0);
    expect(discountPercentDisplay(500, 0)).toBe(0);
  });
});

describe('Pickup ETA estimate', () => {
  it('returns null without a nearest driver and bounds minutes', () => {
    expect(estimatePickupMinutes(null)).toBeNull();
    expect(estimatePickupMinutes(-1)).toBeNull();
    const near = estimatePickupMinutes(0.5);
    expect(near).toBeGreaterThanOrEqual(2);
    expect(estimatePickupMinutes(200)).toBeLessThanOrEqual(90);
  });
});

describe('Ride option labels', () => {
  it('never labels unavailable options and uses each label once', () => {
    const labels = rideOptionLabels([
      { id: 'standard', available: true, fareCents: 12_600, discountCents: 0, etaMinutes: 8 },
      { id: 'comfort', available: true, fareCents: 15_000, discountCents: 3_000, etaMinutes: 6 },
      { id: 'faster', available: true, fareCents: 18_000, discountCents: 0, etaMinutes: 4 },
      { id: 'xl', available: true, fareCents: 22_000, discountCents: 0, etaMinutes: 12, specialty: true },
      { id: 'female_only', available: false, fareCents: 14_000, discountCents: 5_000, etaMinutes: 3, specialty: true },
    ]);
    expect(labels.get('female_only')).toEqual([]);
    const flat = [...labels.values()].flat();
    expect(flat.filter((l) => l === 'FASTEST_PICKUP')).toHaveLength(1);
    expect(flat.filter((l) => l === 'RECOMMENDED')).toHaveLength(1);
    expect(flat.filter((l) => l === 'BEST_VALUE')).toHaveLength(1);
    expect(labels.get('faster')).toContain('FASTEST_PICKUP');
    expect(labels.get('comfort')).toContain('BEST_VALUE');
  });

  it('builds percentOff alongside labels', () => {
    const rows = buildRideOptionInsights([
      { id: 'standard', available: true, fareCents: 10_000, discountCents: 1_500, etaMinutes: 7 },
      { id: 'comfort', available: true, fareCents: 12_000, discountCents: 0, etaMinutes: 9 },
    ]);
    expect(rows.find((r) => r.id === 'standard')?.percentOff).toBe(15);
    expect(rows.find((r) => r.id === 'comfort')?.percentOff).toBe(0);
  });
});

describe('bestAccountDiscount', () => {
  const base = (over: Partial<AccountDiscountCandidate>): AccountDiscountCandidate => ({
    source: 'SAVED_CODE',
    title: 'Code',
    code: 'SAVE10',
    promotionId: 'p1',
    discountCents: 1000,
    originalFareCents: 10_000,
    payableCents: 9000,
    percentOff: 10,
    fundingSource: 'ELITE_GO',
    explanation: 'ok',
    expiresAt: null,
    ...over,
  });

  it('picks the highest discount cents and does not stack', () => {
    const best = bestAccountDiscount([
      base({ code: 'A', discountCents: 800, payableCents: 9200 }),
      base({ code: 'B', discountCents: 1500, payableCents: 8500, source: 'GROWTH', title: 'Welcome' }),
      base({ code: 'C', discountCents: 1200, payableCents: 8800 }),
    ]);
    expect(best?.discountCents).toBe(1500);
    expect(best?.source).toBe('GROWTH');
  });

  it('breaks ties by earlier expiry then prefers growth', () => {
    const best = bestAccountDiscount([
      base({ code: 'LATE', discountCents: 1000, expiresAt: 2_000, source: 'SAVED_CODE' }),
      base({ code: null, discountCents: 1000, expiresAt: 1_000, source: 'GROWTH', title: 'Welcome' }),
    ]);
    expect(best?.source).toBe('GROWTH');
    expect(best?.expiresAt).toBe(1_000);
  });
});

describe('Referral code helpers', () => {
  it('normalizes whitespace and case', () => {
    expect(normalizeReferralCode(' elitep 1a2b3c ')).toBe('ELITEP1A2B3C');
  });

  it('accepts growth and legacy formats', () => {
    expect(isReferralCodeFormat('ELITEP-ABC123')).toBe(true);
    expect(isReferralCodeFormat('EG-ABCDEF12')).toBe(true);
    expect(isReferralCodeFormat('no')).toBe(false);
  });

  it('only promises a reward that is configured', () => {
    expect(passengerReferralRewardSummary({ ...DEFAULT_GROWTH_CONFIG, passengerReferralEnabled: false })).toBeNull();
    const summary = passengerReferralRewardSummary(DEFAULT_GROWTH_CONFIG);
    expect(summary).toContain(`${DEFAULT_GROWTH_CONFIG.passengerReferralPercent}%`);
  });
});
