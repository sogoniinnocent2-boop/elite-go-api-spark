/**
 * Admin-configurable rules and Growth / Month-End campaigns (Firestore backed).
 * Never hardcodes Week 3/4 dates — admin configures explicit startsAt/endsAt windows & budgets.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import {
  DEFAULT_GROWTH_CONFIG,
  GrowthCampaign,
  GrowthCampaignKind,
  GrowthProgramConfig,
} from './growthPolicy';

const CONFIG_COLLECTION = 'growthConfig';
const CONFIG_DOC_ID = 'programs';
const CAMPAIGNS_COLLECTION = 'growthCampaigns';

export async function getGrowthConfig(): Promise<GrowthProgramConfig> {
  const snap = await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).get();
  if (!snap.exists) return { ...DEFAULT_GROWTH_CONFIG };
  return { ...DEFAULT_GROWTH_CONFIG, ...(snap.data() as Partial<GrowthProgramConfig>) };
}

export async function updateGrowthConfig(
  adminUid: string,
  patch: Partial<GrowthProgramConfig>
): Promise<GrowthProgramConfig> {
  const current = await getGrowthConfig();
  const next: GrowthProgramConfig = {
    ...current,
    ...(typeof patch.newDriverEnabled === 'boolean' ? { newDriverEnabled: patch.newDriverEnabled } : {}),
    ...(Number.isInteger(patch.newDriverTripTarget) && (patch.newDriverTripTarget ?? 0) >= 1
      ? { newDriverTripTarget: patch.newDriverTripTarget! }
      : {}),
    ...(typeof patch.newDriverCardRewardPercent === 'number' &&
    patch.newDriverCardRewardPercent >= 0 &&
    patch.newDriverCardRewardPercent <= 50
      ? { newDriverCardRewardPercent: patch.newDriverCardRewardPercent }
      : {}),
    ...(Number.isInteger(patch.newDriverMaxRewardPerTripCents) && (patch.newDriverMaxRewardPerTripCents ?? 0) >= 0
      ? { newDriverMaxRewardPerTripCents: patch.newDriverMaxRewardPerTripCents! }
      : {}),
    ...(patch.newDriverMaxTotalRewardCents !== undefined
      ? { newDriverMaxTotalRewardCents: patch.newDriverMaxTotalRewardCents }
      : {}),
    ...(patch.newDriverRewardDurationDays !== undefined
      ? { newDriverRewardDurationDays: patch.newDriverRewardDurationDays }
      : {}),
    ...(typeof patch.newDriverRequireVerified === 'boolean'
      ? { newDriverRequireVerified: patch.newDriverRequireVerified }
      : {}),

    ...(typeof patch.driverReferralEnabled === 'boolean' ? { driverReferralEnabled: patch.driverReferralEnabled } : {}),
    ...(Number.isInteger(patch.driverReferralTripTarget) && (patch.driverReferralTripTarget ?? 0) >= 1
      ? { driverReferralTripTarget: patch.driverReferralTripTarget! }
      : {}),
    ...(typeof patch.driverReferralCardRewardPercent === 'number' &&
    patch.driverReferralCardRewardPercent >= 0 &&
    patch.driverReferralCardRewardPercent <= 50
      ? { driverReferralCardRewardPercent: patch.driverReferralCardRewardPercent }
      : {}),
    ...(patch.driverReferralRewardBasis === 'REFERRER_CARD_TRIPS' ||
    patch.driverReferralRewardBasis === 'REFERRED_CARD_TRIPS'
      ? { driverReferralRewardBasis: patch.driverReferralRewardBasis }
      : {}),
    ...(Number.isInteger(patch.driverReferralMaxPerTripCents) && (patch.driverReferralMaxPerTripCents ?? 0) >= 0
      ? { driverReferralMaxPerTripCents: patch.driverReferralMaxPerTripCents! }
      : {}),

    ...(typeof patch.passengerWelcomeEnabled === 'boolean'
      ? { passengerWelcomeEnabled: patch.passengerWelcomeEnabled }
      : {}),
    ...(typeof patch.passengerWelcomeCardPercent === 'number' &&
    patch.passengerWelcomeCardPercent >= 0 &&
    patch.passengerWelcomeCardPercent <= 100
      ? { passengerWelcomeCardPercent: patch.passengerWelcomeCardPercent }
      : {}),
    ...(Number.isInteger(patch.passengerWelcomeCardLimit) && (patch.passengerWelcomeCardLimit ?? 0) >= 0
      ? { passengerWelcomeCardLimit: patch.passengerWelcomeCardLimit! }
      : {}),
    ...(typeof patch.passengerWelcomeCashPercent === 'number' &&
    patch.passengerWelcomeCashPercent >= 0 &&
    patch.passengerWelcomeCashPercent <= 100
      ? { passengerWelcomeCashPercent: patch.passengerWelcomeCashPercent }
      : {}),
    ...(Number.isInteger(patch.passengerWelcomeCashLimit) && (patch.passengerWelcomeCashLimit ?? 0) >= 0
      ? { passengerWelcomeCashLimit: patch.passengerWelcomeCashLimit! }
      : {}),
    ...(Number.isInteger(patch.passengerWelcomeMaxDiscountCents) &&
    (patch.passengerWelcomeMaxDiscountCents ?? 0) >= 0
      ? { passengerWelcomeMaxDiscountCents: patch.passengerWelcomeMaxDiscountCents! }
      : {}),
    ...(patch.passengerWelcomeExpiryDays !== undefined
      ? { passengerWelcomeExpiryDays: patch.passengerWelcomeExpiryDays }
      : {}),

    ...(typeof patch.passengerReferralEnabled === 'boolean'
      ? { passengerReferralEnabled: patch.passengerReferralEnabled }
      : {}),
    ...(typeof patch.passengerReferralPercent === 'number' &&
    patch.passengerReferralPercent >= 0 &&
    patch.passengerReferralPercent <= 100
      ? { passengerReferralPercent: patch.passengerReferralPercent }
      : {}),
    ...(Number.isInteger(patch.passengerReferralTripLimit) && (patch.passengerReferralTripLimit ?? 0) >= 0
      ? { passengerReferralTripLimit: patch.passengerReferralTripLimit! }
      : {}),
    ...(Array.isArray(patch.passengerReferralAllowedMethods)
      ? {
          passengerReferralAllowedMethods: patch.passengerReferralAllowedMethods.filter(
            (m): m is 'CARD' | 'CASH' | 'PAYSHAP' => m === 'CARD' || m === 'CASH' || m === 'PAYSHAP'
          ),
        }
      : {}),
    ...(Number.isInteger(patch.passengerReferralMaxDiscountCents) &&
    (patch.passengerReferralMaxDiscountCents ?? 0) >= 0
      ? { passengerReferralMaxDiscountCents: patch.passengerReferralMaxDiscountCents! }
      : {}),

    ...(typeof patch.passengerReferrerRewardEnabled === 'boolean'
      ? { passengerReferrerRewardEnabled: patch.passengerReferrerRewardEnabled }
      : {}),
    ...(Number.isInteger(patch.passengerReferrerRewardCents) &&
    (patch.passengerReferrerRewardCents ?? -1) >= 0 &&
    (patch.passengerReferrerRewardCents ?? 0) <= 50_000
      ? { passengerReferrerRewardCents: patch.passengerReferrerRewardCents! }
      : {}),
    ...(Number.isInteger(patch.passengerReferrerMinFareCents) && (patch.passengerReferrerMinFareCents ?? -1) >= 0
      ? { passengerReferrerMinFareCents: patch.passengerReferrerMinFareCents! }
      : {}),
    ...(Number.isInteger(patch.passengerReferrerMaxRewardsPerUser) && (patch.passengerReferrerMaxRewardsPerUser ?? -1) >= 0
      ? { passengerReferrerMaxRewardsPerUser: patch.passengerReferrerMaxRewardsPerUser! }
      : {}),
    ...(patch.passengerReferrerBudgetCents === null ||
    (Number.isInteger(patch.passengerReferrerBudgetCents) && (patch.passengerReferrerBudgetCents ?? -1) >= 0)
      ? patch.passengerReferrerBudgetCents !== undefined
        ? { passengerReferrerBudgetCents: patch.passengerReferrerBudgetCents }
        : {}
      : {}),
    ...(Number.isInteger(patch.passengerReferralClaimWindowDays) &&
    (patch.passengerReferralClaimWindowDays ?? 0) >= 1 &&
    (patch.passengerReferralClaimWindowDays ?? 0) <= 90
      ? { passengerReferralClaimWindowDays: patch.passengerReferralClaimWindowDays! }
      : {}),

    ...(Array.isArray(patch.driverLoyaltyTiers) && patch.driverLoyaltyTiers.length > 0
      ? { driverLoyaltyTiers: patch.driverLoyaltyTiers }
      : {}),
    ...(Number.isInteger(patch.emergencyAssistanceMaxCents) &&
    (patch.emergencyAssistanceMaxCents ?? 0) >= 0
      ? { emergencyAssistanceMaxCents: patch.emergencyAssistanceMaxCents! }
      : {}),
    ...(Number.isInteger(patch.emergencyAssistanceMinDriverTrips) &&
    (patch.emergencyAssistanceMinDriverTrips ?? 0) >= 0
      ? { emergencyAssistanceMinDriverTrips: patch.emergencyAssistanceMinDriverTrips! }
      : {}),
    ...(typeof patch.monthEndDispatchPrioritySupported === 'boolean'
      ? { monthEndDispatchPrioritySupported: patch.monthEndDispatchPrioritySupported }
      : {}),

    updatedAt: Date.now(),
    updatedByUid: adminUid,
  };

  await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).set(next);
  await db.collection('admin_audit_logs').add({
    action: 'UPSERT_GROWTH_CONFIG',
    adminUid,
    timestamp: FieldValue.serverTimestamp(),
  });
  return next;
}

export interface CreateGrowthCampaignInput {
  title: string;
  description: string;
  audience: 'DRIVER' | 'PASSENGER';
  kind: GrowthCampaignKind;
  startsAt: number;
  endsAt: number;
  targetTripCount?: number;
  rewardPercent?: number | null;
  fixedRewardCents?: number;
  maxRewardPerTripCents?: number | null;
  maxRewardPerUserCents?: number | null;
  budgetCents: number;
  eligiblePaymentMethods?: Array<'CARD' | 'CASH' | 'PAYSHAP'>;
  serviceAreas?: string[];
  requireNoFatigueBreach?: boolean;
  prioritySupported?: boolean;
  fundingSource?: string;
  terms?: string;
}

export async function createGrowthCampaign(
  adminUid: string,
  input: CreateGrowthCampaignInput
): Promise<GrowthCampaign> {
  if (!input.title || !input.title.trim()) {
    throw Object.assign(new Error('Campaign title is required.'), { status: 400 });
  }
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt) || input.endsAt <= input.startsAt) {
    throw Object.assign(new Error('Campaign endsAt must be after startsAt.'), { status: 400 });
  }
  if (!Number.isInteger(input.budgetCents) || input.budgetCents <= 0) {
    throw Object.assign(new Error('Campaign budgetCents must be a positive integer.'), { status: 400 });
  }
  const fixedRewardCents = input.fixedRewardCents ?? 0;
  if (!Number.isInteger(fixedRewardCents) || fixedRewardCents < 0) {
    throw Object.assign(new Error('fixedRewardCents must be a non-negative integer.'), { status: 400 });
  }

  const now = Date.now();
  const campaignId = `cmp_${crypto.randomBytes(8).toString('hex')}`;
  const doc: GrowthCampaign = {
    campaignId,
    title: input.title.trim().slice(0, 140),
    description: (input.description || '').trim().slice(0, 1200),
    audience: input.audience === 'PASSENGER' ? 'PASSENGER' : 'DRIVER',
    kind: input.kind,
    status: 'ACTIVE',
    startsAt: Math.floor(input.startsAt),
    endsAt: Math.floor(input.endsAt),
    targetTripCount: Math.max(1, Math.floor(input.targetTripCount ?? 1)),
    rewardPercent:
      typeof input.rewardPercent === 'number' && input.rewardPercent >= 0
        ? Math.min(100, input.rewardPercent)
        : null,
    fixedRewardCents,
    maxRewardPerTripCents:
      typeof input.maxRewardPerTripCents === 'number' ? Math.max(0, Math.floor(input.maxRewardPerTripCents)) : null,
    maxRewardPerUserCents:
      typeof input.maxRewardPerUserCents === 'number' ? Math.max(0, Math.floor(input.maxRewardPerUserCents)) : null,
    budgetCents: input.budgetCents,
    spentCents: 0,
    eligiblePaymentMethods:
      Array.isArray(input.eligiblePaymentMethods) && input.eligiblePaymentMethods.length > 0
        ? input.eligiblePaymentMethods.filter(
            (m): m is 'CARD' | 'CASH' | 'PAYSHAP' => m === 'CARD' || m === 'CASH' || m === 'PAYSHAP'
          )
        : ['CARD', 'CASH', 'PAYSHAP'],
    serviceAreas: Array.isArray(input.serviceAreas)
      ? input.serviceAreas.map((s) => String(s).trim().slice(0, 80)).filter(Boolean)
      : [],
    requireNoFatigueBreach: input.requireNoFatigueBreach !== false,
    prioritySupported: input.prioritySupported === true,
    fundingSource: (input.fundingSource || 'ELITE_GO_CAMPAIGN_BUDGET').slice(0, 80),
    terms: (input.terms || '').slice(0, 2000),
    createdByUid: adminUid,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection(CAMPAIGNS_COLLECTION).doc(campaignId).set(doc);
  await db.collection('admin_audit_logs').add({
    action: 'CREATE_GROWTH_CAMPAIGN',
    adminUid,
    campaignId,
    kind: doc.kind,
    budgetCents: doc.budgetCents,
    timestamp: FieldValue.serverTimestamp(),
  });
  return doc;
}

export async function updateGrowthCampaign(
  adminUid: string,
  campaignId: string,
  patch: Partial<Pick<GrowthCampaign, 'status' | 'budgetCents' | 'startsAt' | 'endsAt' | 'title' | 'description' | 'terms'>>
): Promise<GrowthCampaign> {
  const ref = db.collection(CAMPAIGNS_COLLECTION).doc(campaignId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Growth campaign not found.'), { status: 404 });
  }
  const current = snap.data() as GrowthCampaign;
  const nextStatus =
    patch.status === 'ACTIVE' || patch.status === 'PAUSED' || patch.status === 'ENDED'
      ? patch.status
      : current.status;
  const next: GrowthCampaign = {
    ...current,
    ...(patch.title ? { title: patch.title.trim().slice(0, 140) } : {}),
    ...(patch.description != null ? { description: String(patch.description).slice(0, 1200) } : {}),
    ...(patch.terms != null ? { terms: String(patch.terms).slice(0, 2000) } : {}),
    ...(Number.isInteger(patch.budgetCents) && (patch.budgetCents ?? 0) >= current.spentCents
      ? { budgetCents: patch.budgetCents! }
      : {}),
    ...(Number.isFinite(patch.startsAt) ? { startsAt: Math.floor(patch.startsAt!) } : {}),
    ...(Number.isFinite(patch.endsAt) ? { endsAt: Math.floor(patch.endsAt!) } : {}),
    status: nextStatus,
    updatedAt: Date.now(),
  };

  await ref.set(next, { merge: true });
  await db.collection('admin_audit_logs').add({
    action: 'UPDATE_GROWTH_CAMPAIGN',
    adminUid,
    campaignId,
    status: next.status,
    timestamp: FieldValue.serverTimestamp(),
  });
  return next;
}

export async function listGrowthCampaigns(filters?: {
  audience?: 'DRIVER' | 'PASSENGER';
  status?: 'ACTIVE' | 'PAUSED' | 'ENDED';
  activeAtMs?: number;
}): Promise<GrowthCampaign[]> {
  const snap = await db.collection(CAMPAIGNS_COLLECTION).limit(200).get();
  let rows = snap.docs.map((d) => d.data() as GrowthCampaign);
  if (filters?.audience) rows = rows.filter((r) => r.audience === filters.audience);
  if (filters?.status) rows = rows.filter((r) => r.status === filters.status);
  if (typeof filters?.activeAtMs === 'number') {
    const t = filters.activeAtMs;
    rows = rows.filter((r) => r.status === 'ACTIVE' && r.startsAt <= t && r.endsAt >= t);
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}
