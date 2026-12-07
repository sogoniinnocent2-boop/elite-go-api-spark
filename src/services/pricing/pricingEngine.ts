/**
 * Elite Go — M21 central fare calculation (pure, deterministic, integer cents).
 *
 *   base fare    = booking fee + distance + time + approach + stops
 *   dynamic fare = base fare × dynamic factor   (adjustments are summed once, then clamped)
 *   final fare   = round(clamp(dynamic fare, min, max)) + pass-through extras − discounts
 *
 * An adjustment applies only when its signal is supplied; a missing provider (traffic, weather,
 * events, demand) means "no adjustment", never an assumed value. Commission and token fees are
 * not part of the passenger fare.
 */

import type { RideCategoryId } from './categoryTariffs';
import type { PricingConfig, SpecialPickupZone } from './pricingConfig';
import type { DemandLevel, ZoneDemand } from './demandEngine';
import { isSaPublicHoliday } from './saPublicHolidays';

export type AdjustmentCode =
  | 'MORNING_RUSH'
  | 'AFTERNOON_RUSH'
  | 'WEEKEND_NIGHT'
  | 'PUBLIC_HOLIDAY'
  | 'TRAFFIC'
  | 'DEMAND'
  | 'SEVERE_WEATHER'
  | 'VERIFIED_EVENT'
  | 'SCHEDULED'
  | 'LONG_DISTANCE'
  | string;

export type SignalStatus = 'AVAILABLE' | 'UNAVAILABLE';

export interface FareInput {
  categoryId: RideCategoryId;
  distanceMeters: number;
  durationSeconds: number;
  pickup: { latitude: number; longitude: number };
  approachMeters?: number | null;
  stopCount?: number;
  tollsCents?: number;
  discountCents?: number;
  /** Re-pricing a confirmed booking (trip edits): reuse the factor locked at confirmation. */
  lockedDynamicFactorBp?: number | null;
}

export interface PricingSignals {
  /** Requested pickup time (now for Ride Now, the slot for scheduled rides). */
  pickupAtMs: number;
  isScheduled?: boolean;
  /** Live / typical route duration. null or undefined = traffic provider unavailable. */
  trafficRatio?: number | null;
  zoneDemand?: ZoneDemand | null;
  severeWeather?: boolean | null;
  verifiedEvent?: { id: string; name: string } | null;
}

export interface FareAdjustment {
  code: AdjustmentCode;
  adjustmentBp: number;
  reason: string;
}

export interface FareBreakdown {
  currency: 'ZAR';
  ruleVersion: string;
  approvalStatus: PricingConfig['approvalStatus'];
  categoryId: RideCategoryId;
  distanceMeters: number;
  durationSeconds: number;
  bookingFeeCents: number;
  distanceCents: number;
  timeCents: number;
  approachCents: number;
  stopsCents: number;
  baseFareCents: number;
  dynamicPricingEnabled: boolean;
  adjustments: FareAdjustment[];
  dynamicFactorBp: number;
  dynamicFactorCapped: boolean;
  dynamicFareCents: number;
  minimumApplied: boolean;
  maximumApplied: boolean;
  roundedFareCents: number;
  tollsCents: number;
  specialPickupFeeCents: number;
  specialPickupZone: string | null;
  discountCents: number;
  totalCents: number;
  demandLevel: DemandLevel;
  commissionRateType: 'STANDARD' | 'HIGH_DEMAND';
  signals: { traffic: SignalStatus; demand: SignalStatus; weather: SignalStatus; events: SignalStatus };
  passengerReasons: string[];
}

const REASON: Record<string, string> = {
  MORNING_RUSH: 'Busy morning commute',
  AFTERNOON_RUSH: 'Busy afternoon commute',
  WEEKEND_NIGHT: 'Weekend evening demand',
  PUBLIC_HOLIDAY: 'Public holiday',
  TRAFFIC: 'Higher traffic on your route',
  DEMAND: 'Increased local demand',
  SEVERE_WEATHER: 'Severe weather',
  VERIFIED_EVENT: 'Large event nearby',
  SCHEDULED: 'Scheduled booking',
  LONG_DISTANCE: 'Long-distance trip',
};

function nonNegInt(n: number | null | undefined): number {
  return Number.isFinite(n) && (n as number) > 0 ? Math.round(n as number) : 0;
}

function roundHalfUp(value: number, unit: number): number {
  if (unit <= 1) return Math.round(value);
  return Math.floor((value + unit / 2) / unit) * unit;
}

export function localClock(atMs: number, utcOffsetMinutes: number): { day: number; minute: number; isoDate: string } {
  const d = new Date(atMs + utcOffsetMinutes * 60_000);
  const isoDate = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { day: d.getUTCDay(), minute: d.getUTCHours() * 60 + d.getUTCMinutes(), isoDate };
}

function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function specialPickupZoneFor(
  pickup: { latitude: number; longitude: number },
  zones: SpecialPickupZone[]
): SpecialPickupZone | null {
  return zones.find((z) => haversineKm(pickup, z) <= z.radiusKm) ?? null;
}

export function collectAdjustments(input: FareInput, signals: PricingSignals, config: PricingConfig): FareAdjustment[] {
  const out: FareAdjustment[] = [];
  const add = (code: AdjustmentCode, bp: number, reason = REASON[code] ?? code) => {
    if (bp > 0) out.push({ code, adjustmentBp: bp, reason });
  };

  const clock = localClock(signals.pickupAtMs, config.utcOffsetMinutes);
  const seen = new Set<string>();
  for (const w of config.timeWindows) {
    if (seen.has(w.code)) continue;
    if (w.days.includes(clock.day) && clock.minute >= w.startMinute && clock.minute < w.endMinute) {
      seen.add(w.code);
      add(w.code, w.adjustmentBp);
    }
  }
  if (isSaPublicHoliday(clock.isoDate, config.additionalHolidays)) add('PUBLIC_HOLIDAY', config.publicHolidayAdjustmentBp);

  if (typeof signals.trafficRatio === 'number' && Number.isFinite(signals.trafficRatio)) {
    let bp = 0;
    for (const rule of config.traffic) if (signals.trafficRatio >= rule.atLeast) bp = Math.max(bp, rule.adjustmentBp);
    add('TRAFFIC', bp);
  }

  const demand = signals.zoneDemand;
  if (demand && demand.sampleSufficient && !signals.isScheduled) {
    add('DEMAND', demand.adjustmentBp, demand.limitedSupply ? 'Limited nearby drivers' : REASON.DEMAND);
  }

  if (signals.severeWeather === true) add('SEVERE_WEATHER', config.severeWeatherAdjustmentBp);
  if (signals.verifiedEvent) add('VERIFIED_EVENT', config.verifiedEventAdjustmentBp, `Large event nearby: ${signals.verifiedEvent.name}`);
  if (signals.isScheduled) add('SCHEDULED', config.scheduledAdjustmentBp);
  if (input.distanceMeters / 1000 >= config.longDistance.thresholdKm) add('LONG_DISTANCE', config.longDistance.adjustmentBp);
  return out;
}

export function computeFare(input: FareInput, signals: PricingSignals, config: PricingConfig): FareBreakdown {
  const cat = config.categories[input.categoryId];
  if (!cat) throw new Error(`INVALID_ARGUMENT: No pricing configured for category ${input.categoryId}.`);

  const distanceMeters = nonNegInt(input.distanceMeters);
  const durationSeconds = nonNegInt(input.durationSeconds);
  const approachMeters = nonNegInt(input.approachMeters);
  const stopCount = Math.min(5, nonNegInt(input.stopCount));

  const bookingFeeCents = cat.bookingFeeCents;
  const distanceCents = Math.round((distanceMeters * cat.perKmCents) / 1000);
  const timeCents = Math.round((durationSeconds * cat.perMinuteCents) / 60);
  const billableApproachMeters = Math.max(0, approachMeters - config.approach.freeKm * 1000);
  const approachCents = Math.round((billableApproachMeters * config.approach.perKmCents) / 1000);
  const stopsCents = stopCount * config.perStopCents;
  const baseFareCents = bookingFeeCents + distanceCents + timeCents + approachCents + stopsCents;

  const locked =
    typeof input.lockedDynamicFactorBp === 'number' && Number.isInteger(input.lockedDynamicFactorBp)
      ? input.lockedDynamicFactorBp
      : null;
  const adjustments: FareAdjustment[] =
    locked != null
      ? locked > 10_000
        ? [{ code: 'CONFIRMED_BOOKING_FACTOR', adjustmentBp: locked - 10_000, reason: 'Same pricing factors as your confirmed booking' }]
        : []
      : config.dynamicPricingEnabled
        ? collectAdjustments(input, signals, config)
        : [];
  const summedBp = 10_000 + adjustments.reduce((acc, a) => acc + a.adjustmentBp, 0);
  const dynamicFactorBp = Math.min(config.maxDynamicFactorBp, Math.max(config.minDynamicFactorBp, summedBp));
  const dynamicFactorCapped = dynamicFactorBp !== summedBp;
  const dynamicFareCents = Math.round((baseFareCents * dynamicFactorBp) / 10_000);

  const minimumApplied = dynamicFareCents < cat.minimumFareCents;
  const maximumApplied = dynamicFareCents > cat.maximumFareCents;
  const clamped = Math.min(cat.maximumFareCents, Math.max(cat.minimumFareCents, dynamicFareCents));
  const roundedFareCents = roundHalfUp(clamped, config.roundingUnitCents);

  const zone = specialPickupZoneFor(input.pickup, config.specialPickupZones);
  const specialPickupFeeCents = zone ? zone.pickupFeeCents : 0;
  const tollsCents = nonNegInt(input.tollsCents);
  const grossCents = roundedFareCents + tollsCents + specialPickupFeeCents;
  const discountCents = Math.min(nonNegInt(input.discountCents), grossCents);
  const totalCents = grossCents - discountCents;

  const demandLevel: DemandLevel =
    config.dynamicPricingEnabled && !signals.isScheduled && signals.zoneDemand?.sampleSufficient
      ? signals.zoneDemand.level
      : 'NORMAL';

  const passengerReasons = adjustments.map((a) => a.reason);
  if (zone && specialPickupFeeCents > 0) passengerReasons.push(`${zone.label} pickup fee`);
  if (tollsCents > 0) passengerReasons.push('Toll charges on your route');
  if (discountCents > 0) passengerReasons.push('Discount applied');

  return {
    currency: 'ZAR',
    ruleVersion: config.ruleVersion,
    approvalStatus: config.approvalStatus,
    categoryId: input.categoryId,
    distanceMeters,
    durationSeconds,
    bookingFeeCents,
    distanceCents,
    timeCents,
    approachCents,
    stopsCents,
    baseFareCents,
    dynamicPricingEnabled: config.dynamicPricingEnabled,
    adjustments,
    dynamicFactorBp,
    dynamicFactorCapped,
    dynamicFareCents,
    minimumApplied,
    maximumApplied,
    roundedFareCents,
    tollsCents,
    specialPickupFeeCents,
    specialPickupZone: zone?.code ?? null,
    discountCents,
    totalCents,
    demandLevel,
    commissionRateType: demandLevel === 'HIGH' ? 'HIGH_DEMAND' : 'STANDARD',
    signals: {
      traffic: typeof signals.trafficRatio === 'number' ? 'AVAILABLE' : 'UNAVAILABLE',
      demand: signals.zoneDemand?.sampleSufficient ? 'AVAILABLE' : 'UNAVAILABLE',
      weather: typeof signals.severeWeather === 'boolean' ? 'AVAILABLE' : 'UNAVAILABLE',
      events: signals.verifiedEvent !== undefined ? 'AVAILABLE' : 'UNAVAILABLE',
    },
    passengerReasons,
  };
}
