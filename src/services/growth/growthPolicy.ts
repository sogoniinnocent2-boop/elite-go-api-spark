/**
 * Pure policies & calculations for Elite Go Growth, Rewards, Loyalty & Month-End Driver Care.
 * All money amounts are integer cents (ZAR). Never grants client-computed rewards.
 * M29: server-authoritative campaign defaults aligned to product directive.
 */

export type DriverLoyaltyTier = 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM';

export interface DriverLoyaltyTierRule {
  tier: DriverLoyaltyTier;
  minTrips: number;
  maxTrips: number | null;
  benefits: string[];
}

/** Base used when computing driver campaign % bonuses (integer cents). Commission rates stay untouched. */
export type GrowthBonusBase = 'GROSS_FARE' | 'DRIVER_NET';

export interface MidMonthMomentumTiers {
  bronzeTrips: number;
  silverTrips: number;
  goldTrips: number;
  bronzeRewardCents: number;
  silverRewardCents: number;
  goldRewardCents: number;
}

export interface GrowthProgramConfig {
  // Part 1 — Card Payment Champion (new drivers: N card trips → +% on later card trips)
  newDriverEnabled: boolean;
  newDriverTripTarget: number;
  newDriverCardRewardPercent: number;
  /** Only CARD trips count toward the unlock target when true (directive default). */
  newDriverCountCardTripsOnly: boolean;
  /** GROSS_FARE vs DRIVER_NET — default DRIVER_NET so bonuses sit on top of commission, not inside it. */
  newDriverBonusBase: GrowthBonusBase;
  newDriverMaxRewardPerTripCents: number;
  newDriverMaxTotalRewardCents: number | null;
  newDriverRewardDurationDays: number | null;
  newDriverRequireVerified: boolean;

  // Part 1b — Elite Pay Champion (N Elite Pay / TOKENS trips → +%)
  elitePayChampionEnabled: boolean;
  elitePayChampionTripTarget: number;
  elitePayChampionRewardPercent: number;
  elitePayChampionBonusBase: GrowthBonusBase;
  elitePayChampionMaxRewardPerTripCents: number;
  elitePayChampionMaxTotalRewardCents: number | null;

  // Part 2 — Driver Referral (percent + optional flat R250 after 50 trips)
  driverReferralEnabled: boolean;
  driverReferralTripTarget: number;
  driverReferralCardRewardPercent: number;
  driverReferralRewardBasis: 'REFERRER_CARD_TRIPS' | 'REFERRED_CARD_TRIPS';
  driverReferralMaxPerTripCents: number;
  /** Flat one-time referrer reward after referred driver completes target trips + verification. */
  driverReferralFlatRewardEnabled: boolean;
  driverReferralFlatRewardCents: number;

  // Part 3 — Passenger Welcome Promo (server-authoritative channels)
  passengerWelcomeEnabled: boolean;
  passengerWelcomeElitePayPercent: number;
  passengerWelcomeElitePayLimit: number;
  passengerWelcomeCardPercent: number;
  passengerWelcomeCardLimit: number;
  /** Cash welcome is DISABLED by default; Admin cannot enable until cashWelcomePolicyConflictResolved. */
  passengerWelcomeCashEnabled: boolean;
  passengerWelcomeCashPercent: number;
  passengerWelcomeCashLimit: number;
  passengerWelcomeMaxDiscountCents: number;
  passengerWelcomeExpiryDays: number | null;
  /** Explicit policy flag required before Admin may activate cash welcome promotions. */
  cashWelcomePolicyConflictResolved: boolean;

  // Part 4 — Passenger Referral Promo
  passengerReferralEnabled: boolean;
  passengerReferralPercent: number;
  passengerReferralTripLimit: number;
  passengerReferralAllowedMethods: Array<'CARD' | 'CASH' | 'PAYSHAP' | 'ELITE_PAY'>;
  passengerReferralMaxDiscountCents: number;
  /** Ride credit for the passenger who invited a friend, after the friend's first qualifying ride. Off by default. */
  passengerReferrerRewardEnabled: boolean;
  passengerReferrerRewardCents: number;
  passengerReferrerMinFareCents: number;
  passengerReferrerMaxRewardsPerUser: number;
  /** Total credit this programme may issue; null = no programme cap. */
  passengerReferrerBudgetCents: number | null;
  /** Attribution is accepted only this many days after the account was created. */
  passengerReferralClaimWindowDays: number;

  // Part 5 — Loyalty Tiers & Milestones
  driverLoyaltyTiers: DriverLoyaltyTierRule[];
  passengerLoyaltyEvery10VoucherCents: number;
  passengerLoyaltyEvery20PercentOff: number;
  passengerBirthdayPercentOff: number;
  passengerReturnInactivityDays: number;
  passengerReturnPercentOff: number;

  // Part 5b — Mid-Month Momentum (configurable Bronze / Silver / Gold trip tiers)
  midMonthMomentumEnabled: boolean;
  midMonthMomentum: MidMonthMomentumTiers;

  // Part 6 — Driver Care safety caps
  emergencyAssistanceMaxCents: number;
  emergencyAssistanceMinDriverTrips: number;
  monthEndDispatchPrioritySupported: boolean;

  // M28 hourly banner display hints (server-authored; client enforces cooldown locally)
  announcementClientCooldownMinutes: number;
  announcementVisibleSeconds: number;

  updatedAt: number;
  updatedByUid: string | null;
}

export const DEFAULT_DRIVER_LOYALTY_TIERS: DriverLoyaltyTierRule[] = [
  {
    tier: 'BRONZE',
    minTrips: 0,
    maxTrips: 99,
    benefits: ['Welcome rewards tracking', 'Access to Elite Driver Care tools'],
  },
  {
    tier: 'SILVER',
    minTrips: 100,
    maxTrips: 299,
    benefits: ['Monthly recognition badge', 'Eligible seasonal reward campaigns'],
  },
  {
    tier: 'GOLD',
    minTrips: 300,
    maxTrips: 699,
    benefits: ['Priority support routing', 'Additional loyalty reward opportunities'],
  },
  {
    tier: 'PLATINUM',
    minTrips: 700,
    maxTrips: null,
    benefits: ['Premium recognition', 'Priority support & top-tier eligible benefits'],
  },
];

export const DEFAULT_MID_MONTH_MOMENTUM: MidMonthMomentumTiers = {
  bronzeTrips: 20,
  silverTrips: 35,
  goldTrips: 50,
  bronzeRewardCents: 5_000, // R50
  silverRewardCents: 10_000, // R100
  goldRewardCents: 20_000, // R200
};

export const DEFAULT_GROWTH_CONFIG: GrowthProgramConfig = {
  // Card Payment Champion — new drivers, 50 CARD trips, +4% on DRIVER_NET
  newDriverEnabled: true,
  newDriverTripTarget: 50,
  newDriverCardRewardPercent: 4,
  newDriverCountCardTripsOnly: true,
  newDriverBonusBase: 'DRIVER_NET',
  newDriverMaxRewardPerTripCents: 25_000, // R250 max per trip cap
  newDriverMaxTotalRewardCents: null,
  newDriverRewardDurationDays: null,
  newDriverRequireVerified: true,

  // Elite Pay Champion — 50 Elite Pay trips, +5%
  elitePayChampionEnabled: true,
  elitePayChampionTripTarget: 50,
  elitePayChampionRewardPercent: 5,
  elitePayChampionBonusBase: 'DRIVER_NET',
  elitePayChampionMaxRewardPerTripCents: 25_000,
  elitePayChampionMaxTotalRewardCents: null,

  driverReferralEnabled: true,
  driverReferralTripTarget: 50,
  driverReferralCardRewardPercent: 2,
  driverReferralRewardBasis: 'REFERRER_CARD_TRIPS',
  driverReferralMaxPerTripCents: 15_000, // R150 max per trip cap
  driverReferralFlatRewardEnabled: true,
  driverReferralFlatRewardCents: 25_000, // R250 flat after 50 referred trips

  passengerWelcomeEnabled: true,
  passengerWelcomeElitePayPercent: 50,
  passengerWelcomeElitePayLimit: 3,
  passengerWelcomeCardPercent: 30,
  passengerWelcomeCardLimit: 2,
  passengerWelcomeCashEnabled: false,
  passengerWelcomeCashPercent: 20,
  passengerWelcomeCashLimit: 3,
  passengerWelcomeMaxDiscountCents: 20_000, // R200 max discount per trip
  passengerWelcomeExpiryDays: null,
  cashWelcomePolicyConflictResolved: false,

  passengerReferralEnabled: true,
  passengerReferralPercent: 30,
  passengerReferralTripLimit: 3,
  passengerReferralAllowedMethods: ['CARD', 'ELITE_PAY'],
  passengerReferralMaxDiscountCents: 15_000, // R150 max discount per trip
  passengerReferrerRewardEnabled: false,
  passengerReferrerRewardCents: 2_000, // R20 ride credit
  passengerReferrerMinFareCents: 5_000, // R50 qualifying fare
  passengerReferrerMaxRewardsPerUser: 20,
  passengerReferrerBudgetCents: null,
  passengerReferralClaimWindowDays: 14,

  driverLoyaltyTiers: DEFAULT_DRIVER_LOYALTY_TIERS,
  passengerLoyaltyEvery10VoucherCents: 2_500, // R25
  passengerLoyaltyEvery20PercentOff: 25,
  passengerBirthdayPercentOff: 30,
  passengerReturnInactivityDays: 30,
  passengerReturnPercentOff: 20,

  midMonthMomentumEnabled: true,
  midMonthMomentum: DEFAULT_MID_MONTH_MOMENTUM,

  emergencyAssistanceMaxCents: 150_000, // R1,500 voluntary support cap
  emergencyAssistanceMinDriverTrips: 10,
  monthEndDispatchPrioritySupported: false,

  announcementClientCooldownMinutes: 60,
  announcementVisibleSeconds: 30,

  updatedAt: 0,
  updatedByUid: null,
};

export type GrowthPaymentChannel = 'CARD' | 'CASH' | 'PAYSHAP' | 'ELITE_PAY' | 'UNKNOWN';

export function resolveGrowthPaymentChannel(
  paymentMethod: unknown,
  paymentProvider: unknown
): GrowthPaymentChannel {
  if (paymentMethod === 'TOKENS' || paymentMethod === 'ELITE_PAY' || paymentProvider === 'ELITE_PAY') {
    return 'ELITE_PAY';
  }
  if (paymentMethod === 'CASH') return 'CASH';
  if (paymentMethod === 'ELECTRONIC') {
    if (paymentProvider === 'CARD') return 'CARD';
    if (paymentProvider === 'PAYSHAP') return 'PAYSHAP';
  }
  if (paymentMethod === 'CARD' || paymentProvider === 'CARD') return 'CARD';
  if (paymentMethod === 'PAYSHAP' || paymentProvider === 'PAYSHAP') return 'PAYSHAP';
  return 'UNKNOWN';
}

export function isEligibleCardRewardTrip(
  paymentMethod: unknown,
  paymentProvider: unknown
): boolean {
  return resolveGrowthPaymentChannel(paymentMethod, paymentProvider) === 'CARD';
}

export function isEligibleElitePayRewardTrip(
  paymentMethod: unknown,
  paymentProvider: unknown
): boolean {
  return resolveGrowthPaymentChannel(paymentMethod, paymentProvider) === 'ELITE_PAY';
}

/** Resolve the integer-cent base for a % bonus without touching commission. */
export function resolveBonusBaseCents(params: {
  grossFareCents: number;
  driverNetCents?: number | null;
  bonusBase: GrowthBonusBase;
  /** Used only when DRIVER_NET is requested but net is unknown (estimate at 10% standard). */
  standardCommissionPercent?: number;
}): number {
  const gross = Math.max(0, Math.floor(params.grossFareCents));
  if (params.bonusBase === 'GROSS_FARE') return gross;
  if (typeof params.driverNetCents === 'number' && Number.isFinite(params.driverNetCents) && params.driverNetCents >= 0) {
    return Math.floor(params.driverNetCents);
  }
  const rate = typeof params.standardCommissionPercent === 'number' ? params.standardCommissionPercent : 10;
  const commission = Math.round((gross * rate) / 100);
  return Math.max(0, gross - commission);
}

export function computeBoundedPercentCents(params: {
  baseCents: number;
  percent: number;
  maxPerTripCents?: number | null;
  remainingBudgetCents?: number | null;
}): number {
  if (!Number.isFinite(params.baseCents) || params.baseCents <= 0) return 0;
  if (!Number.isFinite(params.percent) || params.percent <= 0) return 0;
  let amount = Math.round((Math.floor(params.baseCents) * params.percent) / 100);
  if (typeof params.maxPerTripCents === 'number' && params.maxPerTripCents >= 0) {
    amount = Math.min(amount, Math.floor(params.maxPerTripCents));
  }
  if (typeof params.remainingBudgetCents === 'number') {
    amount = Math.min(amount, Math.max(0, Math.floor(params.remainingBudgetCents)));
  }
  return Math.max(0, amount);
}

export function computeDriverLoyaltyTier(
  eligibleCompletedTrips: number,
  tiers: DriverLoyaltyTierRule[] = DEFAULT_DRIVER_LOYALTY_TIERS
): {
  tier: DriverLoyaltyTier;
  currentRule: DriverLoyaltyTierRule;
  nextTier: DriverLoyaltyTierRule | null;
  tripsToNextTier: number;
} {
  const trips = Math.max(0, Math.floor(eligibleCompletedTrips));
  const sorted = [...tiers].sort((a, b) => a.minTrips - b.minTrips);
  let matched = sorted[0] ?? DEFAULT_DRIVER_LOYALTY_TIERS[0];
  let matchedIndex = 0;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    if (trips >= r.minTrips && (r.maxTrips == null || trips <= r.maxTrips)) {
      matched = r;
      matchedIndex = i;
    } else if (trips >= r.minTrips) {
      matched = r;
      matchedIndex = i;
    }
  }
  const nextTier = sorted[matchedIndex + 1] ?? null;
  const tripsToNextTier = nextTier ? Math.max(0, nextTier.minTrips - trips) : 0;
  return {
    tier: matched.tier,
    currentRule: matched,
    nextTier,
    tripsToNextTier,
  };
}

export type MidMonthMomentumLevel = 'NONE' | 'BRONZE' | 'SILVER' | 'GOLD';

const MID_MONTH_LEVEL_ORDER: MidMonthMomentumLevel[] = ['NONE', 'BRONZE', 'SILVER', 'GOLD'];

/** Calendar month key in Africa/Johannesburg (YYYY-MM) for Mid-Month Momentum windows. */
export function midMonthWindowKey(nowMs: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date(nowMs));
  const y = parts.find((p) => p.type === 'year')?.value ?? '0000';
  const m = parts.find((p) => p.type === 'month')?.value ?? '00';
  return `${y}-${m}`;
}

export function computeMidMonthMomentumLevel(
  tripsInWindow: number,
  tiers: MidMonthMomentumTiers = DEFAULT_MID_MONTH_MOMENTUM
): { level: MidMonthMomentumLevel; rewardCents: number; nextLevel: MidMonthMomentumLevel | null; tripsToNext: number } {
  const t = Math.max(0, Math.floor(tripsInWindow));
  if (t >= tiers.goldTrips) {
    return { level: 'GOLD', rewardCents: tiers.goldRewardCents, nextLevel: null, tripsToNext: 0 };
  }
  if (t >= tiers.silverTrips) {
    return {
      level: 'SILVER',
      rewardCents: tiers.silverRewardCents,
      nextLevel: 'GOLD',
      tripsToNext: Math.max(0, tiers.goldTrips - t),
    };
  }
  if (t >= tiers.bronzeTrips) {
    return {
      level: 'BRONZE',
      rewardCents: tiers.bronzeRewardCents,
      nextLevel: 'SILVER',
      tripsToNext: Math.max(0, tiers.silverTrips - t),
    };
  }
  return {
    level: 'NONE',
    rewardCents: 0,
    nextLevel: 'BRONZE',
    tripsToNext: Math.max(0, tiers.bronzeTrips - t),
  };
}

/** Newly unlocked tiers between previous and next levels (exclusive of prev). */
export function midMonthNewlyUnlockedLevels(
  prevLevel: MidMonthMomentumLevel,
  nextLevel: MidMonthMomentumLevel
): Exclude<MidMonthMomentumLevel, 'NONE'>[] {
  const prevIdx = MID_MONTH_LEVEL_ORDER.indexOf(prevLevel);
  const nextIdx = MID_MONTH_LEVEL_ORDER.indexOf(nextLevel);
  if (nextIdx <= prevIdx) return [];
  return MID_MONTH_LEVEL_ORDER.slice(prevIdx + 1, nextIdx + 1).filter(
    (l): l is Exclude<MidMonthMomentumLevel, 'NONE'> => l !== 'NONE'
  );
}

export function midMonthRewardCentsForLevel(
  level: MidMonthMomentumLevel,
  tiers: MidMonthMomentumTiers = DEFAULT_MID_MONTH_MOMENTUM
): number {
  switch (level) {
    case 'BRONZE':
      return Math.max(0, Math.floor(tiers.bronzeRewardCents));
    case 'SILVER':
      return Math.max(0, Math.floor(tiers.silverRewardCents));
    case 'GOLD':
      return Math.max(0, Math.floor(tiers.goldRewardCents));
    default:
      return 0;
  }
}

/** Cash welcome may only be active when explicitly enabled AND conflict flag is resolved. */
export function isPassengerCashWelcomeActive(cfg: GrowthProgramConfig = DEFAULT_GROWTH_CONFIG): boolean {
  return (
    cfg.passengerWelcomeEnabled === true &&
    cfg.passengerWelcomeCashEnabled === true &&
    cfg.cashWelcomePolicyConflictResolved === true
  );
}

export interface PassengerDiscountEvaluation {
  eligible: boolean;
  promoKind:
    | 'PASSENGER_WELCOME_ELITE_PAY'
    | 'PASSENGER_WELCOME_CARD'
    | 'PASSENGER_WELCOME_CASH'
    | 'PASSENGER_REFERRAL'
    | 'PASSENGER_LOYALTY_VOUCHER'
    | 'NONE';
  paymentChannel: GrowthPaymentChannel;
  originalFareCents: number;
  discountPercent: number;
  discountCents: number;
  finalFareCents: number;
  platformFundedCents: number;
  fundingSource: string | null;
  reason: string;
}

export function evaluatePassengerBestDiscount(params: {
  originalFareCents: number;
  paymentChannel: GrowthPaymentChannel;
  welcomeElitePayRemaining?: number;
  welcomeCardRemaining: number;
  welcomeCashRemaining: number;
  welcomeExpiresAtMs?: number | null;
  referralRemaining: number;
  loyaltyVoucherCents?: number;
  nowMs?: number;
  fraudBlocked?: boolean;
  config?: GrowthProgramConfig;
}): PassengerDiscountEvaluation {
  const cfg = params.config ?? DEFAULT_GROWTH_CONFIG;
  const baseCents = Math.max(0, Math.floor(params.originalFareCents));
  const nowMs = params.nowMs ?? Date.now();
  const baseResult: PassengerDiscountEvaluation = {
    eligible: false,
    promoKind: 'NONE',
    paymentChannel: params.paymentChannel,
    originalFareCents: baseCents,
    discountPercent: 0,
    discountCents: 0,
    finalFareCents: baseCents,
    platformFundedCents: 0,
    fundingSource: null,
    reason: 'No eligible promotion for this trip.',
  };

  if (baseCents <= 0) return baseResult;
  if (params.fraudBlocked) {
    return { ...baseResult, reason: 'Promotion eligibility suspended due to account review.' };
  }

  const candidates: PassengerDiscountEvaluation[] = [];

  const welcomeNotExpired =
    params.welcomeExpiresAtMs == null || nowMs <= params.welcomeExpiresAtMs;
  if (cfg.passengerWelcomeEnabled && welcomeNotExpired) {
    if (params.paymentChannel === 'ELITE_PAY' && (params.welcomeElitePayRemaining ?? 0) > 0) {
      const discountCents = Math.min(
        baseCents,
        computeBoundedPercentCents({
          baseCents,
          percent: cfg.passengerWelcomeElitePayPercent,
          maxPerTripCents: cfg.passengerWelcomeMaxDiscountCents,
        })
      );
      candidates.push({
        eligible: discountCents > 0,
        promoKind: 'PASSENGER_WELCOME_ELITE_PAY',
        paymentChannel: params.paymentChannel,
        originalFareCents: baseCents,
        discountPercent: cfg.passengerWelcomeElitePayPercent,
        discountCents,
        finalFareCents: Math.max(0, baseCents - discountCents),
        platformFundedCents: discountCents,
        fundingSource: 'ELITE_GO_PASSENGER_WELCOME_ELITE_PAY_BUDGET',
        reason: `Welcome reward: ${cfg.passengerWelcomeElitePayPercent}% off Elite Pay trip (${params.welcomeElitePayRemaining} remaining).`,
      });
    }
    if (params.paymentChannel === 'CARD' && params.welcomeCardRemaining > 0) {
      const discountCents = Math.min(
        baseCents,
        computeBoundedPercentCents({
          baseCents,
          percent: cfg.passengerWelcomeCardPercent,
          maxPerTripCents: cfg.passengerWelcomeMaxDiscountCents,
        })
      );
      candidates.push({
        eligible: discountCents > 0,
        promoKind: 'PASSENGER_WELCOME_CARD',
        paymentChannel: params.paymentChannel,
        originalFareCents: baseCents,
        discountPercent: cfg.passengerWelcomeCardPercent,
        discountCents,
        finalFareCents: Math.max(0, baseCents - discountCents),
        platformFundedCents: discountCents,
        fundingSource: 'ELITE_GO_PASSENGER_WELCOME_CARD_BUDGET',
        reason: `Welcome reward: ${cfg.passengerWelcomeCardPercent}% off card trip (${params.welcomeCardRemaining} remaining).`,
      });
    } else if (
      params.paymentChannel === 'CASH' &&
      params.welcomeCashRemaining > 0 &&
      isPassengerCashWelcomeActive(cfg)
    ) {
      const discountCents = Math.min(
        baseCents,
        computeBoundedPercentCents({
          baseCents,
          percent: cfg.passengerWelcomeCashPercent,
          maxPerTripCents: cfg.passengerWelcomeMaxDiscountCents,
        })
      );
      candidates.push({
        eligible: discountCents > 0,
        promoKind: 'PASSENGER_WELCOME_CASH',
        paymentChannel: params.paymentChannel,
        originalFareCents: baseCents,
        discountPercent: cfg.passengerWelcomeCashPercent,
        discountCents,
        finalFareCents: Math.max(0, baseCents - discountCents),
        platformFundedCents: discountCents,
        fundingSource: 'ELITE_GO_PASSENGER_WELCOME_CASH_BUDGET',
        reason: `Welcome reward: ${cfg.passengerWelcomeCashPercent}% off cash trip (${params.welcomeCashRemaining} remaining; platform settles driver portion).`,
      });
    }
  }

  if (
    cfg.passengerReferralEnabled &&
    params.referralRemaining > 0 &&
    (params.paymentChannel === 'CARD' ||
      params.paymentChannel === 'CASH' ||
      params.paymentChannel === 'PAYSHAP' ||
      params.paymentChannel === 'ELITE_PAY') &&
    cfg.passengerReferralAllowedMethods.includes(params.paymentChannel)
  ) {
    const discountCents = Math.min(
      baseCents,
      computeBoundedPercentCents({
        baseCents,
        percent: cfg.passengerReferralPercent,
        maxPerTripCents: cfg.passengerReferralMaxDiscountCents,
      })
    );
    candidates.push({
      eligible: discountCents > 0,
      promoKind: 'PASSENGER_REFERRAL',
      paymentChannel: params.paymentChannel,
      originalFareCents: baseCents,
      discountPercent: cfg.passengerReferralPercent,
      discountCents,
      finalFareCents: Math.max(0, baseCents - discountCents),
      platformFundedCents: discountCents,
      fundingSource: 'ELITE_GO_PASSENGER_REFERRAL_BUDGET',
      reason: `Referral reward: ${cfg.passengerReferralPercent}% off eligible trip (${params.referralRemaining} remaining).`,
    });
  }

  if ((params.loyaltyVoucherCents ?? 0) > 0) {
    const discountCents = Math.min(baseCents, Math.floor(params.loyaltyVoucherCents ?? 0));
    candidates.push({
      eligible: discountCents > 0,
      promoKind: 'PASSENGER_LOYALTY_VOUCHER',
      paymentChannel: params.paymentChannel,
      originalFareCents: baseCents,
      discountPercent: baseCents > 0 ? Math.round((discountCents / baseCents) * 100) : 0,
      discountCents,
      finalFareCents: Math.max(0, baseCents - discountCents),
      platformFundedCents: discountCents,
      fundingSource: 'ELITE_GO_PASSENGER_LOYALTY_BUDGET',
      reason: 'Elite Passenger Club loyalty reward applied.',
    });
  }

  if (candidates.length === 0) return baseResult;
  candidates.sort((a, b) => b.discountCents - a.discountCents);
  return candidates[0];
}

export type GrowthCampaignKind =
  | 'MONTH_END_WEEK_3'
  | 'MONTH_END_WEEK_4'
  | 'MONTH_END_TRIP_BONUS'
  | 'FUEL_ASSISTANCE'
  | 'MONTH_END_CASHBACK'
  | 'OFF_PEAK_DRIVER_BONUS'
  | 'PASSENGER_RETURN'
  | 'MONTH_END_PRIORITY'
  | 'CARD_PAYMENT_CHAMPION'
  | 'ELITE_PAY_CHAMPION'
  | 'REFER_A_DRIVER'
  | 'MID_MONTH_MOMENTUM'
  | 'PASSENGER_WELCOME'
  | 'CUSTOM';

export interface GrowthCampaign {
  campaignId: string;
  title: string;
  description: string;
  audience: 'DRIVER' | 'PASSENGER';
  kind: GrowthCampaignKind;
  status: 'ACTIVE' | 'PAUSED' | 'ENDED';
  startsAt: number;
  endsAt: number;
  targetTripCount: number;
  rewardPercent: number | null;
  fixedRewardCents: number;
  maxRewardPerTripCents: number | null;
  maxRewardPerUserCents: number | null;
  budgetCents: number;
  spentCents: number;
  eligiblePaymentMethods: Array<'CARD' | 'CASH' | 'PAYSHAP' | 'ELITE_PAY'>;
  serviceAreas: string[]; // empty = all approved service areas
  requireNoFatigueBreach: boolean;
  prioritySupported: boolean;
  fundingSource: string;
  terms: string;
  /** Optional short banner copy for M28 hourly announcement. */
  bannerHeadline?: string;
  bannerBody?: string;
  createdByUid: string;
  createdAt: number;
  updatedAt: number;
}

export interface GrowthCampaignTemplate {
  templateId: string;
  name: string;
  description: string;
  audience: 'DRIVER' | 'PASSENGER';
  kind: GrowthCampaignKind;
  defaultTargetTripCount: number;
  defaultRewardPercent: number | null;
  defaultFixedRewardCents: number;
  defaultEligiblePaymentMethods: Array<'CARD' | 'CASH' | 'PAYSHAP' | 'ELITE_PAY'>;
  bannerHeadline: string;
  bannerBody: string;
}

/** Ten named reusable campaign templates used as Admin config seeds (M29). */
export const GROWTH_CAMPAIGN_TEMPLATES: GrowthCampaignTemplate[] = [
  {
    templateId: 'tpl_card_payment_champion',
    name: 'Card Payment Champion',
    description: 'New drivers: complete 50 card trips, then earn +4% on DRIVER_NET for later card trips.',
    audience: 'DRIVER',
    kind: 'CARD_PAYMENT_CHAMPION',
    defaultTargetTripCount: 50,
    defaultRewardPercent: 4,
    defaultFixedRewardCents: 0,
    defaultEligiblePaymentMethods: ['CARD'],
    bannerHeadline: 'Card Payment Champion',
    bannerBody: 'Complete 50 card trips and unlock +4% on eligible card earnings.',
  },
  {
    templateId: 'tpl_elite_pay_champion',
    name: 'Elite Pay Champion',
    description: 'Complete 50 Elite Pay trips and unlock +5% on eligible Elite Pay earnings.',
    audience: 'DRIVER',
    kind: 'ELITE_PAY_CHAMPION',
    defaultTargetTripCount: 50,
    defaultRewardPercent: 5,
    defaultFixedRewardCents: 0,
    defaultEligiblePaymentMethods: ['ELITE_PAY'],
    bannerHeadline: 'Elite Pay Champion',
    bannerBody: '50 Elite Pay trips unlock +5% on eligible Elite Pay earnings.',
  },
  {
    templateId: 'tpl_refer_a_driver',
    name: 'Refer a Driver',
    description: 'Earn R250 flat when a referred driver completes 50 trips after verification.',
    audience: 'DRIVER',
    kind: 'REFER_A_DRIVER',
    defaultTargetTripCount: 50,
    defaultRewardPercent: null,
    defaultFixedRewardCents: 25_000,
    defaultEligiblePaymentMethods: ['CARD', 'CASH', 'PAYSHAP', 'ELITE_PAY'],
    bannerHeadline: 'Refer a Driver — R250',
    bannerBody: 'Invite a driver. After they complete 50 verified trips, you earn R250.',
  },
  {
    templateId: 'tpl_mid_month_momentum',
    name: 'Mid-Month Momentum',
    description: 'Bronze 20 / Silver 35 / Gold 50 trip tiers with fixed rewards. Driver campaigns exclude cash and PayShap.',
    audience: 'DRIVER',
    kind: 'MID_MONTH_MOMENTUM',
    defaultTargetTripCount: 50,
    defaultRewardPercent: null,
    defaultFixedRewardCents: 20_000,
    defaultEligiblePaymentMethods: ['CARD', 'ELITE_PAY'],
    bannerHeadline: 'Mid-Month Momentum',
    bannerBody: 'Hit Bronze 20, Silver 35 or Gold 50 card/Elite Pay trips this window for momentum rewards.',
  },
  {
    templateId: 'tpl_passenger_welcome',
    name: 'Passenger Welcome',
    description: 'Elite Pay 50% ×3, Card 30% ×2; Cash welcome disabled until policy flag is resolved.',
    audience: 'PASSENGER',
    kind: 'PASSENGER_WELCOME',
    defaultTargetTripCount: 3,
    defaultRewardPercent: 50,
    defaultFixedRewardCents: 0,
    defaultEligiblePaymentMethods: ['ELITE_PAY', 'CARD'],
    bannerHeadline: 'Welcome to Elite Go',
    bannerBody: 'Enjoy Elite Pay and card welcome rewards on your first rides.',
  },
  {
    templateId: 'tpl_week3_fuel',
    name: 'Week 3 Fuel Assist',
    description: 'Month-end Week 3 fuel wallet assistance for drivers.',
    audience: 'DRIVER',
    kind: 'FUEL_ASSISTANCE',
    defaultTargetTripCount: 5,
    defaultRewardPercent: null,
    defaultFixedRewardCents: 10_000,
    defaultEligiblePaymentMethods: ['CARD', 'CASH', 'PAYSHAP', 'ELITE_PAY'],
    bannerHeadline: 'Week 3 Fuel Assist',
    bannerBody: 'Complete trips this week to unlock fuel assistance credits.',
  },
  {
    templateId: 'tpl_week4_bonus',
    name: 'Week 4 Month-End Bonus',
    description: 'Month-end Week 4 fixed trip-bonus campaign.',
    audience: 'DRIVER',
    kind: 'MONTH_END_WEEK_4',
    defaultTargetTripCount: 5,
    defaultRewardPercent: null,
    defaultFixedRewardCents: 15_000,
    defaultEligiblePaymentMethods: ['CARD', 'CASH', 'PAYSHAP', 'ELITE_PAY'],
    bannerHeadline: 'Week 4 Month-End Bonus',
    bannerBody: 'Finish your Week 4 trip target for a month-end bonus.',
  },
  {
    templateId: 'tpl_off_peak_driver',
    name: 'Off-Peak Driver Bonus',
    description: 'Bonus for completing off-peak trips during a configured window.',
    audience: 'DRIVER',
    kind: 'OFF_PEAK_DRIVER_BONUS',
    defaultTargetTripCount: 10,
    defaultRewardPercent: null,
    defaultFixedRewardCents: 8_000,
    defaultEligiblePaymentMethods: ['CARD', 'ELITE_PAY'],
    bannerHeadline: 'Off-Peak Bonus',
    bannerBody: 'Drive off-peak this window and earn a completion bonus.',
  },
  {
    templateId: 'tpl_month_end_cashback',
    name: 'Month-End Cashback',
    description: 'Percent cashback on eligible trips during month-end care window.',
    audience: 'DRIVER',
    kind: 'MONTH_END_CASHBACK',
    defaultTargetTripCount: 1,
    defaultRewardPercent: 3,
    defaultFixedRewardCents: 0,
    defaultEligiblePaymentMethods: ['CARD', 'ELITE_PAY'],
    bannerHeadline: 'Month-End Cashback',
    bannerBody: 'Earn cashback on eligible trips during month-end support.',
  },
  {
    templateId: 'tpl_passenger_return',
    name: 'Passenger Return',
    description: 'Win-back discount for passengers inactive beyond the return window.',
    audience: 'PASSENGER',
    kind: 'PASSENGER_RETURN',
    defaultTargetTripCount: 1,
    defaultRewardPercent: 20,
    defaultFixedRewardCents: 0,
    defaultEligiblePaymentMethods: ['CARD', 'ELITE_PAY'],
    bannerHeadline: 'Welcome back',
    bannerBody: 'We saved a return reward for your next Elite Go trip.',
  },
];

export function isGrowthCampaignEligibleForTrip(
  campaign: GrowthCampaign,
  params: {
    nowMs: number;
    paymentChannel: GrowthPaymentChannel;
    serviceArea?: string | null;
    userEarnedInCampaignCents?: number;
    driverOverWorkCap?: boolean;
  }
): { eligible: boolean; reason: string; remainingBudgetCents: number } {
  if (campaign.status !== 'ACTIVE') {
    return { eligible: false, reason: `Campaign is ${campaign.status}`, remainingBudgetCents: 0 };
  }
  if (params.nowMs < campaign.startsAt) {
    return { eligible: false, reason: 'Campaign not started yet', remainingBudgetCents: 0 };
  }
  if (params.nowMs > campaign.endsAt) {
    return { eligible: false, reason: 'Campaign ended', remainingBudgetCents: 0 };
  }
  const remainingBudgetCents = Math.max(0, (campaign.budgetCents || 0) - (campaign.spentCents || 0));
  if (remainingBudgetCents <= 0) {
    return { eligible: false, reason: 'Campaign budget exhausted', remainingBudgetCents: 0 };
  }
  if (
    Array.isArray(campaign.eligiblePaymentMethods) &&
    campaign.eligiblePaymentMethods.length > 0 &&
    (params.paymentChannel === 'UNKNOWN' ||
      !campaign.eligiblePaymentMethods.includes(params.paymentChannel))
  ) {
    return { eligible: false, reason: 'Payment method not eligible for this campaign', remainingBudgetCents };
  }
  if (Array.isArray(campaign.serviceAreas) && campaign.serviceAreas.length > 0) {
    const area = (params.serviceArea || '').trim().toLowerCase();
    const ok = campaign.serviceAreas.some((a) => area.includes(a.trim().toLowerCase()));
    if (!ok) {
      return { eligible: false, reason: 'Service area outside campaign scope', remainingBudgetCents };
    }
  }
  if (campaign.requireNoFatigueBreach && params.driverOverWorkCap) {
    return {
      eligible: false,
      reason: 'Safety guard: bonuses do not apply while driver work-rest limit is exceeded.',
      remainingBudgetCents,
    };
  }
  if (
    typeof campaign.maxRewardPerUserCents === 'number' &&
    campaign.maxRewardPerUserCents >= 0 &&
    (params.userEarnedInCampaignCents ?? 0) >= campaign.maxRewardPerUserCents
  ) {
    return { eligible: false, reason: 'Per-user campaign cap reached', remainingBudgetCents };
  }
  return { eligible: true, reason: 'Eligible', remainingBudgetCents };
}
