import crypto from 'crypto';
import { db } from '../config/firebase';
import { fareToCents, calculateCommission, getActiveCommissionRate } from './commissionService';

export type RideCategoryId =
  | 'standard'
  | 'faster'
  | 'priority'
  | 'female_only'
  | 'xl'
  | 'comfort'
  | 'van'
  | 'premium';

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

const CATEGORY_TARIFF: Record<
  RideCategoryId,
  {
    name: string;
    description: string;
    capacity: string;
    baseZar: number;
    perKmZar: number;
    minZar: number;
    priorityMatching?: boolean;
    dispatchPriority?: boolean;
    femaleOnly?: boolean;
  }
> = {
  standard: {
    name: 'Standard',
    description: 'Everyday Elite rides',
    capacity: '4 seats',
    baseZar: 30,
    perKmZar: 12,
    minZar: 50
  },
  /**
   * Honesty contract: `faster` is a priority-matching fee only.
   * Matching may soft-prefer closer online drivers when notifying (see notifyTripRequested)
   * and may surface `faster` offers earlier in a driver's list (see getMatchedOffers).
   * It does NOT guarantee a quicker pickup or ETA — never claim that in copy or UI.
   */
  faster: {
    name: 'Fast',
    description: 'Priority matching fee — does not guarantee a quicker pickup',
    capacity: '4 seats',
    baseZar: 40,
    perKmZar: 14,
    minZar: 65,
    priorityMatching: true
  },
  priority: {
    name: 'Priority',
    description: 'Higher-priority dispatch when eligible drivers are online — not a guaranteed ETA',
    capacity: '4 seats',
    baseZar: 45,
    perKmZar: 15,
    minZar: 75,
    priorityMatching: true,
    dispatchPriority: true
  },
  female_only: {
    name: 'Female Only',
    description: 'Only drivers marked eligible can be matched. Gender is not shown publicly.',
    capacity: '4 seats',
    baseZar: 42,
    perKmZar: 14.5,
    minZar: 70,
    femaleOnly: true
  },
  xl: {
    name: 'XL',
    description: 'Larger approved vehicles (up to 7)',
    capacity: '7 seats',
    baseZar: 80,
    perKmZar: 28,
    minZar: 130
  },
  comfort: {
    name: 'Comfort',
    description: 'Configured Comfort fare. No separate vehicle class is configured beyond an approved driver.',
    capacity: '4 seats',
    baseZar: 55,
    perKmZar: 20,
    minZar: 90
  },
  van: {
    name: 'Elite XL',
    description: 'Spacious 7-seater group transport',
    capacity: '7 seats',
    baseZar: 80,
    perKmZar: 28,
    minZar: 130
  },
  premium: {
    name: 'Elite Premium',
    description: 'Premium sedans and elevated service',
    capacity: '4 seats',
    baseZar: 95,
    perKmZar: 32,
    minZar: 160
  }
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
}

export async function createFareQuote(input: FareQuoteRequest) {
  const distanceKm = Math.max(0, Number(input.distanceKm) || 0);
  const now = Date.now();
  const expiresAt = now + FARE_QUOTE_TTL_MS;
  const { ratePercent, ruleId } = await getActiveCommissionRate('STANDARD', now);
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

  const categories = MARKETPLACE_QUOTE_CATEGORY_IDS.map((id) => {
    const tariff = CATEGORY_TARIFF[id];
    const fareZar = Math.round(computeCategoryFareZar(id, distanceKm));
    const cents = fareToCents(fareZar);
    const commission = calculateCommission(cents, ratePercent, 'STANDARD');
    const seats = CATEGORY_SEAT_CAPACITY[id];
    const availableForCount = passengerCount <= seats;
    return {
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
      currency: 'ZAR',
      estimatedCommissionCents: commission.commissionAmountCents,
      estimatedDriverNetCents: commission.driverNetCents,
      breakdown: {
        baseZar: tariff.baseZar,
        perKmZar: tariff.perKmZar,
        distanceKm,
        minimumZar: tariff.minZar,
        stopCount: stops.length,
        passengerCount,
        routeIsEstimated: input.routeIsEstimated === true,
        note: tariff.femaleOnly
          ? 'Only drivers marked eligible can be matched. Gender is not exposed publicly.'
          : tariff.dispatchPriority
            ? 'Higher dispatch priority — arrival time is not guaranteed.'
            : tariff.priorityMatching
              ? 'Priority matching fee only — pickup time is not guaranteed.'
              : input.routeIsEstimated
                ? 'Route is estimated; final figures settle after completion.'
                : 'Route-based estimate; final figures settle after completion.'
      }
    };
  });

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
  const record = {
    quoteId,
    passengerUid: input.passengerUid,
    pickup: input.pickup,
    destination: input.destination,
    stops,
    passengerCount,
    distanceKm,
    routeIsEstimated: input.routeIsEstimated === true,
    categories,
    selectedCategoryId: selected.id,
    selectedFareZar: selected.fareZar,
    selectedFareCents: selected.fareCents,
    commissionRatePercent: ratePercent,
    commissionRuleId: ruleId,
    currency: 'ZAR',
    createdAt: now,
    expiresAt,
    consumedAt: null as number | null,
    tripId: null as string | null
  };

  await db.collection('fareQuotes').doc(quoteId).set(record);
  return record;
}

export async function consumeFareQuote(params: {
  quoteId: string;
  passengerUid: string;
  rideCategory?: string;
  tripId: string;
  passengerCount?: number;
}) {
  const ref = db.collection('fareQuotes').doc(params.quoteId);
  const snap = await ref.get();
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

  await ref.update({
    consumedAt: Date.now(),
    tripId: params.tripId,
    selectedCategoryId: categoryId,
    selectedFareZar: cat.fareZar,
    selectedFareCents: cat.fareCents,
    passengerCount
  });

  return {
    fareZar: cat.fareZar as number,
    fareCents: cat.fareCents as number,
    categoryId,
    routeIsEstimated: q.routeIsEstimated === true,
    distanceKm: typeof q.distanceKm === 'number' ? q.distanceKm : undefined,
    breakdown: cat.breakdown,
    commissionRatePercent: q.commissionRatePercent,
    stops: Array.isArray(q.stops) ? q.stops : [],
    passengerCount
  };
}
