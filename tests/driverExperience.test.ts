/**
 * Driver Experience — pure helpers + auth gates (no Firestore emulator required).
 */

import request from 'supertest';
import app from '../src/app';
import {
  DEFAULT_WORK_REST_POLICY,
  enrichOfferBreakdown,
  getUiStrings,
  ONLINE_ACCRUAL_MAX_GAP_MS,
  onlineAccrualMs,
  sessionResetByInactivity,
  SUPPORTED_UI_LOCALES,
} from '../src/services/driverExperienceService';

describe('Driver Experience — online time accrual', () => {
  const now = 1_800_000_000_000;

  it('credits the full gap between regular heartbeats', () => {
    expect(onlineAccrualMs(now - 20_000, now)).toBe(20_000);
  });

  it('does not count a dead-app silence as worked time', () => {
    const threeWeeks = 21 * 24 * 3600 * 1000;
    expect(onlineAccrualMs(now - threeWeeks, now)).toBe(ONLINE_ACCRUAL_MAX_GAP_MS);
  });

  it('credits nothing without a previous event or with a clock moving backwards', () => {
    expect(onlineAccrualMs(0, now)).toBe(0);
    expect(onlineAccrualMs(now + 5_000, now)).toBe(0);
  });
});

describe('Driver Experience — session reset after rest-length inactivity', () => {
  const now = 1_800_000_000_000;
  const hour = 3600 * 1000;

  it('starts a new session after an overnight break', () => {
    expect(sessionResetByInactivity(now - 9 * hour, now, 4)).toBe(true);
  });

  it('resets exactly at the configured rest period', () => {
    expect(sessionResetByInactivity(now - 4 * hour, now, 4)).toBe(true);
    expect(sessionResetByInactivity(now - 4 * hour + 1, now, 4)).toBe(false);
  });

  it('keeps the session through short breaks and without history', () => {
    expect(sessionResetByInactivity(now - 30 * 60 * 1000, now, 4)).toBe(false);
    expect(sessionResetByInactivity(0, now, 4)).toBe(false);
  });

  it('defaults to the approved 12h on / 4h rest guidance', () => {
    expect(DEFAULT_WORK_REST_POLICY.proposedRestHoursAfterCap).toBe(4);
  });
});

describe('Driver Experience — work/rest policy defaults', () => {
  it('defaults to 12h session cap with mandatory rest OFF', () => {
    expect(DEFAULT_WORK_REST_POLICY.sessionCapHours).toBe(12);
    expect(DEFAULT_WORK_REST_POLICY.mandatoryRestEnabled).toBe(false);
    expect(DEFAULT_WORK_REST_POLICY.legalReviewNote.length).toBeGreaterThan(40);
  });

  it('does not claim proposed rest is legally sufficient', () => {
    expect(DEFAULT_WORK_REST_POLICY.legalReviewNote.toLowerCase()).toContain('legal review');
  });
});

describe('Driver Experience — enrichOfferBreakdown', () => {
  it('builds fare breakdown from cents + commission without inventing journey distance', () => {
    const enriched = enrichOfferBreakdown({
      fareEstimate: 150,
      fareEstimateCents: 15000,
      commissionRatePercent: 20,
      pickupDistanceKm: 3.2,
      distanceKm: null,
      destinationAddress: 'Sandton City, Johannesburg',
    });
    expect(enriched.pickupDistanceKm).toBe(3.2);
    expect(enriched.journeyDistanceKm).toBeNull();
    expect(enriched.journeyDistanceIsEstimate).toBe(true);
    expect(enriched.destinationArea).toBe('Sandton City');
    expect(enriched.fareBreakdown.grossFareCents).toBe(15000);
    expect(enriched.fareBreakdown.estimatedCommissionCents).toBe(3000);
    expect(enriched.fareBreakdown.estimatedDriverNetCents).toBe(12000);
  });

  it('falls back to fareEstimate rand when cents missing', () => {
    const enriched = enrichOfferBreakdown({
      fareEstimate: 80.5,
      fareEstimateCents: null,
      commissionRatePercent: null,
      pickupDistanceKm: 1,
      distanceKm: 12.5,
      destinationAddress: 'OR Tambo',
    });
    expect(enriched.fareBreakdown.grossFareCents).toBe(8050);
    expect(enriched.fareBreakdown.estimatedCommissionCents).toBeNull();
    expect(enriched.journeyDistanceIsEstimate).toBe(false);
  });
});

describe('Driver Experience — localisation', () => {
  it('supports en, zu, tn, st, xh', () => {
    expect([...SUPPORTED_UI_LOCALES]).toEqual(['en', 'zu', 'tn', 'st', 'xh']);
  });

  it('returns isiZulu nav strings', () => {
    const pack = getUiStrings('zu');
    expect(pack.locale).toBe('zu');
    expect(pack.strings.home).toBe('Ikhaya');
    expect(pack.strings.more).toBe('Okuningi');
  });

  it('falls back to English for unknown locale', () => {
    expect(getUiStrings('fr').locale).toBe('en');
  });
});

describe('Driver Experience — auth gates', () => {
  const paths = [
    '/api/v1/driver/work-hours',
    '/api/v1/driver/inspections/latest',
    '/api/v1/driver/safety-incidents',
    '/api/v1/driver/maintenance',
    '/api/v1/driver/expenses',
    '/api/v1/driver/savings-goal',
    '/api/v1/driver/tax-documents',
    '/api/v1/driver/schedule',
    '/api/v1/driver/scheduled-trips',
    '/api/v1/driver/compliments',
    '/api/v1/driver/achievements',
    '/api/v1/driver/learning',
    '/api/v1/driver/sync-status',
    '/api/v1/driver/security',
    '/api/v1/driver/locale',
    '/api/v1/driver/admin/experience/work-rest-policy',
  ];

  for (const path of paths) {
    it(`rejects unauthenticated GET ${path}`, async () => {
      const res = await request(app).get(path);
      expect([401, 403]).toContain(res.status);
    });
  }

  it('rejects unauthenticated POST inspection', async () => {
    const res = await request(app).post('/api/v1/driver/inspections').send({});
    expect([401, 403]).toContain(res.status);
  });

  it('rejects unauthenticated offline action enqueue', async () => {
    const res = await request(app)
      .post('/api/v1/driver/offline-actions')
      .send({ actionType: 'TEST', clientActionId: 'x', payload: {} });
    expect([401, 403]).toContain(res.status);
  });
});
