/**
 * Elite Go — promo code eligibility and discount (pure, integer cents).
 * Definitions live in `passengerPromotions`; redemption state lives in promoCodeService.
 */

import { divHalfUp } from './tripFinancials';

export interface PromoGeoRestriction {
  latitude: number;
  longitude: number;
  radiusKm: number;
  label?: string;
}

export interface PromoCodeDefinition {
  id: string;
  code: string;
  name?: string | null;
  description?: string | null;
  active: boolean;
  /** Whole or fractional percent (e.g. 15 or 12.5). */
  percentOff?: number | null;
  amountOffCents?: number | null;
  minFareCents?: number | null;
  maxDiscountCents?: number | null;
  startsAt?: number | null;
  expiresAt?: number | null;
  /** Total redemptions allowed across all passengers (consumed + currently held). */
  usageLimit?: number | null;
  /** Redemptions allowed per passenger. Defaults to 1. */
  perAccountLimit?: number | null;
  firstRideOnly?: boolean | null;
  categories?: string[] | null;
  rideProducts?: string[] | null;
  geo?: PromoGeoRestriction | null;
  /** ELITE_GO (default) or SPONSOR. */
  fundingSource?: string | null;
  sponsorId?: string | null;
  sponsorName?: string | null;
  redeemedCount?: number | null;
  reservedCount?: number | null;
}

export interface PromoCodeContext {
  fareCents: number;
  nowMs: number;
  categoryId?: string | null;
  rideProduct?: string | null;
  pickup?: { latitude: number; longitude: number } | null;
  passengerCompletedTrips: number;
  /** This passenger's consumed + held redemptions of this code. */
  passengerUses: number;
}

export type PromoIneligibleCode =
  | 'NOT_FOUND'
  | 'INACTIVE'
  | 'NOT_STARTED'
  | 'EXPIRED'
  | 'MIN_FARE'
  | 'USAGE_LIMIT_REACHED'
  | 'ACCOUNT_LIMIT_REACHED'
  | 'FIRST_RIDE_ONLY'
  | 'CATEGORY_NOT_ELIGIBLE'
  | 'PRODUCT_NOT_ELIGIBLE'
  | 'OUTSIDE_AREA'
  | 'NO_DISCOUNT';

export interface PromoCodeEvaluation {
  eligible: boolean;
  code: string;
  promotionId: string;
  promoName: string;
  reasonCode: PromoIneligibleCode | null;
  reason: string;
  originalFareCents: number;
  discountCents: number;
  payableCents: number;
  fundingSource: 'ELITE_GO' | 'SPONSOR';
  sponsorId: string | null;
  sponsorName: string | null;
}

function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

const posInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;

/** Discount before eligibility checks: percent (if set) else fixed, capped by the maximum and by the fare. */
export function promoDiscountCents(def: PromoCodeDefinition, fareCents: number): number {
  const fare = Math.max(0, Math.floor(fareCents));
  const percentBp = typeof def.percentOff === 'number' && def.percentOff > 0 ? Math.round(Math.min(100, def.percentOff) * 100) : 0;
  let discount = percentBp > 0 ? divHalfUp(fare * percentBp, 10_000) : posInt(def.amountOffCents) ?? 0;
  const max = posInt(def.maxDiscountCents);
  if (max != null) discount = Math.min(discount, max);
  return Math.min(discount, fare);
}

export function evaluatePromoCode(def: PromoCodeDefinition, ctx: PromoCodeContext): PromoCodeEvaluation {
  const fare = Math.max(0, Math.floor(ctx.fareCents));
  const fundingSource: 'ELITE_GO' | 'SPONSOR' =
    String(def.fundingSource || '').toUpperCase() === 'SPONSOR' || def.sponsorId ? 'SPONSOR' : 'ELITE_GO';
  const base: PromoCodeEvaluation = {
    eligible: false,
    code: def.code,
    promotionId: def.id,
    promoName: (def.name || def.description || def.code || 'Promotion').slice(0, 120),
    reasonCode: null,
    reason: '',
    originalFareCents: fare,
    discountCents: 0,
    payableCents: fare,
    fundingSource,
    sponsorId: fundingSource === 'SPONSOR' ? def.sponsorId ?? null : null,
    sponsorName: fundingSource === 'SPONSOR' ? def.sponsorName ?? null : null,
  };
  const reject = (reasonCode: PromoIneligibleCode, reason: string): PromoCodeEvaluation => ({ ...base, reasonCode, reason });

  if (!def.active) return reject('INACTIVE', 'This promo code is not active.');
  if (typeof def.startsAt === 'number' && ctx.nowMs < def.startsAt) return reject('NOT_STARTED', 'This promo code is not valid yet.');
  if (typeof def.expiresAt === 'number' && ctx.nowMs > def.expiresAt) return reject('EXPIRED', 'This promo code has expired.');
  const minFare = posInt(def.minFareCents);
  if (minFare != null && fare < minFare) {
    return reject('MIN_FARE', `This promo code needs a fare of at least R${(minFare / 100).toFixed(2)}.`);
  }
  const usageLimit = posInt(def.usageLimit);
  const used = Math.max(0, Math.floor(Number(def.redeemedCount || 0))) + Math.max(0, Math.floor(Number(def.reservedCount || 0)));
  if (usageLimit != null && used >= usageLimit) return reject('USAGE_LIMIT_REACHED', 'This promo code has been fully redeemed.');
  const perAccount = posInt(def.perAccountLimit) ?? 1;
  if (ctx.passengerUses >= perAccount) return reject('ACCOUNT_LIMIT_REACHED', 'You have already used this promo code.');
  if (def.firstRideOnly && ctx.passengerCompletedTrips > 0) return reject('FIRST_RIDE_ONLY', 'This promo code is for your first ride only.');
  if (Array.isArray(def.categories) && def.categories.length > 0) {
    if (!ctx.categoryId || !def.categories.map((c) => String(c).toLowerCase()).includes(String(ctx.categoryId).toLowerCase())) {
      return reject('CATEGORY_NOT_ELIGIBLE', 'This promo code is not valid for the selected ride type.');
    }
  }
  if (Array.isArray(def.rideProducts) && def.rideProducts.length > 0) {
    const product = String(ctx.rideProduct || 'STANDARD').toUpperCase();
    if (!def.rideProducts.map((p) => String(p).toUpperCase()).includes(product)) {
      return reject('PRODUCT_NOT_ELIGIBLE', 'This promo code is not valid for this booking type.');
    }
  }
  if (def.geo && Number.isFinite(def.geo.latitude) && Number.isFinite(def.geo.longitude) && def.geo.radiusKm > 0) {
    if (!ctx.pickup || haversineKm(ctx.pickup, def.geo) > def.geo.radiusKm) {
      return reject('OUTSIDE_AREA', `This promo code is only valid for pickups in ${def.geo.label || 'the promotion area'}.`);
    }
  }
  const discountCents = promoDiscountCents(def, fare);
  if (discountCents <= 0) return reject('NO_DISCOUNT', 'This promo code gives no discount on this fare.');
  return {
    ...base,
    eligible: true,
    reason: `${base.promoName}: R${(discountCents / 100).toFixed(2)} off`,
    discountCents,
    payableCents: fare - discountCents,
  };
}
