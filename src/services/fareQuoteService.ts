import crypto from 'crypto';
import { db } from '../config/firebase';
import { fareToCents, calculateCommission, getActiveCommissionRate } from './commissionService';
import { evaluatePassengerPromoForQuote } from './growth/growthProgramService';
import { CATEGORY_TARIFF, type RideCategoryId } from './pricing/categoryTariffs';
import { computeFare, type PricingSignals } from './pricing/pricingEngine';
import { floorRouteFacts, loadPricingConfig, loadZoneDemand, resolveQuoteRoute } from './pricing/pricingRuntime';
import { DEFAULT_PRICING_CONFIG } from './pricing/pricingConfig';
import { shareFareCents } from './pricing/tripFinancials';
import { previewPromoCode } from './promoCodeService';
import type { CommissionRateType } from './commissionService';

export type { RideCategoryId } from './pricing/categoryTariffs';

/**
 * Ride Now sheet. Comfort uses its own tariff.
 * Priority, van and premium stay bookable for existing records but are not on this sheet.
 * Elite Send is a parcel lane, not a fare-quote category.
 */
export const MARKETPLACE_QUOTE_CATEGORY_IDS: RideCategoryId[] = [
  'standard',
  'comfort',
  'faster',
  'xl',
  'female_only',
];

export const CATEGORY_SEAT_CAPACITY: Record<RideCategoryId, number> = {
  standard: 4,
  faster: 4,
  priority: 4,
  female_only: 4,
  xl: 7,
  comfort: 4,
  van: 7,
  premium: 4
};

/** Quotes expire after 10 minutes — booking must reference a fresh quoteId. */
export const FARE_QUOTE_TTL_MS = 10 * 60 * 1000;

export function isRideCategoryId(value: unknown): value is RideCategoryId {
  return typeof value === 'string' && value in CATEGORY_TARIFF;
}

export function seatCapacityForCategory(categoryId: string | undefined | null): number {
  if (isRideCategoryId(categoryId)) return CATEGORY_SEAT_CAPACITY[categoryId];
  return 4;
}

/** Ordinary (non-dynamic) fare for the straight-line path — the lowest fare a legacy client may submit. */
export function legacyFareFloorCents(
  categoryId: RideCategoryId,
  points: Array<{ latitude: number; longitude: number }>
): number {
  const facts = floorRouteFacts(null, points);
  return computeFare(
    { categoryId, distanceMeters: facts.distanceMeters, durationSeconds: 0, pickup: points[0] },
    { pickupAtMs: Date.now() },
    { ...DEFAULT_PRICING_CONFIG, dynamicPricingEnabled: false }
  ).totalCents;
}

export function computeCategoryFareZar(categoryId: RideCategoryId, distanceKm: number): number {
  const t = CATEGORY_TARIFF[categoryId];
  const km = Number.isFinite(distanceKm) && distanceKm > 0 ? distanceKm : 0;
  return Math.max(t.minZar, t.baseZar + km * t.perKmZar);
}

export interface TripStopInput {
  address?: string;
  latitude: number;
  longitude: number;
}

export interface FareQuoteRequest {
  passengerUid: string;
  pickup: { latitude: number; longitude: number; address?: string };
  destination: { latitude: number; longitude: number; address?: string };
  /** Intermediate stops (max 5). Distance must already include the full route. */
  stops?: TripStopInput[];
  distanceKm: number;
  routeIsEstimated: boolean;
  selectedCategory?: RideCategoryId;
  passengerCount?: number;
  /** Requested pickup time for scheduled rides / future estimates (epoch ms). */
  scheduledAt?: number;
  /** STANDARD (default) or SHARE — Share previews use each category's share fare. */
  rideProduct?: 'STANDARD' | 'SHARE' | 'CITY_TO_CITY';
  /** Optional promo code to preview against the selected category (never reserved by a quote). */
  promoCode?: string;
  /** Optional payment context so automatic discounts match the selected rail. */
  paymentMethod?: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  paymentProvider?: 'CARD' | 'PAYSHAP' | null;
  paymentOption?: string | null;
}

/** Scheduled pickups more than this far ahead are priced as scheduled (no live demand). */
const SCHEDULED_THRESHOLD_MS = 30 * 60 * 1000;

export async function createFareQuote(input: FareQuoteRequest) {
  const now = Date.now();
  const expiresAt = now + FARE_QUOTE_TTL_MS;
  const pickupAtMs =
    typeof input.scheduledAt === 'number' && Number.isFinite(input.scheduledAt) && input.scheduledAt > now
      ? input.scheduledAt
      : now;
  const isScheduled = pickupAtMs - now > SCHEDULED_THRESHOLD_MS;
  const stops = Array.isArray(input.stops)
    ? input.stops
        .filter(
          (s) =>
            s &&
            Number.isFinite(s.latitude) &&
            Number.isFinite(s.longitude)
        )
        .slice(0, 5)
    : [];
  const passengerCount =
    typeof input.passengerCount === 'number' && Number.isFinite(input.passengerCount)
      ? Math.max(1, Math.min(7, Math.floor(input.passengerCount)))
      : 1;

  const config = await loadPricingConfig(now);
  const route = await resolveQuoteRoute({
    uid: input.passengerUid,
    pickup: input.pickup,
    destination: input.destination,
    stops,
    clientDistanceKm: input.distanceKm,
  });
  if (!route.verifiedRoadRoute || route.distanceMeters <= 0) {
    throw Object.assign(
      new Error('UNAVAILABLE: A verified road route is required before a fare can be quoted. Straight-line distance cannot set the fare.'),
      { status: 503, code: 'ROUTING_UNAVAILABLE' }
    );
  }
  const distanceKm = route.distanceMeters / 1000;
  const supply = isScheduled
    ? { demand: null, nearestDriverMeters: null }
    : await loadZoneDemand(input.pickup, config, now);
  const signals: PricingSignals = {
    pickupAtMs,
    isScheduled,
    trafficRatio: null,
    zoneDemand: supply.demand,
    severeWeather: null,
    verifiedEvent: undefined,
  };
  const priced = MARKETPLACE_QUOTE_CATEGORY_IDS.map((id) => ({
    id,
    pricing: computeFare(
      {
        categoryId: id,
        distanceMeters: route.distanceMeters,
        durationSeconds: route.durationSeconds,
        pickup: input.pickup,
        approachMeters: supply.nearestDriverMeters,
        stopCount: stops.length,
      },
      signals,
      config
    ),
  }));
  const commissionRateType: CommissionRateType = priced[0].pricing.commissionRateType;
  const { ratePercent, ruleId } = await getActiveCommissionRate(commissionRateType, now);

  const paymentMethod = resolveQuotePaymentMethod(input);
  const paymentProvider = input.paymentProvider ?? (paymentMethod === 'ELECTRONIC' ? 'CARD' : null);

  const supplyByCategory = isScheduled
    ? ({} as Record<string, { availableDrivers: number; nearestKm: number | null }>)
    : await import('./nearbyDriversService')
        .then((m) =>
          m.nearbySupplyByCategory({
            latitude: input.pickup.latitude,
            longitude: input.pickup.longitude,
            categoryIds: MARKETPLACE_QUOTE_CATEGORY_IDS,
            now,
          })
        )
        .catch(() => ({} as Record<string, { availableDrivers: number; nearestKm: number | null }>));

  const { estimatePickupMinutes, discountPercentDisplay, rideOptionLabels } = await import(
    './pricing/rideOptionInsights'
  );
  const { bestDiscountForCategory } = await import('./passengerPromotionsService');
  const isShare = input.rideProduct === 'SHARE';

  const categories = [];
  for (const { id, pricing } of priced) {
    const tariff = CATEGORY_TARIFF[id];
    const cents = pricing.totalCents;
    const fareZar = cents / 100;
    const commission = calculateCommission(cents, ratePercent, commissionRateType);
    const seats = CATEGORY_SEAT_CAPACITY[id];
    const availableForCount = passengerCount <= seats;
    const fareForDiscount = isShare ? shareFareCents(cents, config.shareFareBp) : cents;
    let discount: Record<string, unknown> | null = null;
    try {
      const best = await bestDiscountForCategory({
        passengerUid: input.passengerUid,
        fareCents: fareForDiscount,
        categoryId: id,
        rideProduct: input.rideProduct ?? 'STANDARD',
        pickup: input.pickup,
        paymentMethod,
        paymentProvider,
        nowMs: now,
      });
      if (best && best.discountCents > 0) {
        discount = {
          source: best.source,
          title: best.title,
          discountCents: best.discountCents,
          payableCents: best.payableCents,
          originalFareCents: best.originalFareCents,
          percentOff: best.percentOff,
          code: best.code,
          fundingSource: best.fundingSource,
          explanation: best.explanation,
          promoKind: best.promoKind ?? null,
        };
      }
    } catch {
      discount = null;
    }
    const catSupply = supplyByCategory[id] || { availableDrivers: 0, nearestKm: null };
    const etaMinutes = isScheduled ? null : estimatePickupMinutes(catSupply.nearestKm);
    categories.push({
      id,
      name: tariff.name,
      description: tariff.description,
      capacity: tariff.capacity,
      seatCapacity: seats,
      availableForPassengerCount: availableForCount,
      priorityMatching: tariff.priorityMatching === true,
      dispatchPriority: tariff.dispatchPriority === true,
      femaleOnly: tariff.femaleOnly === true,
      fareZar,
      fareCents: cents,
      shareFareCents: shareFareCents(cents, config.shareFareBp),
      currency: 'ZAR',
      estimatedCommissionCents: commission.commissionAmountCents,
      estimatedDriverNetCents: commission.driverNetCents,
      discount,
      pickup: isScheduled
        ? null
        : {
            availableDrivers: catSupply.availableDrivers,
            nearestKm: catSupply.nearestKm,
            etaMinutes,
            unavailableReason:
              catSupply.availableDrivers === 0
                ? 'No eligible drivers nearby for this category right now.'
                : null,
          },
      labels: [] as string[],
      breakdown: {
        baseZar: tariff.baseZar,
        perKmZar: tariff.perKmZar,
        distanceKm,
        minimumZar: tariff.minZar,
        stopCount: stops.length,
        passengerCount,
        routeIsEstimated: !route.verifiedRoadRoute,
        durationSeconds: route.durationSeconds,
        bookingFeeCents: pricing.bookingFeeCents,
        distanceCents: pricing.distanceCents,
        timeCents: pricing.timeCents,
        approachCents: pricing.approachCents,
        stopsCents: pricing.stopsCents,
        baseFareCents: pricing.baseFareCents,
        dynamicFactorBp: pricing.dynamicFactorBp,
        dynamicFactorCapped: pricing.dynamicFactorCapped,
        adjustments: pricing.adjustments,
        minimumApplied: pricing.minimumApplied,
        tollsCents: pricing.tollsCents,
        specialPickupFeeCents: pricing.specialPickupFeeCents,
        discountCents: typeof discount?.discountCents === 'number' ? discount.discountCents : pricing.discountCents,
        passengerReasons: pricing.passengerReasons,
        note: tariff.femaleOnly
          ? 'Only drivers marked eligible can be matched. Gender is not exposed publicly.'
          : tariff.dispatchPriority
            ? 'Higher dispatch priority — arrival time is not guaranteed.'
            : tariff.priorityMatching
              ? 'Priority matching fee only — pickup time is not guaranteed.'
              : !route.verifiedRoadRoute
                ? 'Route is estimated; final figures settle after completion.'
                : 'Route-based estimate; final figures settle after completion.'
      }
    });
  }

  const labelMap = rideOptionLabels(
    categories.map((c) => ({
      id: c.id,
      available: c.availableForPassengerCount && (isScheduled || (c.pickup?.availableDrivers ?? 0) > 0 || c.pickup == null),
      fareCents: isShare ? c.shareFareCents : c.fareCents,
      discountCents: typeof c.discount?.discountCents === 'number' ? (c.discount.discountCents as number) : 0,
      etaMinutes: c.pickup?.etaMinutes ?? null,
      specialty: c.femaleOnly === true || c.id === 'xl',
    }))
  );
  for (const c of categories) {
    c.labels = labelMap.get(c.id) || [];
  }

  const preferred = input.selectedCategory && isRideCategoryId(input.selectedCategory)
    ? input.selectedCategory === 'van'
      ? 'xl'
      : input.selectedCategory
    : 'standard';
  const selected =
    categories.find((c) => c.id === preferred && c.availableForPassengerCount) ||
    categories.find((c) => c.availableForPassengerCount) ||
    categories[0];

  const quoteId = crypto.randomBytes(12).toString('hex');
  // Server-authoritative promotional fare preview (Welcome 50% card/cash, Referral 30%, Loyalty voucher)
  let promotionsPreview: Record<string, unknown> | null = null;
  try {
    const promo = await evaluatePassengerPromoForQuote({
      passengerUid: input.passengerUid,
      fareCents: selected.fareCents,
    });
    promotionsPreview = {
      originalFareCents: promo.bestPromo.originalFareCents,
      bestPromoKind: promo.bestPromo.promoKind,
      bestDiscountCents: promo.bestPromo.discountCents,
      bestFinalFareCents: promo.bestPromo.finalFareCents,
      card: promo.cardPreview,
      cash: promo.cashPreview,
      welcomeCardRemaining: promo.welcomeCardRemaining,
      welcomeCashRemaining: promo.welcomeCashRemaining,
      referralRemaining: promo.referralRemaining,
    };
  } catch {
    promotionsPreview = null;
  }

  const payableBaseCents = isShare ? selected.shareFareCents : selected.fareCents;
  let promoCodePreview: Record<string, unknown> | null = null;
  if (typeof input.promoCode === 'string' && input.promoCode.trim()) {
    const ev = await previewPromoCode({
      passengerUid: input.passengerUid,
      code: input.promoCode,
      fareCents: payableBaseCents,
      categoryId: selected.id,
      rideProduct: input.rideProduct ?? 'STANDARD',
      pickup: input.pickup,
      nowMs: now,
    });
    promoCodePreview = {
      code: ev.code,
      eligible: ev.eligible,
      reasonCode: ev.reasonCode,
      reason: ev.reason,
      promoName: ev.promoName,
      categoryId: selected.id,
      originalFareCents: ev.originalFareCents,
      discountCents: ev.discountCents,
      payableCents: ev.payableCents,
      fundingSource: ev.fundingSource,
      sponsorName: ev.sponsorName,
      percentOff: discountPercentDisplay(ev.discountCents, ev.originalFareCents),
    };
  } else if (selected.discount) {
    // Compatibility mirror of the selected category's automatic/saved discount.
    promoCodePreview = {
      code: selected.discount.code ?? null,
      eligible: true,
      reasonCode: null,
      reason: selected.discount.explanation,
      promoName: selected.discount.title,
      categoryId: selected.id,
      originalFareCents: selected.discount.originalFareCents,
      discountCents: selected.discount.discountCents,
      payableCents: selected.discount.payableCents,
      fundingSource: selected.discount.fundingSource,
      sponsorName: null,
      percentOff: selected.discount.percentOff,
      autoApplied: true,
    };
  }

  const record = {
    quoteId,
    passengerUid: input.passengerUid,
    pickup: input.pickup,
    destination: input.destination,
    stops,
    passengerCount,
    distanceKm,
    durationSeconds: route.durationSeconds,
    routeIsEstimated: !route.verifiedRoadRoute,
    verifiedRoadRoute: route.verifiedRoadRoute,
    routeSource: route.source,
    clientDistanceKm: Number.isFinite(input.distanceKm) ? Number(input.distanceKm) : null,
    categories,
    selectedCategoryId: selected.id,
    selectedFareZar: selected.fareZar,
    selectedFareCents: selected.fareCents,
    selectedDiscount: selected.discount,
    promotionsPreview,
    promoCodePreview,
    rideProduct: input.rideProduct ?? 'STANDARD',
    shareFareBp: config.shareFareBp,
    commissionRatePercent: ratePercent,
    commissionRuleId: ruleId,
    commissionRateType,
    pricingRuleVersion: config.ruleVersion,
    pricingApprovalStatus: config.approvalStatus,
    dynamicPricingEnabled: config.dynamicPricingEnabled,
    dynamicFactorBp: priced[0].pricing.dynamicFactorBp,
    demandLevel: priced[0].pricing.demandLevel,
    demandZoneId: supply.demand?.zoneId ?? null,
    pricingSignals: priced[0].pricing.signals,
    passengerReasons: priced[0].pricing.passengerReasons,
    pickupAtMs,
    isScheduled,
    priceGuaranteedAfterConfirmation: true,
    currency: 'ZAR',
    createdAt: now,
    expiresAt,
    consumedAt: null as number | null,
    tripId: null as string | null
  };

  await db.collection('fareQuotes').doc(quoteId).set(record);
  return record;
}

function resolveQuotePaymentMethod(input: FareQuoteRequest): 'CASH' | 'ELECTRONIC' | 'TOKENS' {
  if (input.paymentMethod === 'CASH' || input.paymentMethod === 'ELECTRONIC' || input.paymentMethod === 'TOKENS') {
    return input.paymentMethod;
  }
  const opt = String(input.paymentOption || '').toUpperCase();
  if (opt === 'CASH') return 'CASH';
  if (opt === 'TOKENS' || opt === 'ELITE_PAY' || opt === 'ELITEPAY') return 'TOKENS';
  if (opt === 'CARD' || opt === 'PAYSHAP' || opt === 'ELECTRONIC') return 'ELECTRONIC';
  return 'ELECTRONIC';
}

export async function previewFareQuoteCents(params: {
  quoteId: string;
  passengerUid: string;
  rideCategory?: string;
}): Promise<number> {
  const snap = await db.collection('fareQuotes').doc(params.quoteId).get();
  if (!snap.exists) {
    throw new Error('NOT_FOUND: Fare quote not found. Request a new quote.');
  }
  const q = snap.data()!;
  if (q.passengerUid !== params.passengerUid) {
    throw new Error('PERMISSION_DENIED: Fare quote ownership mismatch.');
  }
  const categoryId = (params.rideCategory || q.selectedCategoryId || 'comfort') as RideCategoryId;
  const cat = (q.categories || []).find((c: any) => c.id === categoryId) || (q.categories || [])[0];
  return Number(cat?.fareCents || q.selectedFareCents || 0);
}

export async function consumeFareQuote(params: {
  quoteId: string;
  passengerUid: string;
  rideCategory?: string;
  tripId: string;
  passengerCount?: number;
}) {
  const ref = db.collection('fareQuotes').doc(params.quoteId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new Error('NOT_FOUND: Fare quote not found. Request a new quote.');
    }
    const q = snap.data()!;
    if (q.passengerUid !== params.passengerUid) {
      throw new Error('PERMISSION_DENIED: Fare quote ownership mismatch.');
    }
    if (typeof q.expiresAt === 'number' && Date.now() > q.expiresAt) {
      throw new Error('FAILED_PRECONDITION: Fare quote expired. Request a new quote.');
    }
    if (q.consumedAt != null && q.tripId && q.tripId !== params.tripId) {
      throw new Error('FAILED_PRECONDITION: Fare quote already used.');
    }
    if (q.verifiedRoadRoute !== true || q.routeIsEstimated === true) {
      throw new Error('FAILED_PRECONDITION: Fare quote is not based on a verified road route. Request a new quote.');
    }

    const categoryId = (params.rideCategory || q.selectedCategoryId || 'comfort') as RideCategoryId;
    if (!isRideCategoryId(categoryId)) {
      throw new Error('INVALID_ARGUMENT: Ride category is not part of this fare quote.');
    }
    const cat = (q.categories || []).find((c: any) => c.id === categoryId);
    if (!cat) {
      throw new Error('INVALID_ARGUMENT: Ride category is not part of this fare quote.');
    }

    const passengerCount =
      typeof params.passengerCount === 'number' && Number.isFinite(params.passengerCount)
        ? Math.floor(params.passengerCount)
        : typeof q.passengerCount === 'number'
          ? q.passengerCount
          : 1;
    const seats = seatCapacityForCategory(categoryId);
    if (passengerCount < 1 || passengerCount > seats) {
      throw new Error(
        `FAILED_PRECONDITION: Passenger count ${passengerCount} exceeds ${cat.name} capacity (${seats} seats). Choose XL or reduce passengers.`
      );
    }

    tx.update(ref, {
      consumedAt: Date.now(),
      tripId: params.tripId,
      selectedCategoryId: categoryId,
      selectedFareZar: cat.fareZar,
      selectedFareCents: cat.fareCents,
      passengerCount
    });

    const commissionRateType: CommissionRateType =
      q.commissionRateType === 'HIGH_DEMAND' ? 'HIGH_DEMAND' : 'STANDARD';
    return {
      fareZar: cat.fareZar as number,
      fareCents: cat.fareCents as number,
      categoryId,
      routeIsEstimated: q.routeIsEstimated === true,
      distanceKm: typeof q.distanceKm === 'number' ? q.distanceKm : undefined,
      breakdown: cat.breakdown,
      commissionRatePercent: q.commissionRatePercent,
      commissionRateType,
      stops: Array.isArray(q.stops) ? q.stops : [],
      passengerCount,
      shareFareBp: Number.isInteger(q.shareFareBp) ? (q.shareFareBp as number) : DEFAULT_PRICING_CONFIG.shareFareBp,
      pricingSnapshot: {
        quoteId: params.quoteId,
        ruleVersion: q.pricingRuleVersion ?? null,
        approvalStatus: q.pricingApprovalStatus ?? null,
        dynamicFactorBp: typeof q.dynamicFactorBp === 'number' ? q.dynamicFactorBp : 10_000,
        demandLevel: q.demandLevel ?? 'NORMAL',
        demandZoneId: q.demandZoneId ?? null,
        routeSource: q.routeSource ?? null,
        durationSeconds: typeof q.durationSeconds === 'number' ? q.durationSeconds : null,
        quotedAt: q.createdAt ?? null,
        categoryBreakdown: cat.breakdown ?? null,
        shareFareBp: Number.isInteger(q.shareFareBp) ? q.shareFareBp : DEFAULT_PRICING_CONFIG.shareFareBp,
      },
    };
  });
}

/** Booking failed after the quote was consumed (e.g. promo code rejected): the passenger may book again. */
export async function releaseFareQuote(quoteId: string, tripId: string): Promise<void> {
  const ref = db.collection('fareQuotes').doc(quoteId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data()!.tripId !== tripId) return;
    tx.update(ref, { consumedAt: null, tripId: null });
  });
}
