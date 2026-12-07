import { describe, it, expect } from '@jest/globals';
import { computeFare, type FareInput, type PricingSignals } from '../src/services/pricing/pricingEngine';
import { DEFAULT_PRICING_CONFIG, type PricingConfig } from '../src/services/pricing/pricingConfig';
import { evaluateZoneDemand, zoneIdFor } from '../src/services/pricing/demandEngine';
import { easterSunday, isSaPublicHoliday } from '../src/services/pricing/saPublicHolidays';
import { CATEGORY_TARIFF, type RideCategoryId } from '../src/services/pricing/categoryTariffs';

const RUSTENBURG = { latitude: -25.6544, longitude: 27.2559 };
const journey: FareInput = {
  categoryId: 'standard',
  distanceMeters: 10_900,
  durationSeconds: 15 * 60,
  pickup: RUSTENBURG,
};

/** Johannesburg local wall-clock time → epoch ms. */
function sast(iso: string): number {
  return new Date(`${iso}+02:00`).getTime();
}

const TUE_OFFPEAK = sast('2026-12-08T11:00:00');
const TUE_RUSH = sast('2026-12-08T07:30:00');

function fare(signals: Partial<PricingSignals>, config: PricingConfig = DEFAULT_PRICING_CONFIG, input = journey) {
  return computeFare(input, { pickupAtMs: TUE_OFFPEAK, ...signals }, config);
}

describe('M21 parity with today\'s tariff when dynamic pricing is off', () => {
  const off = { ...DEFAULT_PRICING_CONFIG, dynamicPricingEnabled: false };
  it.each(Object.keys(CATEGORY_TARIFF) as RideCategoryId[])('%s matches round(max(min, base + km × perKm))', (id) => {
    const t = CATEGORY_TARIFF[id];
    for (const km of [0, 1.2, 3.7, 10.9, 16.6, 42.3, 120]) {
      const expectedZar = Math.round(Math.max(t.minZar, t.baseZar + km * t.perKmZar));
      const b = computeFare({ ...journey, categoryId: id, distanceMeters: Math.round(km * 1000) }, { pickupAtMs: TUE_RUSH }, off);
      expect(b.totalCents).toBe(expectedZar * 100);
      expect(b.adjustments).toEqual([]);
      expect(b.dynamicFactorBp).toBe(10_000);
    }
  });
});

describe('M21 same journey, different conditions', () => {
  it('Tuesday rush hour costs more than Tuesday off-peak', () => {
    const offPeak = fare({});
    const rush = fare({ pickupAtMs: TUE_RUSH });
    expect(offPeak.totalCents).toBe(16_100);
    expect(rush.adjustments.map((a) => a.code)).toEqual(['MORNING_RUSH']);
    expect(rush.totalCents).toBe(17_700);
    expect(rush.passengerReasons).toContain('Busy morning commute');
  });

  it('Saturday midday matches weekday off-peak; Saturday night has a weekend adjustment', () => {
    expect(fare({ pickupAtMs: sast('2026-12-12T11:00:00') }).totalCents).toBe(16_100);
    const satNight = fare({ pickupAtMs: sast('2026-12-12T21:30:00') });
    expect(satNight.adjustments.map((a) => a.code)).toEqual(['WEEKEND_NIGHT']);
    expect(satNight.totalCents).toBe(16_900);
  });

  it('public holiday (Day of Reconciliation, Wed 16 Dec 2026) adds the holiday adjustment', () => {
    const holiday = fare({ pickupAtMs: sast('2026-12-16T11:00:00') });
    expect(holiday.adjustments.map((a) => a.code)).toEqual(['PUBLIC_HOLIDAY']);
    expect(holiday.totalCents).toBe(16_900);
  });

  it('traffic raises the fare only when traffic data is supplied', () => {
    const unavailable = fare({ trafficRatio: null });
    expect(unavailable.signals.traffic).toBe('UNAVAILABLE');
    expect(unavailable.totalCents).toBe(16_100);
    const heavy = fare({ trafficRatio: 1.6 });
    expect(heavy.signals.traffic).toBe('AVAILABLE');
    expect(heavy.adjustments).toEqual([{ code: 'TRAFFIC', adjustmentBp: 1_000, reason: 'Higher traffic on your route' }]);
    expect(heavy.totalCents).toBe(17_700);
  });

  it('weather and event data unavailable → no adjustment', () => {
    const b = fare({ severeWeather: undefined, verifiedEvent: undefined });
    expect(b.signals.weather).toBe('UNAVAILABLE');
    expect(b.signals.events).toBe('UNAVAILABLE');
    expect(b.adjustments).toEqual([]);
  });

  it('driver availability changes the price through zone demand', () => {
    const cfg = DEFAULT_PRICING_CONFIG.demand;
    const zoneId = zoneIdFor(RUSTENBURG.latitude, RUSTENBURG.longitude, cfg.zoneCellDegrees);
    const plenty = evaluateZoneDemand({ zoneId, openRequests: 3, recentRequests: 3, availableDrivers: 10 }, null, cfg);
    const scarce = evaluateZoneDemand({ zoneId, openRequests: 3, recentRequests: 3, availableDrivers: 2 }, null, cfg);
    const a = fare({ zoneDemand: plenty });
    const b = fare({ zoneDemand: scarce });
    expect(a.totalCents).toBe(16_100);
    expect(a.commissionRateType).toBe('STANDARD');
    expect(b.demandLevel).toBe('HIGH');
    expect(b.commissionRateType).toBe('HIGH_DEMAND');
    expect(b.passengerReasons).toContain('Limited nearby drivers');
    expect(b.totalCents).toBeGreaterThan(a.totalCents);
  });

  it('vehicle categories price differently for the same journey', () => {
    const totals = (['standard', 'comfort', 'xl'] as RideCategoryId[]).map(
      (categoryId) => fare({}, DEFAULT_PRICING_CONFIG, { ...journey, categoryId }).totalCents
    );
    expect(new Set(totals).size).toBe(3);
  });
});

describe('M21 fairness protections', () => {
  it('adjustments are summed once and capped at the maximum dynamic factor', () => {
    const cfg = DEFAULT_PRICING_CONFIG.demand;
    const surge = evaluateZoneDemand({ zoneId: 'z', openRequests: 20, recentRequests: 20, availableDrivers: 1 }, null, cfg);
    const b = fare({
      pickupAtMs: sast('2026-12-16T07:30:00'),
      trafficRatio: 2.5,
      zoneDemand: surge,
      severeWeather: true,
      verifiedEvent: { id: 'e1', name: 'Royal Bafokeng Stadium match' },
    });
    expect(b.adjustments.length).toBeGreaterThanOrEqual(5);
    expect(b.dynamicFactorBp).toBe(DEFAULT_PRICING_CONFIG.maxDynamicFactorBp);
    expect(b.dynamicFactorCapped).toBe(true);
    expect(b.totalCents).toBe(Math.round((b.baseFareCents * 1.5) / 100) * 100);
  });

  it('emergency switch removes dynamic adjustments and keeps ordinary fares', () => {
    const off = { ...DEFAULT_PRICING_CONFIG, dynamicPricingEnabled: false };
    const b = fare({ pickupAtMs: TUE_RUSH, trafficRatio: 2.5, severeWeather: true }, off);
    expect(b.adjustments).toEqual([]);
    expect(b.totalCents).toBe(16_100);
    expect(b.commissionRateType).toBe('STANDARD');
  });

  it('too few requests never trigger demand pricing', () => {
    const cfg = DEFAULT_PRICING_CONFIG.demand;
    const thin = evaluateZoneDemand({ zoneId: 'z', openRequests: 2, recentRequests: 1, availableDrivers: 0 }, null, cfg);
    expect(thin.sampleSufficient).toBe(false);
    expect(thin.level).toBe('NORMAL');
    expect(fare({ zoneDemand: thin }).totalCents).toBe(16_100);
  });

  it('smoothing damps a sudden spike', () => {
    const cfg = DEFAULT_PRICING_CONFIG.demand;
    const spike = evaluateZoneDemand({ zoneId: 'z', openRequests: 5, recentRequests: 5, availableDrivers: 2 }, 1.0, cfg);
    expect(spike.rawRatio).toBe(5);
    expect(spike.smoothedRatio).toBeCloseTo(2.6, 5);
  });

  it('zones are independent', () => {
    const d = DEFAULT_PRICING_CONFIG.demand.zoneCellDegrees;
    expect(zoneIdFor(-25.6544, 27.2559, d)).not.toBe(zoneIdFor(-26.1076, 28.0567, d));
  });

  it('scheduled rides ignore live zone demand', () => {
    const cfg = DEFAULT_PRICING_CONFIG.demand;
    const surge = evaluateZoneDemand({ zoneId: 'z', openRequests: 20, recentRequests: 20, availableDrivers: 1 }, null, cfg);
    const b = fare({ zoneDemand: surge, isScheduled: true });
    expect(b.adjustments.map((a) => a.code)).not.toContain('DEMAND');
    expect(b.commissionRateType).toBe('STANDARD');
  });
});

describe('M21 extras, discounts and rounding', () => {
  it('tolls and special pickup fees are pass-through and never multiplied', () => {
    const cfg: PricingConfig = {
      ...DEFAULT_PRICING_CONFIG,
      specialPickupZones: [{ code: 'TEST_AIRPORT', label: 'Airport', ...RUSTENBURG, radiusKm: 1, pickupFeeCents: 2_500 }],
    };
    const b = fare({ pickupAtMs: TUE_RUSH }, cfg, { ...journey, tollsCents: 4_350 });
    expect(b.roundedFareCents).toBe(17_700);
    expect(b.tollsCents).toBe(4_350);
    expect(b.specialPickupFeeCents).toBe(2_500);
    expect(b.totalCents).toBe(17_700 + 4_350 + 2_500);
    expect(b.passengerReasons).toEqual(expect.arrayContaining(['Airport pickup fee', 'Toll charges on your route']));
  });

  it('discounts reduce the total but never below zero', () => {
    expect(fare({}, DEFAULT_PRICING_CONFIG, { ...journey, discountCents: 6_000 }).totalCents).toBe(10_100);
    expect(fare({}, DEFAULT_PRICING_CONFIG, { ...journey, discountCents: 999_999 }).totalCents).toBe(0);
  });

  it('minimum fare applies to short trips', () => {
    const b = fare({}, DEFAULT_PRICING_CONFIG, { ...journey, distanceMeters: 500 });
    expect(b.minimumApplied).toBe(true);
    expect(b.totalCents).toBe(5_000);
  });

  it('fare is rounded half-up to whole rand, using integer cents only', () => {
    const b = fare({}, DEFAULT_PRICING_CONFIG, { ...journey, distanceMeters: 10_875 });
    expect(b.dynamicFareCents).toBe(16_050);
    expect(b.totalCents).toBe(16_100);
    expect(Number.isInteger(b.totalCents)).toBe(true);
  });

  it('every breakdown carries rule version, currency and approval status', () => {
    const b = fare({});
    expect(b.currency).toBe('ZAR');
    expect(b.ruleVersion).toBe(DEFAULT_PRICING_CONFIG.ruleVersion);
    expect(b.approvalStatus).toBe('PROPOSED');
  });
});

describe('South African public holidays', () => {
  it('Easter 2026 is 5 April and 2027 is 28 March', () => {
    expect(easterSunday(2026)).toEqual({ month: 4, day: 5 });
    expect(easterSunday(2027)).toEqual({ month: 3, day: 28 });
  });
  it('Good Friday and Family Day 2026', () => {
    expect(isSaPublicHoliday('2026-04-03')).toBe(true);
    expect(isSaPublicHoliday('2026-04-06')).toBe(true);
  });
  it('Sunday holidays are observed on Monday', () => {
    expect(isSaPublicHoliday('2026-08-10')).toBe(true);
    expect(isSaPublicHoliday('2027-03-22')).toBe(true);
  });
  it('ordinary days and configured once-off holidays', () => {
    expect(isSaPublicHoliday('2026-12-08')).toBe(false);
    expect(isSaPublicHoliday('2026-12-08', ['2026-12-08'])).toBe(true);
  });
});
