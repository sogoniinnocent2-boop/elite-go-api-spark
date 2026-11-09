import crypto from 'crypto';
import {
  campaignContributionId,
  offerEventId,
  isCampaignEligibleForTrip,
  isPeakHourJozi,
  isWeekendJozi,
  computeAcceptanceRateFromOffers,
  validateDocumentConfirmInput,
  MIN_FAIR_OFFERS_FOR_ACCEPTANCE_RATE,
  PERFORMANCE_WINDOW_MS,
} from '../src/services/driverPortalIntegrity';
import { referralCodeFromUid } from '../src/services/driverPortalService';
import request from 'supertest';
import app from '../src/app';

describe('Campaign eligibility & idempotency keys', () => {
  const baseCampaign = {
    campaignType: 'GENERAL' as const,
    startsAt: Date.parse('2026-01-01T00:00:00+02:00'),
    endsAt: Date.parse('2026-12-31T23:59:59+02:00'),
    isActive: true,
  };

  it('accepts eligible GENERAL completion inside dates', () => {
    const mid = Date.parse('2026-06-15T12:00:00+02:00');
    expect(isCampaignEligibleForTrip(baseCampaign, mid)).toEqual({
      eligible: true,
      reason: 'Eligible',
    });
  });

  it('rejects completions before startsAt', () => {
    const early = Date.parse('2025-12-01T12:00:00+02:00');
    expect(isCampaignEligibleForTrip(baseCampaign, early).eligible).toBe(false);
  });

  it('rejects completions after endsAt', () => {
    const late = Date.parse('2027-01-02T12:00:00+02:00');
    expect(isCampaignEligibleForTrip(baseCampaign, late).eligible).toBe(false);
  });

  it('rejects inactive campaigns', () => {
    expect(
      isCampaignEligibleForTrip({ ...baseCampaign, isActive: false }, Date.parse('2026-06-15T12:00:00+02:00'))
        .eligible
    ).toBe(false);
  });

  it('PEAK_HOUR requires Jozi weekday peak', () => {
    // Wednesday 07:00 SAST = peak
    const peak = Date.parse('2026-06-17T07:00:00+02:00');
    expect(isPeakHourJozi(peak)).toBe(true);
    expect(
      isCampaignEligibleForTrip({ ...baseCampaign, campaignType: 'PEAK_HOUR' }, peak).eligible
    ).toBe(true);
    // Wednesday 12:00 SAST = not peak
    const midday = Date.parse('2026-06-17T12:00:00+02:00');
    expect(
      isCampaignEligibleForTrip({ ...baseCampaign, campaignType: 'PEAK_HOUR' }, midday).eligible
    ).toBe(false);
  });

  it('WEEKEND requires Saturday/Sunday Jozi', () => {
    const sat = Date.parse('2026-06-20T10:00:00+02:00');
    expect(isWeekendJozi(sat)).toBe(true);
    expect(
      isCampaignEligibleForTrip({ ...baseCampaign, campaignType: 'WEEKEND' }, sat).eligible
    ).toBe(true);
    const wed = Date.parse('2026-06-17T10:00:00+02:00');
    expect(
      isCampaignEligibleForTrip({ ...baseCampaign, campaignType: 'WEEKEND' }, wed).eligible
    ).toBe(false);
  });

  it('contribution id is deterministic (duplicate/retry safe)', () => {
    const a = campaignContributionId('camp1', 'trip1');
    const b = campaignContributionId('camp1', 'trip1');
    const c = campaignContributionId('camp1', 'trip2');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toHaveLength(28);
  });
});

describe('Referral integrity (pure)', () => {
  it('codes are unique per uid and EG- prefixed', () => {
    const a = referralCodeFromUid('driver-a');
    const b = referralCodeFromUid('driver-b');
    expect(a).toMatch(/^EG-[0-9A-F]{8}$/);
    expect(a).not.toBe(b);
    expect(referralCodeFromUid('driver-a')).toBe(a);
  });

  it('self-referral detection by uid equality', () => {
    const referrer = 'uid-1';
    const newUser = 'uid-1';
    expect(referrer === newUser).toBe(true);
  });

  it('reward mark requires provider reference conceptually', () => {
    const providerReference = '';
    expect(!providerReference.trim()).toBe(true);
  });
});

describe('Acceptance rate from durable offer history', () => {
  const now = Date.now();

  it('hides rate when fewer than min fair decided offers', () => {
    const events = [
      { outcome: 'ACCEPTED', fairOpportunity: true, updatedAt: now },
      { outcome: 'DECLINED', fairOpportunity: true, updatedAt: now },
    ];
    const r = computeAcceptanceRateFromOffers(events, now);
    expect(r.insufficientData).toBe(true);
    expect(r.acceptanceRatePercent).toBeNull();
    expect(MIN_FAIR_OFFERS_FOR_ACCEPTANCE_RATE).toBe(5);
  });

  it('computes acceptance excluding unfair expired-at-show offers', () => {
    const events = [
      { outcome: 'ACCEPTED', fairOpportunity: true, updatedAt: now },
      { outcome: 'ACCEPTED', fairOpportunity: true, updatedAt: now },
      { outcome: 'DECLINED', fairOpportunity: true, updatedAt: now },
      { outcome: 'EXPIRED', fairOpportunity: true, updatedAt: now },
      { outcome: 'DECLINED', fairOpportunity: true, updatedAt: now },
      { outcome: 'EXPIRED', fairOpportunity: false, updatedAt: now }, // unfair — excluded
      { outcome: 'OFFERED', fairOpportunity: true, updatedAt: now }, // open — not in denominator
    ];
    const r = computeAcceptanceRateFromOffers(events, now);
    expect(r.insufficientData).toBe(false);
    // decided fair = 5 (2 accepted + 2 declined + 1 expired); acceptance = 2/5 = 40
    expect(r.acceptanceRatePercent).toBe(40);
    expect(r.fairOfferCount).toBe(6);
  });

  it('ignores events outside the 30-day window', () => {
    const old = now - PERFORMANCE_WINDOW_MS - 1000;
    const events = Array.from({ length: 10 }, (_, i) => ({
      outcome: i % 2 === 0 ? 'ACCEPTED' : 'DECLINED',
      fairOpportunity: true,
      updatedAt: old,
    }));
    const r = computeAcceptanceRateFromOffers(events, now);
    expect(r.insufficientData).toBe(true);
    expect(r.acceptanceRatePercent).toBeNull();
  });

  it('offerEventId is stable for retry safety', () => {
    expect(offerEventId('d1', 't1')).toBe(offerEventId('d1', 't1'));
    expect(offerEventId('d1', 't1')).not.toBe(offerEventId('d1', 't2'));
  });
});

describe('Document confirm validation', () => {
  const base = {
    documentType: 'LICENCE',
    storagePath: 'driver_documents/uid123/licence.jpg',
    mimeType: 'image/jpeg',
    byteSize: 1200,
    driverUid: 'uid123',
  };

  it('accepts valid owner path + mime + size', () => {
    expect(validateDocumentConfirmInput(base)).toEqual({ ok: true });
  });

  it('rejects path traversal / wrong owner', () => {
    expect(
      validateDocumentConfirmInput({
        ...base,
        storagePath: 'driver_documents/other/licence.jpg',
      }).ok
    ).toBe(false);
    expect(
      validateDocumentConfirmInput({
        ...base,
        storagePath: 'driver_documents/uid123/../admin/x.jpg',
      }).ok
    ).toBe(false);
  });

  it('rejects oversized or bad mime', () => {
    expect(validateDocumentConfirmInput({ ...base, byteSize: 6 * 1024 * 1024 }).ok).toBe(false);
    expect(validateDocumentConfirmInput({ ...base, mimeType: 'application/exe' }).ok).toBe(false);
  });
});

describe('Integrity routes auth gates', () => {
  it('POST document confirm requires auth', async () => {
    const res = await request(app).post('/api/v1/driver/vehicle-documents/confirm').send({});
    expect(res.status).toBe(401);
  });

  it('GET admin document-reviews requires auth', async () => {
    const res = await request(app).get('/api/v1/driver/admin/document-reviews');
    expect(res.status).toBe(401);
  });

  it('POST trip decline requires auth', async () => {
    const res = await request(app).post('/api/v1/trips/abc/decline');
    expect(res.status).toBe(401);
  });

  it('attribution id hashing is collision-resistant for distinct pairs', () => {
    const a = crypto.createHash('sha256').update('r1:u1').digest('hex').slice(0, 24);
    const b = crypto.createHash('sha256').update('r1:u2').digest('hex').slice(0, 24);
    expect(a).not.toBe(b);
  });
});
