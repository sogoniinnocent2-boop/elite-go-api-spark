/**
 * Elite Go — M21 pricing configuration (pure data).
 *
 * Category tariffs mirror the live `CATEGORY_TARIFF` exactly, so with dynamic pricing switched off
 * the engine reproduces today's fares. Dynamic adjustments below are PROPOSED values that need
 * business-owner approval before production use; new fees (stops, approach, airport, long distance)
 * default to zero until approved values are configured.
 *
 * Money is integer cents. Adjustments are basis points (100 bp = 1%).
 */

import { CATEGORY_TARIFF, type RideCategoryId } from './categoryTariffs';

export type PricingApprovalStatus = 'PROPOSED' | 'APPROVED';

export interface CategoryPricing {
  bookingFeeCents: number;
  perKmCents: number;
  perMinuteCents: number;
  minimumFareCents: number;
  maximumFareCents: number;
}

export interface TimeWindowRule {
  code: string;
  /** 0 = Sunday … 6 = Saturday, in Africa/Johannesburg local time. */
  days: number[];
  startMinute: number;
  endMinute: number;
  adjustmentBp: number;
}

export interface ThresholdRule {
  atLeast: number;
  adjustmentBp: number;
}

export interface SpecialPickupZone {
  code: string;
  label: string;
  latitude: number;
  longitude: number;
  radiusKm: number;
  pickupFeeCents: number;
}

export interface PricingConfig {
  ruleVersion: string;
  approvalStatus: PricingApprovalStatus;
  /** Global emergency switch: false removes every dynamic adjustment but keeps ordinary fares. */
  dynamicPricingEnabled: boolean;
  utcOffsetMinutes: number;
  categories: Record<RideCategoryId, CategoryPricing>;
  /** Total dynamic factor is clamped to [min, max]; adjustments are added, never multiplied together. */
  minDynamicFactorBp: number;
  maxDynamicFactorBp: number;
  timeWindows: TimeWindowRule[];
  publicHolidayAdjustmentBp: number;
  additionalHolidays: string[];
  /** Traffic ratio = live duration / typical duration for the route. */
  traffic: ThresholdRule[];
  demand: {
    /** Grid cell size for pickup zones (degrees; 0.05 ≈ 5.5 km). */
    zoneCellDegrees: number;
    minRequestSample: number;
    smoothingAlpha: number;
    /** Ratio = (open + recent requests) / available drivers, after smoothing. */
    levels: ThresholdRule[];
    highDemandRatio: number;
    limitedSupplyDrivers: number;
  };
  severeWeatherAdjustmentBp: number;
  verifiedEventAdjustmentBp: number;
  scheduledAdjustmentBp: number;
  longDistance: { thresholdKm: number; adjustmentBp: number };
  approach: { freeKm: number; perKmCents: number };
  perStopCents: number;
  specialPickupZones: SpecialPickupZone[];
  /** Fare (before pass-through tolls/fees and discounts) is rounded half-up to this unit. */
  roundingUnitCents: number;
  /** Share a Ride: each booking pays this share of the private fare for its route (7000 = 70%). */
  shareFareBp: number;
}

function categoryPricingFromTariff(): Record<RideCategoryId, CategoryPricing> {
  const out = {} as Record<RideCategoryId, CategoryPricing>;
  for (const id of Object.keys(CATEGORY_TARIFF) as RideCategoryId[]) {
    const t = CATEGORY_TARIFF[id];
    out[id] = {
      bookingFeeCents: Math.round(t.baseZar * 100),
      perKmCents: Math.round(t.perKmZar * 100),
      perMinuteCents: 0,
      minimumFareCents: Math.round(t.minZar * 100),
      maximumFareCents: 500_000,
    };
  }
  return out;
}

const WEEKDAYS = [1, 2, 3, 4, 5];

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  ruleVersion: 'm21-proposed-2026-12-07',
  approvalStatus: 'PROPOSED',
  dynamicPricingEnabled: true,
  utcOffsetMinutes: 120,
  categories: categoryPricingFromTariff(),
  minDynamicFactorBp: 10_000,
  maxDynamicFactorBp: 15_000,
  timeWindows: [
    { code: 'MORNING_RUSH', days: WEEKDAYS, startMinute: 6 * 60 + 30, endMinute: 9 * 60, adjustmentBp: 1_000 },
    { code: 'AFTERNOON_RUSH', days: WEEKDAYS, startMinute: 16 * 60, endMinute: 18 * 60 + 30, adjustmentBp: 1_000 },
    { code: 'WEEKEND_NIGHT', days: [5, 6], startMinute: 20 * 60, endMinute: 24 * 60, adjustmentBp: 500 },
    { code: 'WEEKEND_NIGHT', days: [6, 0], startMinute: 0, endMinute: 2 * 60, adjustmentBp: 500 },
  ],
  publicHolidayAdjustmentBp: 500,
  additionalHolidays: [],
  traffic: [
    { atLeast: 1.25, adjustmentBp: 500 },
    { atLeast: 1.5, adjustmentBp: 1_000 },
    { atLeast: 2.0, adjustmentBp: 1_500 },
  ],
  demand: {
    zoneCellDegrees: 0.05,
    minRequestSample: 4,
    smoothingAlpha: 0.4,
    levels: [
      { atLeast: 1.5, adjustmentBp: 1_000 },
      { atLeast: 2.5, adjustmentBp: 2_000 },
    ],
    highDemandRatio: 1.5,
    limitedSupplyDrivers: 2,
  },
  severeWeatherAdjustmentBp: 1_000,
  verifiedEventAdjustmentBp: 1_000,
  scheduledAdjustmentBp: 0,
  longDistance: { thresholdKm: 60, adjustmentBp: 0 },
  approach: { freeKm: 5, perKmCents: 0 },
  perStopCents: 0,
  specialPickupZones: [],
  roundingUnitCents: 100,
  shareFareBp: 7_000,
};
