import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  assertCanMarkVerified,
  canReviewerApprove,
  decidePickupPoint,
  isPassengerVisibleVerified,
  listedMallCatalogueAsUnverified,
  setPickupCatalogueStoreForTests,
  submitPickupPointProposal,
  toPassengerPickupPoint,
} from '../src/services/maps/verifiedPickupCatalogue';

describe('verified pickup catalogue honesty', () => {
  beforeEach(() => {
    setPickupCatalogueStoreForTests(null);
  });

  it('keeps every curated mall gate UNVERIFIED', () => {
    const rows = listedMallCatalogueAsUnverified();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.verificationStatus === 'UNVERIFIED')).toBe(true);
    expect(rows.every((r) => toPassengerPickupPoint(r) == null)).toBe(true);
  });

  it('does not treat a user submission as verified', async () => {
    const proposal = await submitPickupPointProposal({
      submitterUid: 'staff-1',
      locationName: 'Rosebank Mall',
      locationType: 'SHOPPING_MALL',
      entranceName: 'Bath Avenue gate',
      latitude: -26.1462,
      longitude: 28.0414,
    });
    expect(proposal.verificationStatus).toBe('PENDING_REVIEW');
    expect(isPassengerVisibleVerified(proposal)).toBe(false);
  });

  it('blocks self-approval and requires evidence', async () => {
    expect(canReviewerApprove('staff-1', 'staff-1')).toBe(false);
    const proposal = await submitPickupPointProposal({
      submitterUid: 'staff-1',
      locationName: 'Chris Hani Baragwanath Hospital',
      locationType: 'HOSPITAL',
      entranceName: 'Main vehicle entrance',
      latitude: -26.261,
      longitude: 27.942,
    });
    await expect(
      decidePickupPoint({
        id: proposal.id,
        reviewerUid: 'staff-1',
        decision: 'VERIFIED',
        evidenceReference: 'site-photo-1',
      }),
    ).rejects.toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN' });
    expect(() => assertCanMarkVerified(proposal, 'reviewer-2', '')).toThrow(/evidence/i);
  });

  it('refuses to promote the locked curated catalogue', async () => {
    await expect(
      decidePickupPoint({
        id: 'catalogue:rosebank-mall-bath',
        reviewerUid: 'reviewer-2',
        decision: 'VERIFIED',
        evidenceReference: 'none',
      }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_LOCKED' });
  });
});
