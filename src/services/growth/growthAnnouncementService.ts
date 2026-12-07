/**
 * M28 — Hourly campaign announcement eligibility (server-authoritative).
 * Returns at most one eligible banner for the caller's role.
 * Client enforces ~60 min cooldown, ~30s visible, no show during active trip.
 */

import { getGrowthConfig, listGrowthCampaigns } from './growthConfigService';
import {
  GROWTH_CAMPAIGN_TEMPLATES,
  GrowthCampaign,
  GrowthProgramConfig,
  isPassengerCashWelcomeActive,
} from './growthPolicy';
import { getOrCreateDriverGrowthWallet, getOrCreatePassengerGrowthProfile } from './growthProgramService';

export interface EligibleAnnouncementBanner {
  announcementId: string;
  campaignId: string | null;
  templateId: string | null;
  audience: 'DRIVER' | 'PASSENGER';
  headline: string;
  body: string;
  kind: string;
  ctaLabel: string;
  ctaRoute: string;
  /** Client should show at most once per this many minutes. */
  clientCooldownMinutes: number;
  /** Auto-dismiss after this many seconds. */
  visibleSeconds: number;
  priority: number;
  expiresAtMs: number | null;
}

function bannerFromCampaign(
  campaign: GrowthCampaign,
  cfg: GrowthProgramConfig,
  priority: number
): EligibleAnnouncementBanner {
  return {
    announcementId: `camp_${campaign.campaignId}`,
    campaignId: campaign.campaignId,
    templateId: null,
    audience: campaign.audience,
    headline: (campaign.bannerHeadline || campaign.title).slice(0, 80),
    body: (campaign.bannerBody || campaign.description).slice(0, 200),
    kind: campaign.kind,
    ctaLabel: campaign.audience === 'DRIVER' ? 'View rewards' : 'View offers',
    ctaRoute: campaign.audience === 'DRIVER' ? 'DriverCare' : 'PassengerGrowth',
    clientCooldownMinutes: cfg.announcementClientCooldownMinutes,
    visibleSeconds: cfg.announcementVisibleSeconds,
    priority,
    expiresAtMs: campaign.endsAt,
  };
}

function bannerFromTemplate(
  templateId: string,
  audience: 'DRIVER' | 'PASSENGER',
  cfg: GrowthProgramConfig,
  priority: number
): EligibleAnnouncementBanner | null {
  const tpl = GROWTH_CAMPAIGN_TEMPLATES.find((t) => t.templateId === templateId);
  if (!tpl || tpl.audience !== audience) return null;
  return {
    announcementId: `tpl_${tpl.templateId}`,
    campaignId: null,
    templateId: tpl.templateId,
    audience,
    headline: tpl.bannerHeadline,
    body: tpl.bannerBody,
    kind: tpl.kind,
    ctaLabel: audience === 'DRIVER' ? 'View rewards' : 'View offers',
    ctaRoute: audience === 'DRIVER' ? 'DriverCare' : 'PassengerGrowth',
    clientCooldownMinutes: cfg.announcementClientCooldownMinutes,
    visibleSeconds: cfg.announcementVisibleSeconds,
    priority,
    expiresAtMs: null,
  };
}

/**
 * Server picks at most one eligible announcement for the role.
 * Active Firestore campaigns outrank built-in programme seeds.
 */
export async function getEligibleAnnouncementForUser(params: {
  uid: string;
  role: 'DRIVER' | 'PASSENGER';
  nowMs?: number;
}): Promise<{ announcement: EligibleAnnouncementBanner | null }> {
  const nowMs = params.nowMs ?? Date.now();
  const cfg = await getGrowthConfig();
  const candidates: EligibleAnnouncementBanner[] = [];

  const campaigns = await listGrowthCampaigns({
    audience: params.role,
    status: 'ACTIVE',
    activeAtMs: nowMs,
  });

  for (const camp of campaigns) {
    const remaining = Math.max(0, (camp.budgetCents || 0) - (camp.spentCents || 0));
    if (remaining <= 0) continue;
    candidates.push(bannerFromCampaign(camp, cfg, 100));
  }

  if (params.role === 'DRIVER') {
    const wallet = await getOrCreateDriverGrowthWallet(params.uid, cfg);
    if (cfg.newDriverEnabled && !wallet.newDriverRewardUnlocked && !wallet.fraudFlagged) {
      const b = bannerFromTemplate('tpl_card_payment_champion', 'DRIVER', cfg, 80);
      if (b) candidates.push(b);
    }
    if (
      cfg.elitePayChampionEnabled &&
      !(wallet as any).elitePayChampionUnlocked &&
      !wallet.fraudFlagged
    ) {
      const b = bannerFromTemplate('tpl_elite_pay_champion', 'DRIVER', cfg, 75);
      if (b) candidates.push(b);
    }
    if (cfg.driverReferralFlatRewardEnabled || cfg.driverReferralEnabled) {
      const b = bannerFromTemplate('tpl_refer_a_driver', 'DRIVER', cfg, 70);
      if (b) candidates.push(b);
    }
    if (cfg.midMonthMomentumEnabled) {
      const b = bannerFromTemplate('tpl_mid_month_momentum', 'DRIVER', cfg, 65);
      if (b) candidates.push(b);
    }
  } else {
    const profile = await getOrCreatePassengerGrowthProfile(params.uid, undefined, cfg);
    if (cfg.passengerWelcomeEnabled && !profile.welcomeBlockedReason && !profile.fraudFlagged) {
      const eliteRemaining = Math.max(
        0,
        ((profile as any).welcomeElitePayLimit ?? cfg.passengerWelcomeElitePayLimit) -
          ((profile as any).welcomeElitePayUsed ?? 0) -
          ((profile as any).welcomeElitePayHeld ?? 0)
      );
      const cardRemaining = Math.max(
        0,
        profile.welcomeCardLimit - profile.welcomeCardUsed - profile.welcomeCardHeld
      );
      if (eliteRemaining > 0 || cardRemaining > 0) {
        const b = bannerFromTemplate('tpl_passenger_welcome', 'PASSENGER', cfg, 80);
        if (b) {
          // Never advertise cash welcome while disabled / conflict unresolved.
          if (!isPassengerCashWelcomeActive(cfg)) {
            b.body = `Enjoy ${cfg.passengerWelcomeElitePayPercent}% off your first ${cfg.passengerWelcomeElitePayLimit} Elite Pay trips or ${cfg.passengerWelcomeCardPercent}% off your first ${cfg.passengerWelcomeCardLimit} card trips.`;
          }
          candidates.push(b);
        }
      }
    }
  }

  if (candidates.length === 0) return { announcement: null };
  candidates.sort((a, b) => b.priority - a.priority || a.headline.localeCompare(b.headline));
  return { announcement: candidates[0] };
}
