import {
  driverRatingWindowOpen,
  mutualRatingsVisible
} from '../src/services/driverPassengerRatingService';

describe('driverPassengerRatingService helpers', () => {
  it('keeps the rating window open within 72 hours', () => {
    const now = 1_700_000_000_000;
    expect(driverRatingWindowOpen(now - 24 * 60 * 60 * 1000, now)).toBe(true);
    expect(driverRatingWindowOpen(now - 80 * 60 * 60 * 1000, now)).toBe(false);
  });

  it('reveals mutual ratings when both sides submitted', () => {
    expect(
      mutualRatingsVisible({ passengerRating: 5, driverRating: 4, completedAt: Date.now() })
    ).toBe(true);
  });

  it('hides counterpart rating until the window closes if only one side rated', () => {
    const now = 1_700_000_000_000;
    expect(
      mutualRatingsVisible(
        { passengerRating: 5, completedAt: now - 60 * 60 * 1000 },
        now
      )
    ).toBe(false);
    expect(
      mutualRatingsVisible(
        { passengerRating: 5, completedAt: now - 80 * 60 * 60 * 1000 },
        now
      )
    ).toBe(true);
  });
});
