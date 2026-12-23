/**
 * Pure helpers for user-scoped growthCampaignProgress reads.
 * Prefer getAll by campaignId over scanning the whole subcollection.
 * Missing progress docs are display defaults — never treated as completed rewards.
 */

export const GROWTH_CAMPAIGN_PROGRESS_FETCH_MAX = 50;

export type GrowthCampaignRef = {
  campaignId?: string;
  kind?: string;
};

export type GrowthCampaignProgressDoc = {
  completedTrips?: number;
  earnedCents?: number;
  bonusCyclesAwarded?: number;
  status?: string;
};

export type MergedGrowthCampaignProgress = {
  completedTrips: number;
  earnedCents: number;
  bonusCyclesAwarded: number;
  status: string;
  source: 'STORED' | 'DEFAULT_ZERO';
};

export function campaignIdsForGrowthProgressFetch(
  campaigns: ReadonlyArray<GrowthCampaignRef>,
  max = GROWTH_CAMPAIGN_PROGRESS_FETCH_MAX
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const c of campaigns) {
    if (ids.length >= max) break;
    const id = String(c.campaignId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Merge only requested campaign progress. Missing docs ⇒ DEFAULT_ZERO (not completion).
 */
export function mergeGrowthCampaignProgress<T extends GrowthCampaignRef>(
  campaigns: ReadonlyArray<T>,
  progressByCampaignId: Map<string, GrowthCampaignProgressDoc> | Record<string, GrowthCampaignProgressDoc>
): Array<T & { driverProgress: MergedGrowthCampaignProgress }> {
  const map =
    progressByCampaignId instanceof Map
      ? progressByCampaignId
      : new Map(Object.entries(progressByCampaignId));

  return campaigns.map((c) => {
    const id = String(c.campaignId || '').trim();
    const stored = id ? map.get(id) : undefined;
    const completedTrips =
      typeof stored?.completedTrips === 'number' && Number.isFinite(stored.completedTrips)
        ? Math.max(0, Math.floor(stored.completedTrips))
        : 0;
    const earnedCents =
      typeof stored?.earnedCents === 'number' && Number.isFinite(stored.earnedCents)
        ? Math.max(0, Math.floor(stored.earnedCents))
        : 0;
    const bonusCyclesAwarded =
      typeof stored?.bonusCyclesAwarded === 'number' && Number.isFinite(stored.bonusCyclesAwarded)
        ? Math.max(0, Math.floor(stored.bonusCyclesAwarded))
        : 0;
    return {
      ...c,
      driverProgress: {
        completedTrips,
        earnedCents,
        bonusCyclesAwarded,
        status:
          typeof stored?.status === 'string' && stored.status.trim()
            ? stored.status.trim()
            : 'ELIGIBLE',
        source: stored ? ('STORED' as const) : ('DEFAULT_ZERO' as const),
      },
    };
  });
}

/** Build a Map from getAll snapshots — only existing docs count as STORED. */
export function progressMapFromSnapshots(
  snaps: Array<{ id: string; exists: boolean; data: () => Record<string, unknown> | undefined }>
): Map<string, GrowthCampaignProgressDoc> {
  const map = new Map<string, GrowthCampaignProgressDoc>();
  for (const s of snaps) {
    if (!s.exists) continue;
    map.set(s.id, (s.data() || {}) as GrowthCampaignProgressDoc);
  }
  return map;
}
