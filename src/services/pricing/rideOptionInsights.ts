/**
 * Pure helpers for Ride Now category rows: pickup ETA, discount %, and optional labels.
 * Labels are assigned once across the set and never on unavailable options.
 */

export type RideOptionLabel = 'RECOMMENDED' | 'FASTEST_PICKUP' | 'BEST_VALUE';

export interface RideOptionInsightInput {
  id: string;
  available: boolean;
  fareCents: number;
  discountCents: number;
  etaMinutes: number | null;
  /** Exclude specialty options from Recommended unless they are the only available choice. */
  specialty?: boolean;
}

export interface RideOptionInsight {
  id: string;
  etaMinutes: number | null;
  percentOff: number;
  labels: RideOptionLabel[];
}

/** Road-factor ETA from straight-line km. ~28 km/h + buffer; never understates wait. */
export function estimatePickupMinutes(nearestKm: number | null | undefined): number | null {
  if (nearestKm == null || !Number.isFinite(nearestKm) || nearestKm < 0) return null;
  const roadKm = nearestKm * 1.35;
  const minutes = Math.ceil((roadKm / 28) * 60 + 2);
  return Math.max(2, Math.min(90, minutes));
}

/** Floor so the badge never overstates the saving. 0 when there is no discount. */
export function discountPercentDisplay(discountCents: number, originalFareCents: number): number {
  const fare = Math.max(0, Math.floor(originalFareCents));
  const discount = Math.max(0, Math.floor(discountCents));
  if (fare <= 0 || discount <= 0) return 0;
  return Math.min(100, Math.floor((discount * 100) / fare));
}

/**
 * Assigns at most one of each label. Unavailable rows get none.
 * RECOMMENDED: cheapest available within 3 minutes of the fastest pickup (non-specialty preferred).
 * FASTEST_PICKUP: needs a clear lead of at least 2 minutes.
 * BEST_VALUE: highest saving % with at least 10% off.
 */
export function rideOptionLabels(options: RideOptionInsightInput[]): Map<string, RideOptionLabel[]> {
  const byId = new Map<string, RideOptionLabel[]>();
  for (const o of options) byId.set(o.id, []);

  const available = options.filter((o) => o.available);
  if (!available.length) return byId;

  const withEta = available.filter((o) => o.etaMinutes != null) as Array<
    RideOptionInsightInput & { etaMinutes: number }
  >;
  if (withEta.length) {
    const fastest = Math.min(...withEta.map((o) => o.etaMinutes));
    const fastestOpts = withEta.filter((o) => o.etaMinutes === fastest);
    const secondBest =
      withEta.length > 1 ? Math.min(...withEta.filter((o) => o.etaMinutes > fastest).map((o) => o.etaMinutes)) : null;
    if (secondBest == null || secondBest - fastest >= 2) {
      byId.get(fastestOpts[0].id)!.push('FASTEST_PICKUP');
    }

    const pool = available.filter(
      (o) => o.etaMinutes == null || o.etaMinutes <= fastest + 3
    );
    const preferred = pool.filter((o) => !o.specialty);
    const cand = (preferred.length ? preferred : pool).slice().sort((a, b) => {
      const payableA = a.fareCents - a.discountCents;
      const payableB = b.fareCents - b.discountCents;
      if (payableA !== payableB) return payableA - payableB;
      return (a.etaMinutes ?? 999) - (b.etaMinutes ?? 999);
    });
    if (cand[0]) {
      const labels = byId.get(cand[0].id)!;
      if (!labels.includes('RECOMMENDED')) labels.push('RECOMMENDED');
    }
  } else {
    const preferred = available.filter((o) => !o.specialty);
    const cand = (preferred.length ? preferred : available)
      .slice()
      .sort((a, b) => a.fareCents - a.discountCents - (b.fareCents - b.discountCents));
    if (cand[0]) byId.get(cand[0].id)!.push('RECOMMENDED');
  }

  let bestValue: RideOptionInsightInput | null = null;
  let bestPct = 0;
  for (const o of available) {
    const pct = discountPercentDisplay(o.discountCents, o.fareCents);
    if (pct < 10) continue;
    if (
      !bestValue ||
      pct > bestPct ||
      (pct === bestPct && o.discountCents > bestValue.discountCents)
    ) {
      bestValue = o;
      bestPct = pct;
    }
  }
  if (bestValue) {
    const labels = byId.get(bestValue.id)!;
    if (!labels.includes('BEST_VALUE')) labels.push('BEST_VALUE');
  }

  // Each label type appears on at most one option (an option may still carry more than one type).
  const claimed = new Set<RideOptionLabel>();
  for (const o of options) {
    const kept: RideOptionLabel[] = [];
    for (const label of byId.get(o.id) || []) {
      if (claimed.has(label)) continue;
      claimed.add(label);
      kept.push(label);
    }
    byId.set(o.id, kept);
  }

  return byId;
}

export function buildRideOptionInsights(options: RideOptionInsightInput[]): RideOptionInsight[] {
  const labels = rideOptionLabels(options);
  return options.map((o) => ({
    id: o.id,
    etaMinutes: o.etaMinutes,
    percentOff: discountPercentDisplay(o.discountCents, o.fareCents),
    labels: labels.get(o.id) || [],
  }));
}
