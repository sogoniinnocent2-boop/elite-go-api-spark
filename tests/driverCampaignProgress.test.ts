/**
 * Isolated pure unit tests — no Firestore / staging.
 */
import {
  DRIVER_CAMPAIGNS_ACTIVE_LIMIT,
  campaignIdsForProgressFetch,
  filterActiveCampaignWindow,
  mergeCampaignProgress,
} from '../src/services/driverCampaignProgress';

describe('driverCampaignProgress', () => {
  test('filters to currently active window only', () => {
    const now = 1_000_000;
    const out = filterActiveCampaignWindow(
      [
        { campaignId: 'live', isActive: true, startsAt: 0, endsAt: now + 1 },
        { campaignId: 'future', isActive: true, startsAt: now + 10, endsAt: now + 20 },
        { campaignId: 'expired', isActive: true, startsAt: 0, endsAt: now - 1 },
        { campaignId: 'inactive', isActive: false, startsAt: 0, endsAt: null },
      ],
      now
    );
    expect(out.map((c) => c.campaignId)).toEqual(['live']);
  });

  test('progress fetch ids are unique and ownership-scoped by caller campaign set', () => {
    const ids = campaignIdsForProgressFetch([
      { campaignId: 'a' },
      { campaignId: 'a' },
      { campaignId: 'b' },
      { campaignId: '' },
      {},
    ]);
    expect(ids).toEqual(['a', 'b']);
    expect(DRIVER_CAMPAIGNS_ACTIVE_LIMIT).toBe(50);
  });

  test('merge uses stored progress only for requested campaigns; defaults are not fake payouts', () => {
    const merged = mergeCampaignProgress(
      [
        { campaignId: 'a', title: 'A' },
        { campaignId: 'b', title: 'B' },
      ],
      new Map([
        ['a', { completedCount: 3, status: 'IN_PROGRESS' }],
        ['orphan', { completedCount: 99, status: 'SHOULD_NOT_APPEAR' }],
      ])
    );
    expect(merged).toHaveLength(2);
    expect(merged[0].progress).toMatchObject({
      completedCount: 3,
      status: 'IN_PROGRESS',
      source: 'STORED',
    });
    expect(merged[1].progress).toMatchObject({
      completedCount: 0,
      status: 'ELIGIBLE',
      source: 'DEFAULT_ELIGIBLE',
    });
    // Orphan progress for unrelated campaign ids is ignored.
    expect(merged.some((c) => c.progress.completedCount === 99)).toBe(false);
  });

  test('large progress maps do not expand campaign set', () => {
    const progress = new Map<string, { completedCount: number }>();
    for (let i = 0; i < 500; i++) progress.set(`camp-${i}`, { completedCount: i });
    const merged = mergeCampaignProgress(
      [
        { campaignId: 'camp-1' },
        { campaignId: 'camp-2' },
      ],
      progress
    );
    expect(merged).toHaveLength(2);
    expect(merged[0].progress.completedCount).toBe(1);
    expect(merged[1].progress.completedCount).toBe(2);
  });
});
