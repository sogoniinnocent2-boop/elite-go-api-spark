import {
  GROWTH_CAMPAIGN_PROGRESS_FETCH_MAX,
  campaignIdsForGrowthProgressFetch,
  mergeGrowthCampaignProgress,
  progressMapFromSnapshots,
} from '../src/services/growth/growthCampaignProgressReads';

describe('growthCampaignProgressReads', () => {
  test('campaign ids are unique, capped, and ignore blanks', () => {
    const ids = campaignIdsForGrowthProgressFetch([
      { campaignId: 'a' },
      { campaignId: 'a' },
      { campaignId: '' },
      { campaignId: 'b' },
      {},
    ]);
    expect(ids).toEqual(['a', 'b']);
    expect(GROWTH_CAMPAIGN_PROGRESS_FETCH_MAX).toBe(50);
  });

  test('missing progress docs are DEFAULT_ZERO — not successful completion', () => {
    const merged = mergeGrowthCampaignProgress(
      [
        { campaignId: 'live', kind: 'FUEL_ASSISTANCE' },
        { campaignId: 'missing', kind: 'MONTH_END_WEEK_3' },
      ],
      new Map([['live', { completedTrips: 4, earnedCents: 1200, status: 'IN_PROGRESS' }]])
    );
    expect(merged[0].driverProgress).toMatchObject({
      completedTrips: 4,
      earnedCents: 1200,
      source: 'STORED',
      status: 'IN_PROGRESS',
    });
    expect(merged[1].driverProgress).toMatchObject({
      completedTrips: 0,
      earnedCents: 0,
      source: 'DEFAULT_ZERO',
      status: 'ELIGIBLE',
    });
  });

  test('orphan progress outside requested campaign set is ignored', () => {
    const merged = mergeGrowthCampaignProgress(
      [{ campaignId: 'only' }],
      new Map([
        ['only', { completedTrips: 1 }],
        ['orphan', { completedTrips: 99, earnedCents: 99999 }],
      ])
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].driverProgress.completedTrips).toBe(1);
    expect(merged.some((c) => c.driverProgress.completedTrips === 99)).toBe(false);
  });

  test('progressMapFromSnapshots drops missing docs', () => {
    const map = progressMapFromSnapshots([
      { id: 'a', exists: true, data: () => ({ completedTrips: 2 }) },
      { id: 'b', exists: false, data: () => undefined },
    ]);
    expect(map.has('a')).toBe(true);
    expect(map.has('b')).toBe(false);
    expect(map.get('a')?.completedTrips).toBe(2);
  });
});
