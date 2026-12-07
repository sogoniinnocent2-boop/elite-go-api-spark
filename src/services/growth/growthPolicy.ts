/**
 * Pure policies & calculations for Elite Go Growth, Rewards, Loyalty & Month-End Driver Care.
 * All money amounts are integer cents (ZAR). Never grants client-computed rewards.
 */

export type DriverLoyaltyTier = 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM';

export interface DriverLoyaltyTierRule {
  tier: DriverLoyaltyTier;
  minTrips: number;
  maxTrips: number | null;
  benefits: string[];
}

export interface GrowthProgramConfig {
  // Part 1 — New Driver 50-Trip 5% Card Reward
  newDriverEnabled: boolean;
  newDriverTripTarget: number;
  newDriverCardRewardPercent: number;
  newDriverMaxRewardPerTripCents: number;
  newDriverMaxTotalRewardCents: number | null;
  newDriverRewardDurationDays: number | null;
  newDriverRequireVerified: boolean;

  // Part 2 — Driver Referral 2% Card Reward
  driverReferralEnabled: boolean;
  driverReferralTripTarget: number;
  driverReferralCardRewardPercent: number;
  driverReferralRewardBasis: 'REFERRER_CARD_TRIPS' | 'REFERRED_CARD_TRIPS';
  driverReferralMaxPerTripCents: number;

  // Part 3 — Passenger Welcome Promo
  passengerWelcomeEnabled: boolean;
  passengerWelcomeCardPercent: number;
  passengerWelcomeCardLimit: number;
  passengerWelcomeCashPercent: number;
  passengerWelcomeCashLimit: number;
  passengerWelcomeMaxDiscountCents: number;
  passengerWelcomeExpiryDays: number | null;

  // Part 4 — Passenger Referral Promo
  passengerReferralEnabled: boolean;
  passengerReferralPercent: number;
  passengerReferralTripLimit: number;
  passengerReferralAllowedMethods: Array<'CARD' | 'CASH' | 'PAYSHAP'>;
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

  // Part 6 — Driver Care safety caps
  emergencyAssistanceMaxCents: number;
  emergencyAssistanceMinDriverTrips: number;
  monthEndDispatchPrioritySupported: boolean;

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
    maxTrips: 599,
    benefits: ['Priority support routing', 'Additional loyalty reward opportunities'],
  },
  {
    tier: 'PLATINUM',
    minTrips: 600,
    maxTrips: null,
    benefits: ['Premium recognition', 'Priority support & top-tier eligible benefits'],
  },
];

export const DEFAULT_GROWTH_CONFIG: GrowthProgramConfig = {
  newDriverEnabled: true,
  newDriverTripTarget: 50,
  newDriverCardRewardPercent: 5,
  newDriverMaxRewardPerTripCents: 25_000, // R250 max per trip cap
  newDriverMaxTotalRewardCents: null,
  newDriverRewardDurationDays: null,
  newDriverRequireVerified: true,

  driverReferralEnabled: true,
  driverReferralTripTarget: 50,
  driverReferralCardRewardPercent: 2,
  driverReferralRewardBasis: 'REFERRER_CARD_TRIPS',
  driverReferralMaxPerTripCents: 15_000, // R150 max per trip cap

  passengerWelcomeEnabled: true,
  passengerWelcomeCardPercent: 50,
  passengerWelcomeCardLimit: 5,
  passengerWelcomeCashPercent: 50,
  passengerWelcomeCashLimit: 2,
  passengerWelcomeMaxDiscountCents: 20_000, // R200 max discount per trip
  passengerWelcomeExpiryDays: null,

  passengerReferralEnabled: true,
  passengerReferralPercent: 30,
  passengerReferralTripLimit: 3,
  passengerReferralAllowedMethods: ['CARD', 'CASH'],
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

  emergencyAssistanceMaxCents: 150_000, // R1,500 voluntary support cap
  emergencyAssistanceMinDriverTrips: 10,
  monthEndDispatchPrioritySupported: false,

  updatedAt: 0,
  updatedByUid: null,
};

export type GrowthPaymentChannel = 'CARD' | 'CASH' | 'PAYSHAP' | 'UNKNOWN';

export function resolveGrowthPaymentChannel(
  paymentMethod: unknown,
  paymentProvider: unknown
): GrowthPaymentChannel {
  if (paymentMethod === 'CASH') return 'CASH';
  if (paymentMethod === 'ELECTRONIC') {
    if (paymentProvider === 'CARD') return 'CARD';
    if (paymentProvider === 'PAYSHAP') return 'PAYSHAP';
  }
  return 'UNKNOWN';
}

export function isEligibleCardRewardTrip(
  paymentMethod: unknown,
  paymentProvider: unknown
): boolean {
  return resolveGrowthPaymentChannel(paymentMethod, paymentProvider) === 'CARD';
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

export interface PassengerDiscountEvaluation {
  eligible: boolean;
  promoKind: 'PASSENGER_WELCOME_CARD' | 'PASSENGER_WELCOME_CASH' | 'PASSENGER_REFERRAL' | 'PASSENGER_LOYALTY_VOUCHER' | 'NONE';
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

  // 1. Welcome promo (50% off first 5 CARD or first 2 CASH)
  const welcomeNotExpired =
    params.welcomeExpiresAtMs == null || nowMs <= params.welcomeExpiresAtMs;
  if (cfg.passengerWelcomeEnabled && welcomeNotExpired) {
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
    } else if (params.paymentChannel === 'CASH' && params.welcomeCashRemaining > 0) {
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

  // 2. Passenger Referral promo (30% off 3 trips, configurable payment channels)
  if (
    cfg.passengerReferralEnabled &&
    params.referralRemaining > 0 &&
    (params.paymentChannel === 'CARD' || params.paymentChannel === 'CASH' || params.paymentChannel === 'PAYSHAP') &&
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

  // 3. Loyalty voucher fixed cents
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
  | 'MONTH_END_PRIORITY';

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
  eligiblePaymentMethods: Array<'CARD' | 'CASH' | 'PAYSHAP'>;
  serviceAreas: string[]; // empty = all approved service areas
  requireNoFatigueBreach: boolean;
  prioritySupported: boolean;
  fundingSource: string;
  terms: string;
  createdByUid: string;
  createdAt: number;
  updatedAt: number;
}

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
