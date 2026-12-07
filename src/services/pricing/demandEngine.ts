/**
 * Elite Go — zone supply/demand (pure). Each zone is evaluated only from its own counts,
 * so demand in one zone never moves prices in another.
 */

import type { PricingConfig } from './pricingConfig';

export type DemandLevel = 'NORMAL' | 'HIGH';

export interface ZoneCounts {
  zoneId: string;
  openRequests: number;
  recentRequests: number;
  availableDrivers: number;
  driversOnTrip?: number;
  recentCompleted?: number;
  recentCancelled?: number;
  avgPickupWaitSeconds?: number | null;
}

export interface ZoneDemand {
  zoneId: string;
  sampleSufficient: boolean;
  rawRatio: number | null;
  smoothedRatio: number | null;
  level: DemandLevel;
  adjustmentBp: number;
  limitedSupply: boolean;
}

export function zoneIdFor(latitude: number, longitude: number, cellDegrees: number): string {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !(cellDegrees > 0)) {
    throw new Error('INVALID_ARGUMENT: zone coordinates and cell size must be finite.');
  }
  return `z_${Math.floor(latitude / cellDegrees)}_${Math.floor(longitude / cellDegrees)}`;
}

function nonNegative(n: number | undefined): number {
  return Number.isFinite(n) && (n as number) > 0 ? Math.floor(n as number) : 0;
}

export function evaluateZoneDemand(
  counts: ZoneCounts,
  previousSmoothedRatio: number | null,
  config: PricingConfig['demand']
): ZoneDemand {
  const open = nonNegative(counts.openRequests);
  const recent = nonNegative(counts.recentRequests);
  const drivers = nonNegative(counts.availableDrivers);
  const sample = open + recent;
  const limitedSupply = drivers <= config.limitedSupplyDrivers;

  if (sample < config.minRequestSample) {
    return {
      zoneId: counts.zoneId,
      sampleSufficient: false,
      rawRatio: null,
      smoothedRatio: previousSmoothedRatio,
      level: 'NORMAL',
      adjustmentBp: 0,
      limitedSupply,
    };
  }

  const rawRatio = sample / Math.max(1, drivers);
  const alpha = Math.min(1, Math.max(0, config.smoothingAlpha));
  const smoothedRatio =
    previousSmoothedRatio == null ? rawRatio : alpha * rawRatio + (1 - alpha) * previousSmoothedRatio;

  let adjustmentBp = 0;
  for (const rule of config.levels) {
    if (smoothedRatio >= rule.atLeast) adjustmentBp = Math.max(adjustmentBp, rule.adjustmentBp);
  }
  return {
    zoneId: counts.zoneId,
    sampleSufficient: true,
    rawRatio,
    smoothedRatio,
    level: smoothedRatio >= config.highDemandRatio ? 'HIGH' : 'NORMAL',
    adjustmentBp,
    limitedSupply,
  };
}
