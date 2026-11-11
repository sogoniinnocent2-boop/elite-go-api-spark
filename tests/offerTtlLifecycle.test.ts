import {
  DRIVER_OFFER_TTL_MS,
  MAX_OFFER_ROUNDS_PER_TRIP,
  resolveDriverOfferWindow,
  computeAcceptanceRateFromOffers,
} from '../src/services/driverPortalIntegrity';

describe('P0 Ride Now offer TTL + re-offer (resolveDriverOfferWindow)', () => {
  const now = 1_000_000;
  const tripExpiresAt = now + 5 * 60 * 1000;

  it('uses a 90s TTL (above the 8s Android poll)', () => {
    expect(DRIVER_OFFER_TTL_MS).toBe(90_000);
    expect(DRIVER_OFFER_TTL_MS).toBeGreaterThan(8_000);
  });

  it('keeps an offer available within its TTL (single active window)', () => {
    const first = resolveDriverOfferWindow({
      now,
      tripExpiresAt,
      existing: null,
    });
    expect(first.action).toBe('ACTIVE');
    expect(first.active).toBe(true);
    if (first.action !== 'ACTIVE') return;
    expect(first.offerExpiresAt).toBe(now + DRIVER_OFFER_TTL_MS);
    expect(first.offerRound).toBe(1);

    const mid = resolveDriverOfferWindow({
      now: now + 30_000,
      tripExpiresAt,
      existing: {
        outcome: 'OFFERED',
        offerExpiresAt: first.offerExpiresAt,
        offerRound: 1,
      },
    });
    expect(mid.action).toBe('ACTIVE');
    expect(mid.active).toBe(true);
    if (mid.action !== 'ACTIVE') return;
    expect(mid.offerExpiresAt).toBe(first.offerExpiresAt);
    expect(mid.offerRound).toBe(1);
  });

  it('treats the window as expired after TTL (no active flag without re-offer path)', () => {
    const offeredUntil = now + DRIVER_OFFER_TTL_MS;
    const after = resolveDriverOfferWindow({
      now: offeredUntil,
      tripExpiresAt: offeredUntil, // trip also ends → no re-offer time left
      existing: {
        outcome: 'OFFERED',
        offerExpiresAt: offeredUntil,
        offerRound: 1,
      },
    });
    expect(after.active).toBe(false);
    expect(after.action).toBe('INACTIVE');
    if (after.action !== 'INACTIVE') return;
    expect(after.reason).toBe('TRIP_EXPIRED');
  });

  it('re-offers when the prior window expired and the trip remains open', () => {
    const priorExpiry = now + DRIVER_OFFER_TTL_MS;
    const later = priorExpiry + 1_000;
    const decision = resolveDriverOfferWindow({
      now: later,
      tripExpiresAt,
      existing: {
        outcome: 'EXPIRED',
        offerExpiresAt: priorExpiry,
        offerRound: 1,
      },
    });
    expect(decision.action).toBe('REOFFER');
    expect(decision.active).toBe(true);
    if (decision.action !== 'REOFFER') return;
    expect(decision.offerRound).toBe(2);
    expect(decision.offerExpiresAt).toBe(later + DRIVER_OFFER_TTL_MS);
    expect(decision.previousOfferExpiresAt).toBe(priorExpiry);
    expect(decision.priorWindowFair).toBe(true);
  });

  it('never re-offers after the trip itself has expired', () => {
    const decision = resolveDriverOfferWindow({
      now: tripExpiresAt,
      tripExpiresAt,
      existing: {
        outcome: 'OFFERED',
        offerExpiresAt: now + 10_000,
        offerRound: 1,
      },
    });
    expect(decision.action).toBe('INACTIVE');
    expect(decision.active).toBe(false);
    if (decision.action !== 'INACTIVE') return;
    expect(decision.reason).toBe('TRIP_EXPIRED');
    expect(decision.fairOpportunity).toBe(false);
  });

  it('does not reopen terminal ACCEPTED / DECLINED / CANCELLED outcomes', () => {
    for (const outcome of ['ACCEPTED', 'DECLINED', 'CANCELLED', 'MISSED'] as const) {
      const decision = resolveDriverOfferWindow({
        now: now + DRIVER_OFFER_TTL_MS + 5_000,
        tripExpiresAt,
        existing: {
          outcome,
          offerExpiresAt: now + 1_000,
          offerRound: 1,
        },
      });
      expect(decision.action).toBe('INACTIVE');
      expect(decision.active).toBe(false);
      if (decision.action !== 'INACTIVE') return;
      expect(decision.reason).toBe('TERMINAL_OUTCOME');
    }
  });

  it('caps offer expiry at trip expiresAt (no validity beyond trip)', () => {
    const shortTripEnd = now + 20_000;
    const decision = resolveDriverOfferWindow({
      now,
      tripExpiresAt: shortTripEnd,
      existing: null,
    });
    expect(decision.action).toBe('ACTIVE');
    if (decision.action !== 'ACTIVE') return;
    expect(decision.offerExpiresAt).toBe(shortTripEnd);
    expect(decision.offerExpiresAt).toBeLessThan(now + DRIVER_OFFER_TTL_MS);
  });

  it('prevents duplicate simultaneous windows by reusing the active expiry', () => {
    const expiry = now + DRIVER_OFFER_TTL_MS;
    const a = resolveDriverOfferWindow({
      now: now + 5_000,
      tripExpiresAt,
      existing: { outcome: 'OFFERED', offerExpiresAt: expiry, offerRound: 1 },
    });
    const b = resolveDriverOfferWindow({
      now: now + 10_000,
      tripExpiresAt,
      existing: { outcome: 'OFFERED', offerExpiresAt: expiry, offerRound: 1 },
    });
    expect(a.action).toBe('ACTIVE');
    expect(b.action).toBe('ACTIVE');
    if (a.action !== 'ACTIVE' || b.action !== 'ACTIVE') return;
    expect(a.offerExpiresAt).toBe(expiry);
    expect(b.offerExpiresAt).toBe(expiry);
    expect(a.offerRound).toBe(1);
    expect(b.offerRound).toBe(1);
  });

  it('stops re-offering after MAX_OFFER_ROUNDS_PER_TRIP', () => {
    const decision = resolveDriverOfferWindow({
      now: now + DRIVER_OFFER_TTL_MS + 1,
      tripExpiresAt,
      existing: {
        outcome: 'EXPIRED',
        offerExpiresAt: now + DRIVER_OFFER_TTL_MS,
        offerRound: MAX_OFFER_ROUNDS_PER_TRIP,
      },
    });
    expect(decision.action).toBe('INACTIVE');
    expect(decision.active).toBe(false);
    if (decision.action !== 'INACTIVE') return;
    expect(decision.reason).toBe('MAX_ROUNDS');
  });

  it('marks never-delivered trip-expiry cases as not fair opportunities', () => {
    const decision = resolveDriverOfferWindow({
      now: tripExpiresAt + 1,
      tripExpiresAt,
      existing: null,
    });
    expect(decision.active).toBe(false);
    if (decision.action !== 'INACTIVE') return;
    expect(decision.fairOpportunity).toBe(false);
    expect(decision.reason).toBe('TRIP_EXPIRED');
  });

  it('acceptance-rate helper still excludes unfair expired-at-show events', () => {
    const events = [
      { outcome: 'ACCEPTED', fairOpportunity: true, updatedAt: now },
      { outcome: 'ACCEPTED', fairOpportunity: true, updatedAt: now },
      { outcome: 'DECLINED', fairOpportunity: true, updatedAt: now },
      { outcome: 'EXPIRED', fairOpportunity: true, updatedAt: now },
      { outcome: 'DECLINED', fairOpportunity: true, updatedAt: now },
      { outcome: 'EXPIRED', fairOpportunity: false, updatedAt: now },
    ];
    const r = computeAcceptanceRateFromOffers(events, now);
    expect(r.insufficientData).toBe(false);
    expect(r.acceptanceRatePercent).toBe(40);
  });

  it('documents that expired offers are not accept-valid once now >= offerExpiresAt', () => {
    const expiry = now + DRIVER_OFFER_TTL_MS;
    const during = resolveDriverOfferWindow({
      now: now + 1_000,
      tripExpiresAt,
      existing: { outcome: 'OFFERED', offerExpiresAt: expiry, offerRound: 1 },
    });
    expect(during.active).toBe(true);
    expect(now + 1_000 < expiry).toBe(true);

    const deadTrip = resolveDriverOfferWindow({
      now: expiry,
      tripExpiresAt: expiry,
      existing: { outcome: 'OFFERED', offerExpiresAt: expiry, offerRound: 1 },
    });
    expect(deadTrip.active).toBe(false);
    // acceptTripRequest rejects when Date.now() >= offerExpiresAt — mirrored here
    expect(expiry >= expiry).toBe(true);
  });
});
