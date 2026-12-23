/**
 * Pure helpers for driver campaign listing + progress merge.
 * Progress is keyed by campaignId under users/{driverUid}/campaignProgress/{campaignId}.
 */

export const DRIVER_CAMPAIGNS_ACTIVE_LIMIT = 50;

export type CampaignDoc = {
  campaignId?: string;
  isActive?: boolean;
  startsAt?: number | null;
  endsAt?: number | null;
  [key: string]: unknown;
};

export type CampaignProgressDoc = {
  completedCount?: number;
  status?: string;
  note?: string;
  [key: string]: unknown;
};

export type CampaignWithProgress = CampaignDoc & {
  progress: {
    completedCount: number;
    status: string;
    note: string;
    source: 'STORED' | 'DEFAULT_ELIGIBLE';
  };
};

export function filterActiveCampaignWindow(
  campaigns: CampaignDoc[],
  nowMs: number = Date.now()
): CampaignDoc[] {
  return campaigns.filter((c) => {
    if (c.isActive === false) return false;
    const startsAt = typeof c.startsAt === 'number' ? c.startsAt : 0;
    const endsAt = c.endsAt == null ? null : Number(c.endsAt);
    if (startsAt > nowMs) return false;
    if (endsAt != null && Number.isFinite(endsAt) && endsAt < nowMs) return false;
    return true;
  });
}

export function campaignIdsForProgressFetch(campaigns: CampaignDoc[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const c of campaigns) {
    const id = String(c.campaignId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Merge only the progress docs that correspond to the active campaign set.
 * Missing progress ⇒ DEFAULT_ELIGIBLE with zero completedCount (not fabricated rewards).
 */
export function mergeCampaignProgress(
  campaigns: CampaignDoc[],
  progressByCampaignId: Map<string, CampaignProgressDoc> | Record<string, CampaignProgressDoc>
): CampaignWithProgress[] {
  const map =
    progressByCampaignId instanceof Map
      ? progressByCampaignId
      : new Map(Object.entries(progressByCampaignId));

  return campaigns.map((c) => {
    const id = String(c.campaignId || '').trim();
    const stored = id ? map.get(id) : undefined;
    const completedCount =
      typeof stored?.completedCount === 'number' && Number.isFinite(stored.completedCount)
        ? Math.max(0, Math.floor(stored.completedCount))
        : 0;
    const status =
      typeof stored?.status === 'string' && stored.status.trim()
        ? stored.status.trim()
        : 'ELIGIBLE';
    return {
      ...c,
      progress: {
        completedCount,
        status,
        note:
          typeof stored?.note === 'string' && stored.note.trim()
            ? stored.note
            : 'Progress is based on verified completed trips only. Rewards require backend eligibility checks.',
        source: stored ? 'STORED' : 'DEFAULT_ELIGIBLE',
      },
    };
  });
}
