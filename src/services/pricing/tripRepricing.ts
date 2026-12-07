/**
 * Trip edit re-pricing through the central engine. Distance and duration come only from a verified
 * server road route; the dynamic factor is the one locked when the passenger confirmed the booking.
 *
 *   revised fare = engine fare for the new route (× share rate for Share)
 *                + the passenger's own offer change since booking (increase or lowered offer)
 *                floored at the category minimum
 */
import crypto from 'crypto';
import { db } from '../../config/firebase';
import { CATEGORY_TARIFF, type RideCategoryId } from './categoryTariffs';
import { computeFare } from './pricingEngine';
import { loadPricingConfig, resolveVerifiedRoadRoute, type LatLng } from './pricingRuntime';
import { DEFAULT_SHARE_FARE_BP, shareFareCents } from './tripFinancials';

export const TRIP_EDIT_QUOTE_TTL_MS = 10 * 60 * 1000;
export const TRIP_EDIT_QUOTES_COL = 'tripEditQuotes';

export interface EditStop {
  address: string;
  latitude: number;
  longitude: number;
}

export interface RouteEditPatch {
  pickupLocation?: EditStop & { pickupNotes?: string };
  destination?: EditStop;
  stops?: EditStop[];
  rideCategory?: string;
}

export function revisedFareCents(params: {
  engineFareCents: number;
  minimumFareCents: number;
  isShare: boolean;
  shareFareBp: number;
  offerAdjustmentCents: number;
}): number {
  const scale = (c: number) => (params.isShare ? shareFareCents(c, params.shareFareBp) : c);
  return Math.max(scale(params.minimumFareCents), scale(params.engineFareCents) + params.offerAdjustmentCents);
}

/** The fare the booking started at (quote or legacy floor), before any passenger offer change. */
export function initialFareCentsOf(trip: Record<string, any>): number {
  if (Number.isInteger(trip.initialFareCents)) return trip.initialFareCents;
  if (typeof trip.originalFareEstimate === 'number') return Math.round(trip.originalFareEstimate * 100);
  return Number(trip.fareEstimateCents) || 0;
}

/**
 * The engine-priced fare of the trip's current route (no passenger offer change). It starts as the initial
 * fare and is replaced by each approved route edit, so a later edit never mistakes an earlier edit's
 * price change for the passenger's own offer change.
 */
export function routeFareCentsOf(trip: Record<string, any>): number {
  return Number.isInteger(trip.routeFareCents) ? trip.routeFareCents : initialFareCentsOf(trip);
}

export interface TripEditQuote {
  quoteId: string;
  tripId: string;
  passengerUid: string;
  patch: RouteEditPatch;
  categoryId: RideCategoryId;
  originalFareCents: number;
  revisedFareCents: number;
  fareDifferenceCents: number;
  requiresPassengerApproval: boolean;
  distanceMeters: number;
  durationSeconds: number;
  routeSource: 'SERVER_ROAD_ROUTE';
  previousDistanceKm: number | null;
  pricingRuleVersion: string;
  dynamicFactorBp: number;
  adjustments: Array<{ code: string; adjustmentBp: number; reason: string }>;
  passengerReasons: string[];
  shareFareBp: number | null;
  offerAdjustmentCents: number;
  /** Engine fare of the new route without the offer change; becomes the trip's routeFareCents on apply. */
  routeFareCents: number;
  tripEditVersion: number;
  currency: 'ZAR';
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export async function createTripEditQuote(params: {
  tripId: string;
  trip: Record<string, any>;
  patch: RouteEditPatch;
  nowMs?: number;
}): Promise<TripEditQuote> {
  const { trip, patch } = params;
  const nowMs = params.nowMs ?? Date.now();
  const pickup: LatLng = patch.pickupLocation ?? trip.pickupLocation;
  const destination: LatLng = patch.destination ?? trip.destination;
  const stops: LatLng[] = patch.stops ?? (Array.isArray(trip.stops) ? trip.stops : []);
  const categoryId = String(patch.rideCategory ?? trip.rideCategory ?? 'standard').toLowerCase();
  if (!(categoryId in CATEGORY_TARIFF)) throw new Error('INVALID_ARGUMENT: Unknown ride category for re-pricing.');

  const route = await resolveVerifiedRoadRoute({ uid: String(trip.passengerUid || ''), pickup, destination, stops });
  const config = await loadPricingConfig(nowMs);
  const lockedFactor =
    typeof trip.pricingSnapshot?.dynamicFactorBp === 'number' ? trip.pricingSnapshot.dynamicFactorBp : 10_000;
  const breakdown = computeFare(
    {
      categoryId: categoryId as RideCategoryId,
      distanceMeters: route.distanceMeters,
      durationSeconds: route.durationSeconds,
      pickup,
      stopCount: stops.length,
      lockedDynamicFactorBp: lockedFactor,
    },
    { pickupAtMs: nowMs },
    config
  );

  const isShare = trip.rideProduct === 'SHARE';
  const shareFareBp = isShare ? (Number.isInteger(trip.shareFareBp) ? trip.shareFareBp : DEFAULT_SHARE_FARE_BP) : null;
  const originalFareCents = Number(trip.fareEstimateCents) || 0;
  const offerAdjustmentCents = originalFareCents - routeFareCentsOf(trip);
  const pricing = {
    engineFareCents: breakdown.totalCents,
    minimumFareCents: config.categories[categoryId as RideCategoryId].minimumFareCents,
    isShare,
    shareFareBp: shareFareBp ?? DEFAULT_SHARE_FARE_BP,
  };
  const revised = revisedFareCents({ ...pricing, offerAdjustmentCents });
  const newRouteFareCents = revisedFareCents({ ...pricing, offerAdjustmentCents: 0 });

  const quote: TripEditQuote = {
    quoteId: crypto.randomBytes(12).toString('hex'),
    tripId: params.tripId,
    passengerUid: String(trip.passengerUid),
    patch,
    categoryId: categoryId as RideCategoryId,
    originalFareCents,
    revisedFareCents: revised,
    fareDifferenceCents: revised - originalFareCents,
    requiresPassengerApproval: revised > originalFareCents,
    distanceMeters: route.distanceMeters,
    durationSeconds: route.durationSeconds,
    routeSource: 'SERVER_ROAD_ROUTE',
    previousDistanceKm: typeof trip.distanceKm === 'number' ? trip.distanceKm : null,
    pricingRuleVersion: config.ruleVersion,
    dynamicFactorBp: breakdown.dynamicFactorBp,
    adjustments: breakdown.adjustments,
    passengerReasons: breakdown.passengerReasons,
    shareFareBp,
    offerAdjustmentCents,
    routeFareCents: newRouteFareCents,
    tripEditVersion: Number.isInteger(trip.editVersion) ? trip.editVersion : 0,
    currency: 'ZAR',
    createdAt: nowMs,
    expiresAt: nowMs + TRIP_EDIT_QUOTE_TTL_MS,
    consumedAt: null,
  };
  await db.collection(TRIP_EDIT_QUOTES_COL).doc(quote.quoteId).set(JSON.parse(JSON.stringify(quote)));
  return quote;
}
