import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import {
  notifyTripRequested,
  notifyTripSubmitted,
  notifyFindingDriver,
  notifyTripAccepted,
  notifyDriverArrived,
  notifyDriverArrivalUnverified,
  notifyDriverApproaching,
  notifyTripStarted,
  notifyTripCompleted,
  notifyTripCancelled,
  notifyTripOfferExpired,
  notifyTripRequestClosedForDriver,
  notifyScheduledRideReminder,
  notifyScheduledBookingConfirmed,
  notifyNoDriverAvailable,
} from './notificationService';
import {
  fareToCents,
  calculateCommission,
  getActiveCommissionRate,
  CommissionRateType,
} from './commissionService';
import {
  enqueueTripFinancialEvent,
  processTripFinancialEvent,
} from './financialReconciliationService';
import {
  recordCampaignProgressOnTripCompletion,
  evaluateReferralEligibility,
  upsertOfferEvent,
  offerEventId,
  DRIVER_OFFER_TTL_MS,
} from './driverPortalIntegrity';
import { assertActivePassenger } from '../middleware/roles';
import { assertWithinServiceArea } from './serviceArea';
import { tripBookingReference } from './tripReference';
import {
  consumeFareQuote,
  releaseFareQuote,
  seatCapacityForCategory,
} from './fareQuoteService';
import { loadPricingConfig, straightLinePathMeters } from './pricing/pricingRuntime';
import {
  computeTripFinancials,
  ridePaymentMethodOf,
  shareFareCents,
  tripLedgerLines,
} from './pricing/tripFinancials';
import {
  getEliteWallet,
  holdEliteFareForTrip,
  prepareEliteCaptureInTx,
  releaseEliteHoldForTrip,
} from './elitePay/elitePayService';
import { TOKEN_VALUE_CENTS } from './pricing/tokenEconomics';
import { paymentConfirmationOf, paymentRailLabel, paymentRailOf, receiptKindOf } from './payments/paymentPresentation';
import { shouldRevokeTravellerContact } from './travellerBooking';
import { revokeTravellerContact } from './travellerContactService';
import {
  applyAgreedFareChangeInTx,
  lockAcceptedFinancialsInTx,
  readFareChangeDepsInTx,
} from './tripFareChange';
import {
  createTripEditQuote,
  initialFareCentsOf,
  TRIP_EDIT_QUOTES_COL,
  type RouteEditPatch,
} from './pricing/tripRepricing';
import { getGrowthConfig } from './growth/growthConfigService';
import { awardTripCompletionPoints } from './passengerPortalService';
import { inferTripCategory } from './driverPortalService';
import { categoryEligibility } from './dispatchEligibility';
import { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } from './driverOnlineEligibility';
import {
  finalCompanyFinancialPayload,
  PLATFORM_FINANCIAL_LEDGER,
  saveTripQuote,
  getLockedCommissionRate,
  tripCompanyFieldDeletes,
} from './companyTripFinancials';
import {
  waitingFieldsOnArrive,
  waitingFieldsOnPause,
  resolveWaitingForCompletion,
  waitingSnapshotFromTrip,
  WAITING_COMPLIMENTARY_MS,
  WAITING_RATE_CENTS_PER_MIN,
} from './waitingPolicy';
import {
  canMarkArrivedForSchedule,
  cancelPolicySnapshot,
  estimateDurationMs,
  evaluateDriverScheduleConflict,
  isFutureScheduleReservation,
  SCHEDULE_CANCEL_POLICY,
} from './scheduleReservation';
import { deriveLifecycleStage } from './tripLifecycleView';
import { evaluateArrival, arrivalNotVerifiedError, ArrivalEvaluation } from './arrivalVerification';
import {
  evaluateCancelPolicy,
  evaluateEditPolicy,
  evaluateFareProposalPolicy,
  evaluateFareIncreasePolicy,
  suggestFareIncreaseSteps,
  resolveBookingProduct,
} from './bookingProductPolicy';

export {
  WAITING_COMPLIMENTARY_MS,
  WAITING_RATE_CENTS_PER_MIN,
  waitingSnapshotFromTrip,
} from './waitingPolicy';

export {
  SCHEDULE_LIVE_DISPATCH_LEAD_MS,
  SCHEDULE_EARLY_ARRIVE_MS,
  SCHEDULE_CANCEL_POLICY,
  isFutureScheduleReservation,
  canMarkArrivedForSchedule,
} from './scheduleReservation';

export const TRIP_STATUSES = [
  'SCHEDULED',
  'REQUESTED',
  'ACCEPTED',
  'ARRIVED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'EXPIRED'
] as const;

export type TripStatus = (typeof TRIP_STATUSES)[number];

export const ACTIVE_DRIVER_STATUSES: TripStatus[] = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'];
export const ACTIVE_PASSENGER_STATUSES: TripStatus[] = ['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'];

export const REQUEST_TTL_MS = 5 * 60 * 1000;
/** Per-driver offer window once an offer is first presented — kept in sync with DRIVER_OFFER_TTL_MS. */
export const OFFER_TTL_MS = DRIVER_OFFER_TTL_MS;
export const MAX_PIN_ATTEMPTS = 5;
export const MAX_INTERMEDIATE_STOPS = 5;

export function hashPickupPin(pin: string): string {
  return crypto.createHash('sha256').update(pin.trim()).digest('hex');
}

/**
 * A 4-digit PIN hash is brute-forced instantly, so no PIN material may sit on the
 * trip document the assigned driver can read. Older trips are scrubbed on accept/start.
 */
const LEGACY_PIN_FIELDS_SCRUB = {
  pickupPinHash: FieldValue.delete(),
  pickupPin: FieldValue.delete(),
};

/**
 * Offered drivers to tell that a cancelled request is closed. The assigned driver is excluded:
 * they receive the specific cancellation notice instead of a second, generic one.
 */
export function requestClosedRecipients(notifiedDriverUids: unknown, assignedDriverUid: string | null): string[] {
  if (!Array.isArray(notifiedDriverUids)) return [];
  return Array.from(
    new Set(notifiedDriverUids.filter((uid): uid is string => typeof uid === 'string' && uid.length > 0))
  ).filter((uid) => uid !== assignedDriverUid);
}

export function pickupPinMatches(
  candidate: string,
  securePin: string | null | undefined,
  legacy: { pickupPinHash?: unknown; pickupPin?: unknown }
): boolean {
  const pin = candidate.trim();
  const equal = (a: string, b: string) =>
    a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  if (typeof securePin === 'string' && securePin.length > 0) return equal(securePin, pin);
  if (typeof legacy.pickupPinHash === 'string') return equal(legacy.pickupPinHash, hashPickupPin(pin));
  if (typeof legacy.pickupPin === 'string') return equal(legacy.pickupPin, pin);
  return false;
}

export function generateSecurePickupPin(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

export function isTripExpired(data: FirebaseFirestore.DocumentData, now = Date.now()): boolean {
  if (data.status !== 'REQUESTED') return false;
  const expiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : null;
  if (expiresAt != null) return now >= expiresAt;
  const createdAt = typeof data.createdAt === 'number' ? data.createdAt : 0;
  return createdAt > 0 && now >= createdAt + REQUEST_TTL_MS;
}

async function assertApprovedOnlineDriver(uid: string): Promise<FirebaseFirestore.DocumentData> {
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) {
    throw new Error('NOT_FOUND: Driver profile not found.');
  }
  const user = userSnap.data()!;
  if (user.role !== 'DRIVER') {
    throw new Error('PERMISSION_DENIED: Only drivers can perform this action.');
  }
  if (user.verificationStatus !== 'APPROVED') {
    throw new Error('PERMISSION_DENIED: Driver is not approved.');
  }
  const standing = String(user.accountStatus || user.status || 'ACTIVE').toUpperCase();
  if (standing === 'SUSPENDED' || standing === 'RESTRICTED' || standing === 'DISABLED' || standing === 'UNDER_REVIEW') {
    throw Object.assign(
      new Error(`PERMISSION_DENIED: Driver account is ${standing.toLowerCase().replace('_', ' ')}.`),
      { status: 403, code: `ACCOUNT_${standing}` }
    );
  }
  if (user.isOnline !== true) {
    throw new Error('FAILED_PRECONDITION: Driver must be online to accept trips.');
  }
  const eligibility = await checkEliteDriverOnlineEligibility(uid, user);
  if (!eligibility.eligible) {
    await forceOfflineIfIneligible(uid, eligibility, user);
    throw Object.assign(
      new Error(`PERMISSION_DENIED: ${eligibility.reasons[0]?.message ?? 'You cannot accept trips until all requirements are met.'}`),
      { status: 403, code: 'ONLINE_NOT_ELIGIBLE', reasons: eligibility.reasons }
    );
  }
  return user;
}

/** Statuses that can block accepting/starting another trip (not full history). */
const DRIVER_CONFLICT_STATUSES = [
  'ACCEPTED',
  'ARRIVED',
  'IN_PROGRESS',
  'SCHEDULED',
  'REQUESTED',
] as const;
const DRIVER_CONFLICT_QUERY_LIMIT = 100;

async function driverHasConflictingTrip(
  driverUid: string,
  excludeTripId?: string,
  candidate?: {
    tripId: string;
    scheduledFor?: number | null;
    scheduleWindowStartMs?: number | null;
    scheduleWindowEndMs?: number | null;
    estimatedDurationMs?: number | null;
    distanceKm?: number | null;
    createdAt?: number | null;
  }
): Promise<{ conflict: boolean; reason?: string; conflictingTripId?: string }> {
  // Bound reads: only open/live statuses, not the driver's entire trip history.
  const snap = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', 'in', [...DRIVER_CONFLICT_STATUSES])
    .limit(DRIVER_CONFLICT_QUERY_LIMIT)
    .get();
  const existing = snap.docs.map((doc) => {
    const d = doc.data();
    return {
      tripId: doc.id,
      status: String(d.status || ''),
      assignmentStatus: (d.assignmentStatus as string | null) ?? null,
      bookingType: (d.bookingType as string | null) ?? null,
      scheduledFor: typeof d.scheduledFor === 'number' ? d.scheduledFor : null,
      scheduleWindowStartMs: typeof d.scheduleWindowStartMs === 'number' ? d.scheduleWindowStartMs : null,
      scheduleWindowEndMs: typeof d.scheduleWindowEndMs === 'number' ? d.scheduleWindowEndMs : null,
      estimatedDurationMs: typeof d.estimatedDurationMs === 'number' ? d.estimatedDurationMs : null,
      distanceKm: typeof d.distanceKm === 'number' ? d.distanceKm : null,
      createdAt: typeof d.createdAt === 'number' ? d.createdAt : null,
    };
  });

  // Ride Now / live: any ACCEPTED|ARRIVED|IN_PROGRESS blocks immediately.
  const live = existing.find(
    (ex) =>
      ex.tripId !== excludeTripId &&
      (ex.status === 'ACCEPTED' || ex.status === 'ARRIVED' || ex.status === 'IN_PROGRESS')
  );
  if (live) {
    return { conflict: true, reason: 'LIVE_TRIP', conflictingTripId: live.tripId };
  }

  if (!candidate) {
    return { conflict: false };
  }

  const result = evaluateDriverScheduleConflict({
    candidate,
    existing,
    excludeTripId,
  });
  if (result.conflict) {
    return {
      conflict: true,
      reason: result.reason || 'SCHEDULE_OVERLAP',
      conflictingTripId: result.conflictingTripId,
    };
  }
  return { conflict: false };
}

async function passengerHasActiveTrip(passengerUid: string, excludeTripId?: string): Promise<boolean> {
  // Bound reads: only active passenger statuses (indexed passengerUid + status where available).
  const snap = await db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .where('status', 'in', [...ACTIVE_PASSENGER_STATUSES])
    .limit(20)
    .get();
  return snap.docs.some((doc) => {
    if (excludeTripId && doc.id === excludeTripId) return false;
    const status = doc.data().status as TripStatus;
    return ACTIVE_PASSENGER_STATUSES.includes(status);
  });
}

export interface CreateTripInput {
  passengerUid: string;
  pickupLocation: { address: string; latitude: number; longitude: number; pickupNotes?: string };
  destination: { address: string; latitude: number; longitude: number };
  stops?: Array<{ address: string; latitude: number; longitude: number }>;
  /** Client hint only — ignored. New bookings lock the fare from fareQuoteId. */
  fareEstimate?: number;
  /** Server-authoritative quote from POST /passenger/fare-quote (required for new bookings). */
  fareQuoteId?: string;
  rideCategory?: string;
  distanceKm?: number;
  routeIsEstimated?: boolean;
  passengerCount?: number;
  tripCategory?: 'LOCAL' | 'CITY_TO_CITY';
  bookingType?: 'NOW' | 'SCHEDULED';
  scheduledFor?: number;
  rideProduct?: 'STANDARD' | 'SHARE' | 'CITY_TO_CITY';
  seatsRequested?: number;
  departureCity?: string;
  destinationCity?: string;
  luggageCount?: number;
  luggageNotes?: string;
  quietCabin?: boolean;
  recurringWeekly?: boolean;
  specialTravelInstructions?: string;
  idempotencyKey?: string;
  commissionRateType?: CommissionRateType; // default 'STANDARD' unless passed as 'HIGH_DEMAND'
  /** TOKENS = Elite Pay wallet (balance held at booking, captured at completion). */
  paymentMethod?: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  /** PAYSHAP | CARD when paymentMethod is ELECTRONIC (sandbox only). */
  paymentProvider?: 'PAYSHAP' | 'CARD';
  /** Optional saved tokenized payment method id (server-verified; never raw card data). */
  paymentMethodId?: string;
  /** Optional pre-authorized Paystack transaction reference (server-verified). */
  paymentAuthorizationReference?: string;
  /** Promo code reserved atomically with the booking; an ineligible code rejects the booking. */
  promoCode?: string;
  /** Account holder booking for a different traveller. passengerUid remains the authenticated owner. */
  bookedForOther?: boolean;
  travellerName?: string;
  travellerPhone?: string;
}

const TRIP_CREATE_LOCK_TTL_MS = 30_000;
const TRIP_CREATE_LOCK_WAIT_MS = 20_000;

/**
 * Serialises booking creation per passenger. The idempotency lookup and the "one active trip" check
 * inside `createTripRequestUnlocked` are read-then-write, so two simultaneous taps (or a client retry
 * racing its own first attempt) could both pass them and create duplicate trips. Holding a short lease
 * per passenger makes the second request run after the first has committed, so it replays the first
 * trip (same idempotency key) or is refused by the active-trip rule (different key).
 * The lease expires on its own so a crashed process can never block a passenger.
 */
async function withPassengerCreateLock<T>(passengerUid: string, work: () => Promise<T>): Promise<T> {
  const ref = db.collection('trip_create_locks').doc(passengerUid);
  const token = crypto.randomBytes(8).toString('hex');
  const startedAt = Date.now();
  for (;;) {
    const acquired = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const heldUntil = snap.exists && typeof snap.data()?.expiresAt === 'number' ? (snap.data()!.expiresAt as number) : 0;
      if (heldUntil > now) return false;
      tx.set(ref, { token, acquiredAt: now, expiresAt: now + TRIP_CREATE_LOCK_TTL_MS });
      return true;
    });
    if (acquired) break;
    if (Date.now() - startedAt > TRIP_CREATE_LOCK_WAIT_MS) {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Your previous booking request is still being processed. Please wait a moment and check your trips.'),
        { status: 409, code: 'BOOKING_IN_PROGRESS' }
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  try {
    return await work();
  } finally {
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists && snap.data()?.token === token) tx.delete(ref);
      })
      .catch(() => {});
  }
}

export async function createTripRequest(input: CreateTripInput) {
  return withPassengerCreateLock(input.passengerUid, () => createTripRequestUnlocked(input));
}

async function createTripRequestUnlocked(input: CreateTripInput) {
  const { assertNoRawCardCredentials } = await import('./cardPaymentEligibilityService');
  assertNoRawCardCredentials(input);
  await assertActivePassenger(input.passengerUid);

  // Parcels must use Elite Courier / Elite Send — never the Ride Now trips engine.
  const rideCategoryNorm = String(input.rideCategory || '').toLowerCase();
  if (rideCategoryNorm === 'send' || rideCategoryNorm === 'courier' || rideCategoryNorm === 'elite_send' || rideCategoryNorm === 'elite_courier') {
    throw Object.assign(
      new Error('FAILED_PRECONDITION: Parcel deliveries must use /passenger/elite-courier (or /elite-send). Ride Now trips cannot create send/courier bookings.'),
      { status: 409, code: 'USE_ELITE_COURIER' }
    );
  }

  if (!input.pickupLocation?.address || !input.destination?.address) {
    throw new Error('INVALID_ARGUMENT: Pickup and destination addresses are required.');
  }
  if (
    !Number.isFinite(input.pickupLocation.latitude) ||
    !Number.isFinite(input.pickupLocation.longitude) ||
    !Number.isFinite(input.destination.latitude) ||
    !Number.isFinite(input.destination.longitude)
  ) {
    throw new Error('INVALID_ARGUMENT: Valid pickup and destination coordinates are required.');
  }
  for (const [label, p] of [['Pickup', input.pickupLocation], ['Destination', input.destination]] as const) {
    if (p.latitude === 0 && p.longitude === 0) {
      throw new Error(`INVALID_ARGUMENT: ${label} coordinates are missing (0, 0).`);
    }
  }
  assertWithinServiceArea([
    { label: 'Pickup', latitude: input.pickupLocation.latitude, longitude: input.pickupLocation.longitude },
    { label: 'Destination', latitude: input.destination.latitude, longitude: input.destination.longitude },
    ...(input.stops ?? []).map((s, i) => ({ label: `Stop ${i + 1}`, latitude: s.latitude, longitude: s.longitude })),
  ]);

  if (input.idempotencyKey) {
    // Scoped to authenticated passengerUid only — another passenger cannot reuse this key.
    const existing = await db
      .collection('trips')
      .where('passengerUid', '==', input.passengerUid)
      .where('idempotencyKey', '==', input.idempotencyKey)
      .limit(1)
      .get();
    if (!existing.empty) {
      const doc = existing.docs[0];
      const d = doc.data();
      const status = String(d.status || '');
      const isActive =
        status === 'SCHEDULED' ||
        status === 'REQUESTED' ||
        status === 'ACCEPTED' ||
        status === 'ARRIVED' ||
        status === 'IN_PROGRESS';
      // Only replay in-flight bookings. Terminal trips (COMPLETED/CANCELLED/EXPIRED) must not
      // block a new request that reuses the same client-side route key.
      if (isActive) {
        let pickupPin: string | null = null;
        if (status === 'REQUESTED' || status === 'ACCEPTED' || status === 'ARRIVED') {
          const pinSnap = await doc.ref.collection('secure').doc('pin').get();
          pickupPin = pinSnap.exists ? (pinSnap.data()?.pickupPin as string | undefined) || null : null;
        }
        return {
          tripId: doc.id,
          status,
          assignmentStatus: d.assignmentStatus ?? null,
          pickupPin: status === 'SCHEDULED' ? null : pickupPin,
          isExisting: true,
          expiresAt: d.expiresAt ?? null
        };
      }
    }
  }

  const bookingType = input.bookingType === 'SCHEDULED' ? 'SCHEDULED' : 'NOW';
  const isScheduled = bookingType === 'SCHEDULED';
  /**
   * Product authority is explicit rideProduct only.
   * Never promote Ride Now / STANDARD to CITY_TO_CITY just because trip length ≥ 40 km —
   * passengers may book any origin→destination on Ride Now; City to City is a separate product.
   * tripCategory CITY_TO_CITY still means "long trip" for matching/radius, not the City to City product.
   */
  const rideProduct =
    input.rideProduct === 'SHARE' || input.rideProduct === 'CITY_TO_CITY' || input.rideProduct === 'STANDARD'
      ? input.rideProduct
      : 'STANDARD';
  if (isScheduled) {
    if (typeof input.scheduledFor !== 'number' || input.scheduledFor <= Date.now() + 5 * 60 * 1000) {
      throw new Error('INVALID_ARGUMENT: Scheduled rides must be at least 5 minutes in the future.');
    }
    const maxAhead = Date.now() + 30 * 24 * 60 * 60 * 1000;
    if (input.scheduledFor > maxAhead) {
      throw new Error('INVALID_ARGUMENT: Scheduled rides cannot be more than 30 days ahead.');
    }
  } else if (await passengerHasActiveTrip(input.passengerUid)) {
    throw new Error('FAILED_PRECONDITION: You already have an active trip. Complete or cancel it before requesting another.');
  }
  if (rideProduct === 'SHARE') {
    const seats = typeof input.seatsRequested === 'number' ? Math.floor(input.seatsRequested) : 0;
    if (seats < 1 || seats > 3) {
      throw new Error('INVALID_ARGUMENT: Share a Ride requires seatsRequested between 1 and 3.');
    }
  }
  if (rideProduct === 'CITY_TO_CITY') {
    if (!input.departureCity?.trim() || !input.destinationCity?.trim()) {
      throw new Error('INVALID_ARGUMENT: City to City requires departureCity and destinationCity.');
    }
    if (
      typeof input.distanceKm === 'number' &&
      input.distanceKm > 0 &&
      input.distanceKm < 40
    ) {
      throw new Error('INVALID_ARGUMENT: City to City routes must be at least 40 km.');
    }
  }

  const stops = Array.isArray(input.stops)
    ? input.stops
        .filter(
          (s) =>
            s &&
            typeof s.address === 'string' &&
            s.address.trim().length > 0 &&
            Number.isFinite(s.latitude) &&
            Number.isFinite(s.longitude)
        )
        .slice(0, MAX_INTERMEDIATE_STOPS)
        .map((s) => ({
          address: s.address.trim(),
          latitude: s.latitude,
          longitude: s.longitude
        }))
    : [];

  const pin = generateSecurePickupPin();
  const now = Date.now();
  const tripRef = db.collection('trips').doc();
  const expiresAt = isScheduled ? null : now + REQUEST_TTL_MS;

  // Validate CARD payment eligibility BEFORE consuming fareQuoteId so a declined / R0.00 card
  // never burns the passenger's quote when they switch to another card or Cash.
  let paymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS' =
    input.paymentMethod === 'ELECTRONIC' ? 'ELECTRONIC' : input.paymentMethod === 'TOKENS' ? 'TOKENS' : 'CASH';
  if (!input.fareQuoteId || input.fareQuoteId.trim().length === 0) {
    throw new Error('INVALID_ARGUMENT: fareQuoteId is required. Request a new fare quote before booking.');
  }

  let paymentProvider: 'PAYSHAP' | 'CARD' | null = null;
  let paymentStatus: string = 'UNPAID';
  if (paymentMethod === 'TOKENS') {
    // Elite Pay: the wallet hold is placed right after the trip is created (see below); status shows it.
    paymentStatus = 'ELITE_PAY_HELD';
  }
  let cardAuthReference: string | null = null;
  let cardPaymentMethodId: string | null = null;
  if (paymentMethod === 'ELECTRONIC') {
    if (input.paymentProvider !== 'PAYSHAP' && input.paymentProvider !== 'CARD') {
      throw new Error('INVALID_ARGUMENT: paymentProvider (PAYSHAP or CARD) is required for ELECTRONIC payments.');
    }
    paymentProvider = input.paymentProvider;
    if (paymentProvider === 'CARD') {
      const { previewFareQuoteCents } = await import('./fareQuoteService');
      const previewCents = await previewFareQuoteCents({
        quoteId: input.fareQuoteId.trim(),
        passengerUid: input.passengerUid,
        rideCategory: input.rideCategory,
      });
      const { validateCardEligibilityForTrip } = await import('./cardPaymentEligibilityService');
      const cardCheck = await validateCardEligibilityForTrip({
        passengerUid: input.passengerUid,
        fareCents: previewCents,
        paymentMethodId: input.paymentMethodId ?? null,
        paymentAuthorizationReference: input.paymentAuthorizationReference ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        nowMs: now,
        throwOnIneligible: true,
      });
      paymentStatus = cardCheck.paymentStatus;
      cardAuthReference = cardCheck.authorizationReference ?? null;
      cardPaymentMethodId = cardCheck.paymentMethodId ?? null;
    } else {
      paymentStatus = 'PENDING_PROVIDER';
    }
  }

  // Server-authoritative fare: new bookings must consume a verified road-route quote.
  let lockedFareZar: number;
  let lockedFareCents: number;
  let lockedCategory = input.rideCategory;
  let lockedDistanceKm = input.distanceKm;
  let lockedRouteEstimated = input.routeIsEstimated === true;
  let fareQuoteId: string | undefined;
  let fareProtected = false;
  let lockedPassengerCount =
    typeof input.passengerCount === 'number' && Number.isFinite(input.passengerCount)
      ? Math.max(1, Math.min(7, Math.floor(input.passengerCount)))
      : 1;
  let lockedStops = stops;
  let quotedCommissionRateType: CommissionRateType = 'STANDARD';
  let pricingSnapshot: Record<string, unknown> | null = null;
  let quotedShareFareBp: number | null = null;

  const consumed = await consumeFareQuote({
    quoteId: input.fareQuoteId.trim(),
    passengerUid: input.passengerUid,
    rideCategory: input.rideCategory,
    tripId: tripRef.id,
    passengerCount: lockedPassengerCount
  });
  lockedFareZar = consumed.fareZar;
  lockedFareCents = consumed.fareCents;
  lockedCategory = consumed.categoryId;
  lockedDistanceKm = consumed.distanceKm;
  lockedRouteEstimated = consumed.routeIsEstimated;
  fareQuoteId = input.fareQuoteId.trim();
  fareProtected = true;
  quotedCommissionRateType = consumed.commissionRateType;
  pricingSnapshot = consumed.pricingSnapshot;
  quotedShareFareBp = consumed.shareFareBp;
  lockedPassengerCount = consumed.passengerCount;
  if (Array.isArray(consumed.stops) && consumed.stops.length > 0 && lockedStops.length === 0) {
    lockedStops = consumed.stops
      .filter((s: any) => s && Number.isFinite(s.latitude) && Number.isFinite(s.longitude))
      .slice(0, MAX_INTERMEDIATE_STOPS)
      .map((s: any) => ({
        address: String(s.address || 'Stop').trim() || 'Stop',
        latitude: s.latitude,
        longitude: s.longitude
      }));
  }

  // Share a Ride: each booking's agreed fare is the disclosed share of the private fare for its route.
  // Everything downstream (commission, promotion, payment, receipt, refund) uses this one figure.
  const privateFareCents = lockedFareCents;
  let shareFareBp: number | null = null;
  if (rideProduct === 'SHARE') {
    shareFareBp = quotedShareFareBp ?? (await loadPricingConfig(now)).shareFareBp;
    lockedFareCents = shareFareCents(privateFareCents, shareFareBp);
    lockedFareZar = lockedFareCents / 100;
  }

  // Lock commission rate at trip creation (immutable — cannot be changed retrospectively).
  // Quoted trips use the demand level the server priced at confirmation.
  const rateType: CommissionRateType = fareProtected
    ? quotedCommissionRateType
    : input.commissionRateType ?? 'STANDARD';
  const { ratePercent, ruleId } = await getActiveCommissionRate(rateType, now);
  const commissionPreview = calculateCommission(lockedFareCents, ratePercent, rateType);
  let tripCategory =
    input.tripCategory === 'LOCAL' || input.tripCategory === 'CITY_TO_CITY'
      ? input.tripCategory
      : inferTripCategory(typeof lockedDistanceKm === 'number' ? lockedDistanceKm : null);
  if (rideProduct === 'CITY_TO_CITY') tripCategory = 'CITY_TO_CITY';

  const initialStatus = isScheduled ? 'SCHEDULED' : 'REQUESTED';
  const bookingReference = tripBookingReference(tripRef.id);

  const tripRecord: Record<string, unknown> = {
    passengerUid: input.passengerUid,
    status: initialStatus,
    bookingType,
    rideProduct,
    bookingReference,
    pickupLocation: {
      address: input.pickupLocation.address,
      latitude: input.pickupLocation.latitude,
      longitude: input.pickupLocation.longitude,
      ...(input.pickupLocation.pickupNotes ? { pickupNotes: input.pickupLocation.pickupNotes } : {})
    },
    destination: {
      address: input.destination.address,
      latitude: input.destination.latitude,
      longitude: input.destination.longitude
    },
    stops: lockedStops,
    passengerCount: lockedPassengerCount,
    tripCategory,
    fareEstimate: lockedFareZar,
    fareEstimateCents: lockedFareCents,
    initialFareCents: lockedFareCents,
    originalFareCents: lockedFareCents,
    promoDiscountCents: 0,
    passengerPayableCents: lockedFareCents,
    offerVersion: 1,
    editVersion: 0,
    fareProtected,
    ...(pricingSnapshot ? { pricingSnapshot } : {}),
    paymentMethod,
    paymentProvider,
    ...(cardPaymentMethodId ? { paymentMethodId: cardPaymentMethodId } : {}),
    ...(cardAuthReference ? { paymentAuthorizationReference: cardAuthReference } : {}),
    paymentBalanceCheckMode: paymentProvider === 'CARD' ? 'PROVIDER_AUTHORIZATION' : null,
    paymentSandbox: paymentMethod === 'ELECTRONIC' && !cardAuthReference,
    paymentSandboxNote:
      paymentMethod === 'ELECTRONIC' && !cardAuthReference
        ? 'Server-validated electronic rail'
        : null,
    paymentStatus,
    pinAttempts: 0,
    createdAt: now,
    updatedAt: now,
    fareBasis: lockedRouteEstimated ? 'ESTIMATED_NON_ROUTE' : 'ROUTE_BASED',
    currency: 'ZAR'
  };

  if (expiresAt != null) tripRecord.expiresAt = expiresAt;
  if (isScheduled && input.scheduledFor) {
    tripRecord.scheduledFor = input.scheduledFor;
    tripRecord.assignmentStatus = 'NONE';
    tripRecord.estimatedDurationMs = estimateDurationMs(
      typeof lockedDistanceKm === 'number' ? lockedDistanceKm : null
    );
    tripRecord.cancelPolicyCode = SCHEDULE_CANCEL_POLICY.code;
    tripRecord.cancelDisclosurePassenger = SCHEDULE_CANCEL_POLICY.passengerDisclosure;
  }
  if (lockedCategory) tripRecord.rideCategory = lockedCategory;
  if (typeof lockedDistanceKm === 'number') tripRecord.distanceKm = lockedDistanceKm;
  if (fareQuoteId) tripRecord.fareQuoteId = fareQuoteId;
  if (input.idempotencyKey) tripRecord.idempotencyKey = input.idempotencyKey;

  if (rideProduct === 'SHARE') {
    const seats = Math.max(1, Math.min(3, Math.floor(Number(input.seatsRequested || 1))));
    tripRecord.seatsRequested = seats;
    tripRecord.seatsAllocated = seats;
    tripRecord.shareStatus = 'SEEKING_MATCH';
    tripRecord.shareVehicleCapacity = 3;
    tripRecord.quietCabin = input.quietCabin === true;
    tripRecord.shareFareBp = shareFareBp;
    tripRecord.privateFareCents = privateFareCents;
    tripRecord.shareFareCents = lockedFareCents;
    tripRecord.shareSavingsCents = privateFareCents - lockedFareCents;
    tripRecord.shareFareEstimateZar = lockedFareCents / 100;
    tripRecord.privateFareEstimateZar = privateFareCents / 100;
    tripRecord.shareSavingsZar = (privateFareCents - lockedFareCents) / 100;
  }
  if (rideProduct === 'CITY_TO_CITY') {
    tripRecord.departureCity = String(input.departureCity || '').trim().slice(0, 80);
    tripRecord.destinationCity = String(input.destinationCity || '').trim().slice(0, 80);
    if (typeof input.luggageCount === 'number') tripRecord.luggageCount = input.luggageCount;
    if (input.luggageNotes) tripRecord.luggageNotes = String(input.luggageNotes).slice(0, 400);
    if (input.specialTravelInstructions) {
      tripRecord.specialTravelInstructions = String(input.specialTravelInstructions).slice(0, 400);
    }
  }
  if (input.recurringWeekly === true) tripRecord.recurringWeekly = true;

  const { normalizeTravellerBooking, travellerTripFields } = await import('./travellerBooking');
  const traveller = normalizeTravellerBooking({
    bookedForOther: input.bookedForOther,
    travellerName: input.travellerName,
    travellerPhone: input.travellerPhone,
  });
  Object.assign(tripRecord, travellerTripFields(traveller));

  if (input.promoCode && input.promoCode.trim()) {
    // An explicit code replaces automatic promotions (no stacking). A rejected code rejects the booking,
    // so the passenger never books believing a discount applies.
    try {
      const { reservePromoCodeForTrip } = await import('./promoCodeService');
      const ev = await reservePromoCodeForTrip({
        tripId: tripRef.id,
        passengerUid: input.passengerUid,
        code: input.promoCode,
        fareCents: lockedFareCents,
        categoryId: lockedCategory ?? null,
        rideProduct,
        pickup: input.pickupLocation,
        nowMs: now,
      });
      tripRecord.promoDiscountCents = ev.discountCents;
      tripRecord.passengerPayableCents = lockedFareCents - ev.discountCents;
      tripRecord.promoKind = 'PROMO_CODE';
      tripRecord.promoCode = ev.code;
      tripRecord.promoName = ev.promoName;
      tripRecord.promoFundingSource = ev.fundingSource;
      tripRecord.promoSponsorId = ev.sponsorId;
      tripRecord.promoSponsorName = ev.sponsorName;
    } catch (err) {
      if (fareQuoteId) await releaseFareQuote(fareQuoteId, tripRef.id).catch(() => {});
      throw err;
    }
  } else {
    // Automatic best discount: saved promo codes compete with growth offers (no stacking).
    let appliedSavedCode = false;
    try {
      const { loadAccountDiscountContext } = await import('./passengerPromotionsService');
      const { best } = await loadAccountDiscountContext({
        passengerUid: input.passengerUid,
        fareCents: lockedFareCents,
        categoryId: lockedCategory ?? null,
        rideProduct,
        pickup: input.pickupLocation,
        paymentMethod,
        paymentProvider,
        nowMs: now,
      });
      if (best?.source === 'SAVED_CODE' && best.code) {
        const { reservePromoCodeForTrip } = await import('./promoCodeService');
        const ev = await reservePromoCodeForTrip({
          tripId: tripRef.id,
          passengerUid: input.passengerUid,
          code: best.code,
          fareCents: lockedFareCents,
          categoryId: lockedCategory ?? null,
          rideProduct,
          pickup: input.pickupLocation,
          nowMs: now,
        });
        tripRecord.promoDiscountCents = ev.discountCents;
        tripRecord.passengerPayableCents = lockedFareCents - ev.discountCents;
        tripRecord.promoKind = 'PROMO_CODE';
        tripRecord.promoCode = ev.code;
        tripRecord.promoName = ev.promoName;
        tripRecord.promoFundingSource = ev.fundingSource;
        tripRecord.promoSponsorId = ev.sponsorId;
        tripRecord.promoSponsorName = ev.sponsorName;
        tripRecord.promoAutoApplied = true;
        appliedSavedCode = true;
      }
    } catch {
      appliedSavedCode = false;
    }
    if (!appliedSavedCode) {
      // Reserve eligible passenger promo (Welcome 50% card/cash, Referral 30%, Loyalty voucher)
      try {
        const { reservePassengerPromoForTrip } = await import('./growth/growthProgramService');
        const promo = await reservePassengerPromoForTrip({
          tripId: tripRef.id,
          passengerUid: input.passengerUid,
          originalFareCents: lockedFareCents,
          paymentMethod,
          paymentProvider,
        });
        tripRecord.originalFareCents = promo.originalFareCents;
        tripRecord.promoDiscountCents = promo.discountCents;
        tripRecord.passengerPayableCents = promo.finalFareCents;
        tripRecord.promoKind = promo.promoKind;
        tripRecord.promoFundingSource = promo.fundingSource;
        tripRecord.promoAutoApplied = promo.discountCents > 0;
      } catch {
        /* promo evaluation must never block core trip booking */
      }
    }
  }

  await tripRef.set(tripRecord);
  if (traveller.bookedForOther && traveller.travellerPhone) {
    await db.collection('trip_traveller_contacts').doc(tripRef.id).set({
      tripId: tripRef.id,
      passengerUid: input.passengerUid,
      travellerPhone: traveller.travellerPhone,
      createdAt: now,
    });
  }
  if (paymentMethod === 'TOKENS') {
    const payable = typeof tripRecord.passengerPayableCents === 'number' ? (tripRecord.passengerPayableCents as number) : 0;
    if (payable > 0) {
      try {
        // Atomic: rejects when free Elite Pay balance cannot cover the payable (no negative balances).
        await holdEliteFareForTrip({ uid: input.passengerUid, tripId: tripRef.id, amountCents: payable });
      } catch (err) {
        // Compensate: nothing else has been written for this trip yet, so remove it and free the quote / promos.
        await tripRef.delete().catch(() => {});
        await revokeTravellerContact(tripRef.id, 'ELITE_PAY_HOLD_FAILED');
        if (fareQuoteId) await releaseFareQuote(fareQuoteId, tripRef.id).catch(() => {});
        await import('./promoCodeService')
          .then((m) => m.releasePromoCodeReservation(tripRef.id, 'ELITE_PAY_HOLD_FAILED'))
          .catch(() => {});
        await import('./growth/growthProgramService')
          .then((m) => m.releasePassengerPromoOnCancel(tripRef.id))
          .catch(() => {});
        throw err;
      }
    }
  }
  await saveTripQuote({
    tripId: tripRef.id,
    rateType,
    ratePercent,
    ruleId,
    estimateCents: commissionPreview.commissionAmountCents,
    driverNetEstimateCents: commissionPreview.driverNetCents,
    fareEstimateCents: lockedFareCents,
    paymentMethod,
    paymentStatus,
    now,
  });
  await tripRef.collection('secure').doc('pin').set({
    pickupPin: pin,
    createdAt: now
  });

  let shareMeta: Record<string, unknown> | null = null;
  if (rideProduct === 'SHARE') {
    try {
      const { tryMatchShareTrip } = await import('./sharedRideService');
      shareMeta = await tryMatchShareTrip(tripRef.id);
    } catch {
      shareMeta = { shareStatus: 'SEEKING_MATCH' };
    }
  }

  // Passenger lifecycle + nearby driver offers — best-effort, non-blocking
  if (isScheduled) {
    // Schedule: confirm booking only. Matching / FINDING_DRIVER waits for activation.
    notifyScheduledBookingConfirmed(tripRef.id, input.passengerUid).catch(() => {});
  } else {
    notifyTripSubmitted(tripRef.id, input.passengerUid).catch(() => {});
    notifyFindingDriver(tripRef.id, input.passengerUid).catch(() => {});
    notifyTripRequested(tripRef.id, input.passengerUid, input.pickupLocation.address, {
      rideCategory: lockedCategory ?? null,
      pickupLatitude: input.pickupLocation.latitude,
      pickupLongitude: input.pickupLocation.longitude
    }).catch(() => {});
  }

  return {
    tripId: tripRef.id,
    status: initialStatus,
    pickupPin: isScheduled ? null : pin,
    isExisting: false,
    expiresAt,
    bookingType,
    rideProduct,
    bookingReference,
    scheduledFor: isScheduled ? input.scheduledFor ?? null : null,
    passengerCount: lockedPassengerCount,
    stopCount: lockedStops.length,
    tripCategory,
    ...(shareMeta || {})
  };
}

/** Promote due SCHEDULED trips to REQUESTED so matching can begin. */
export const SCHEDULED_ACTIVATION_LEAD_MS = 15 * 60 * 1000;

export async function activateDueScheduledTrips(
  now = Date.now(),
  options?: { passengerUid?: string }
): Promise<{
  activated: number;
  promotedLive: number;
  tripIds: string[];
}> {
  const windowStart = now - 60 * 60 * 1000;
  const windowEnd = now + SCHEDULED_ACTIVATION_LEAD_MS;
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];

  // Query only the due window (`now - 1h <= scheduledFor <= now + 15m`), paginated in batches
  // so old/stale emulator or historical SCHEDULED docs never starve current activations.
  try {
    let query = db
      .collection('trips')
      .where('status', '==', 'SCHEDULED')
      .where('scheduledFor', '>=', windowStart)
      .where('scheduledFor', '<=', windowEnd)
      .orderBy('scheduledFor', 'asc')
      .limit(200);
    while (docs.length < 1000) {
      const snap = await query.get();
      if (snap.empty) break;
      docs.push(...snap.docs);
      if (snap.size < 200) break;
      const last = snap.docs[snap.docs.length - 1];
      query = db
        .collection('trips')
        .where('status', '==', 'SCHEDULED')
        .where('scheduledFor', '>=', windowStart)
        .where('scheduledFor', '<=', windowEnd)
        .orderBy('scheduledFor', 'asc')
        .startAfter(last)
        .limit(200);
    }
  } catch {
    // Index-missing fallback: every SCHEDULED trip (the window filter is applied below); was an arbitrary 500.
    docs.push(...(await collectAll(db.collection('trips').where('status', '==', 'SCHEDULED'), { label: 'scheduled-activation-fallback', ceiling: 50_000 })));
  }

  const tripIds: string[] = [];
  let promotedLive = 0;

  for (const doc of docs) {
    const preview = doc.data();
    if (options?.passengerUid && preview.passengerUid !== options.passengerUid) continue;
    const scheduledForPreview = typeof preview.scheduledFor === 'number' ? preview.scheduledFor : null;
    if (scheduledForPreview == null) continue;
    if (scheduledForPreview > windowEnd || scheduledForPreview < windowStart) continue;

    // Atomic per-trip promotion so concurrent ticks/instances can never double-activate or re-notify.
    const outcome = await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(doc.ref);
      if (!freshSnap.exists) return null;
      const t = freshSnap.data()!;
      if (t.status !== 'SCHEDULED') return null;
      const scheduledFor = typeof t.scheduledFor === 'number' ? t.scheduledFor : null;
      if (scheduledFor == null || scheduledFor > windowEnd || scheduledFor < windowStart) return null;

      if (t.driverUid && (t.assignmentStatus === 'RESERVED' || t.assignmentStatus === 'CONFIRMED')) {
        tx.update(doc.ref, {
          status: 'ACCEPTED',
          assignmentStatus: 'LIVE',
          bookingType: t.bookingType === 'SCHEDULED' ? 'SCHEDULED' : (t.bookingType ?? 'SCHEDULED'),
          activatedAt: now,
          acceptedAt: typeof t.acceptedAt === 'number' ? t.acceptedAt : now,
          expiresAt: null,
          updatedAt: now,
        });
        return { kind: 'LIVE' as const, trip: t };
      }

      if (t.driverUid) return null;

      // Do NOT apply Ride Now REQUEST_TTL_MS here — scheduled activations stay open for matching.
      tx.update(doc.ref, {
        status: 'REQUESTED',
        bookingType: t.bookingType === 'SCHEDULED' ? 'SCHEDULED' : (t.bookingType ?? 'SCHEDULED'),
        activatedAt: now,
        expiresAt: null,
        updatedAt: now,
      });
      return { kind: 'REQUESTED' as const, trip: t };
    });

    if (!outcome) continue;

    tripIds.push(doc.id);
    const t = outcome.trip;
    if (outcome.kind === 'LIVE') {
      promotedLive += 1;
      notifyTripAccepted(doc.id, String(t.passengerUid ?? '')).catch(() => {});
      if (t.passengerUid) {
        notifyScheduledRideReminder(doc.id, String(t.passengerUid), 'about to start').catch(() => {});
      }
    } else {
      const pickupAddress = String(t.pickupLocation?.address ?? '');
      if (t.passengerUid) {
        notifyScheduledRideReminder(doc.id, String(t.passengerUid), 'being matched to a driver').catch(() => {});
      }
      notifyTripRequested(doc.id, String(t.passengerUid ?? ''), pickupAddress, {
        rideCategory: typeof t.rideCategory === 'string' ? t.rideCategory : null,
        pickupLatitude: Number(t.pickupLocation?.latitude),
        pickupLongitude: Number(t.pickupLocation?.longitude),
      }).catch(() => {});
    }
  }

  // Also promote REQUESTED + RESERVED once inside live lead (accept-while-REQUESTED path).
  // Exactly the reserved SCHEDULED bookings (was: any 200 REQUESTED rides, so on a busy platform a reserved booking
  // could sit behind 200 ordinary requests and never be promoted).
  const reqDocs = await collectAll(
    db.collection('trips').where('status', '==', 'REQUESTED').where('bookingType', '==', 'SCHEDULED'),
    { label: 'reserved-scheduled-promotion', ceiling: 50_000 }
  );
  for (const doc of reqDocs) {
    const preview = doc.data();
    if (options?.passengerUid && preview.passengerUid !== options.passengerUid) continue;
    if (preview.bookingType !== 'SCHEDULED') continue;
    if (!preview.driverUid) continue;
    if (preview.assignmentStatus !== 'RESERVED' && preview.assignmentStatus !== 'CONFIRMED') continue;
    if (isFutureScheduleReservation(preview, now)) continue;

    const promoted = await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(doc.ref);
      if (!freshSnap.exists) return null;
      const t = freshSnap.data()!;
      if (t.status !== 'REQUESTED' || t.bookingType !== 'SCHEDULED' || !t.driverUid) return null;
      if (t.assignmentStatus !== 'RESERVED' && t.assignmentStatus !== 'CONFIRMED') return null;
      if (isFutureScheduleReservation(t, now)) return null;
      tx.update(doc.ref, {
        status: 'ACCEPTED',
        assignmentStatus: 'LIVE',
        acceptedAt: typeof t.acceptedAt === 'number' ? t.acceptedAt : now,
        activatedAt: now,
        expiresAt: null,
        updatedAt: now,
      });
      return t;
    });
    if (promoted) {
      if (!tripIds.includes(doc.id)) tripIds.push(doc.id);
      promotedLive += 1;
      notifyTripAccepted(doc.id, String(promoted.passengerUid ?? '')).catch(() => {});
    }
  }

  return { activated: tripIds.length, promotedLive, tripIds };
}

/**
 * `expected` carries the fare / offer version the driver was shown. If the passenger changed the offer
 * since, acceptance is refused so a driver never accepts an amount they did not see.
 */
export async function acceptTripRequest(
  tripId: string,
  driverUid: string,
  expected?: { fareCents?: number; offerVersion?: number }
) {
  await assertApprovedOnlineDriver(driverUid);

  const preSnap = await db.collection('trips').doc(tripId).get();
  if (!preSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const pre = preSnap.data()!;
  // Soft idempotency: same driver already assigned — return current state (no re-notify).
  {
    const { softAcceptIfAlreadyAssigned } = await import('./tripTransitionIdempotency');
    const replay = softAcceptIfAlreadyAssigned(tripId, driverUid, pre);
    if (replay) return replay;
  }
  const durationMs =
    typeof pre.estimatedDurationMs === 'number' && pre.estimatedDurationMs > 0
      ? pre.estimatedDurationMs
      : estimateDurationMs(typeof pre.distanceKm === 'number' ? pre.distanceKm : null);

  const conflict = await driverHasConflictingTrip(driverUid, tripId, {
    tripId,
    scheduledFor: typeof pre.scheduledFor === 'number' ? pre.scheduledFor : null,
    scheduleWindowStartMs:
      typeof pre.scheduleWindowStartMs === 'number' ? pre.scheduleWindowStartMs : null,
    scheduleWindowEndMs: typeof pre.scheduleWindowEndMs === 'number' ? pre.scheduleWindowEndMs : null,
    estimatedDurationMs: durationMs,
    distanceKm: typeof pre.distanceKm === 'number' ? pre.distanceKm : null,
    createdAt: typeof pre.createdAt === 'number' ? pre.createdAt : null,
  });
  if (conflict.conflict) {
    const msg =
      conflict.reason === 'SCHEDULE_OVERLAP'
        ? 'FAILED_PRECONDITION: This booking overlaps another reserved journey on your schedule.'
        : 'FAILED_PRECONDITION: Driver already has an active live trip.';
    throw Object.assign(new Error(msg), {
      status: 409,
      code: conflict.reason || 'DRIVER_CONFLICT',
      conflictingTripId: conflict.conflictingTripId,
    });
  }

  // Per-driver offer window (DRIVER_OFFER_TTL_MS / offerExpiresAt) — independent of trip REQUEST TTL.
  const offerSnap = await db.collection('driverOfferEvents').doc(offerEventId(driverUid, tripId)).get();
  if (offerSnap.exists) {
    const offer = offerSnap.data()!;
    const offerExpiresAt =
      typeof offer.offerExpiresAt === 'number' ? offer.offerExpiresAt : null;
    if (offerExpiresAt != null && Date.now() >= offerExpiresAt) {
      await upsertOfferEvent({
        driverUid,
        tripId,
        outcome: 'EXPIRED',
        fairOpportunity: false,
        meta: { offerExpiresAt }
      }).catch(() => {});
      throw new Error('FAILED_PRECONDITION: This offer has expired.');
    }
  }

  try {
    return await db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await transaction.get(tripRef);
    if (!tripSnap.exists) {
      throw new Error('NOT_FOUND: Trip not found.');
    }
    const data = tripSnap.data()!;

    if (isTripExpired(data)) {
      transaction.update(tripRef, {
        status: 'EXPIRED',
        updatedAt: Date.now()
      });
      throw new Error('FAILED_PRECONDITION: Trip request has expired.');
    }

    {
      const { softAcceptIfAlreadyAssigned } = await import('./tripTransitionIdempotency');
      const replay = softAcceptIfAlreadyAssigned(tripId, driverUid, data);
      if (replay) return replay;
    }
    const openStatuses = ['REQUESTED', 'SCHEDULED'];
    if (!openStatuses.includes(String(data.status)) || (data.driverUid != null && data.driverUid !== '')) {
      throw new Error('FAILED_PRECONDITION: Trip is no longer available. It may have been accepted by another driver.');
    }
    const currentOfferVersion = typeof data.offerVersion === 'number' ? data.offerVersion : 1;
    if (
      (typeof expected?.fareCents === 'number' && expected.fareCents !== Number(data.fareEstimateCents)) ||
      (typeof expected?.offerVersion === 'number' && expected.offerVersion !== currentOfferVersion)
    ) {
      throw Object.assign(
        new Error(
          `FAILED_PRECONDITION: The passenger changed this offer to R${(Number(data.fareEstimateCents) / 100).toFixed(2)}. Review the new amount before accepting.`
        ),
        {
          status: 409,
          code: 'OFFER_CHANGED',
          details: { currentFareCents: Number(data.fareEstimateCents), currentOfferVersion },
        }
      );
    }

    const [driverSnap, companySnap] = await Promise.all([
      transaction.get(db.collection('users').doc(driverUid)),
      transaction.get(db.collection('company_trip_financials').doc(tripId)),
    ]);
    const category = categoryEligibility(driverSnap.data(), data.rideCategory);
    if (!category.eligible) {
      throw Object.assign(new Error(`PERMISSION_DENIED: ${category.message}`), {
        status: 403,
        code: category.code,
        reasons: [{ code: category.reason, requirement: 'CATEGORY', status: 'NOT_ELIGIBLE', message: category.message }],
      });
    }

    const now = Date.now();
    const reserveFuture = isFutureScheduleReservation(data, now);
    const estDuration =
      typeof data.estimatedDurationMs === 'number' && data.estimatedDurationMs > 0
        ? data.estimatedDurationMs
        : estimateDurationMs(typeof data.distanceKm === 'number' ? data.distanceKm : null);

    // Share: never silently convert to SOLO / private pricing without passenger consent.
    const shareUpdate: Record<string, unknown> = {};
    if (data.rideProduct === 'SHARE' && data.shareStatus === 'SEEKING_MATCH') {
      if (data.soloConsentAt) {
        shareUpdate.shareStatus = 'SOLO';
        shareUpdate.shareNote =
          'Passenger consented to continue as a private shared-fare booking (no co-passenger matched).';
      } else {
        shareUpdate.shareNote =
          'Still seeking co-passengers. Driver reserved — SOLO/private conversion requires passenger consent.';
      }
    }

    const acceptedLock = lockAcceptedFinancialsInTx(transaction, {
      tripId,
      trip: data,
      company: companySnap.exists ? companySnap.data()! : null,
      driverUid,
      nowMs: now,
    });

    if (reserveFuture) {
      transaction.update(tripRef, {
        ...acceptedLock,
        driverUid,
        // Keep SCHEDULED (or REQUESTED if already activated but still outside live lead — rare).
        status: data.status === 'REQUESTED' ? 'REQUESTED' : 'SCHEDULED',
        assignmentStatus: 'RESERVED',
        reservedAt: now,
        estimatedDurationMs: estDuration,
        updatedAt: now,
        ...shareUpdate,
      });
      return {
        success: true,
        status: data.status === 'REQUESTED' ? 'REQUESTED' : 'SCHEDULED',
        assignmentStatus: 'RESERVED',
        tripId,
        passengerUid: data.passengerUid,
        liveDispatch: false,
      };
    }

    transaction.update(tripRef, {
      ...acceptedLock,
      driverUid,
      status: 'ACCEPTED',
      assignmentStatus: 'LIVE',
      acceptedAt: now,
      reservedAt: typeof data.reservedAt === 'number' ? data.reservedAt : now,
      estimatedDurationMs: estDuration,
      updatedAt: now,
      ...LEGACY_PIN_FIELDS_SCRUB,
      ...shareUpdate
    });

    return {
      success: true,
      status: 'ACCEPTED',
      assignmentStatus: 'LIVE',
      tripId,
      passengerUid: data.passengerUid,
      liveDispatch: true,
    };
  }).then(async (result) => {
    if ((result as { replayed?: boolean }).replayed) {
      return result; // Soft retry — no duplicate notifications or offer events.
    }
    let driverName: string | null = null;
    try {
      const dSnap = await db.collection('users').doc(driverUid).get();
      const d = dSnap.exists ? dSnap.data()! : {};
      driverName = (d.fullName || d.displayName || null) as string | null;
    } catch {
      driverName = null;
    }
    notifyTripAccepted(
      tripId,
      result.passengerUid as string,
      driverName,
      { scheduledReservation: !result.liveDispatch }
    ).catch(() => {});
    upsertOfferEvent({
      driverUid,
      tripId,
      outcome: result.liveDispatch ? 'ACCEPTED' : 'RESERVED',
      fairOpportunity: true,
    }).catch(() => {});
    // Best-effort: immediately close stale offer alerts for other previously notified drivers.
    try {
      const t = (await db.collection('trips').doc(tripId).get()).data();
      const notified = Array.isArray(t?.notifiedDriverUids) ? (t?.notifiedDriverUids as string[]) : [];
      const targets = notified.filter((uid) => uid && uid !== driverUid);
      await Promise.all(
        targets.map((uid) =>
          notifyTripRequestClosedForDriver(tripId, String(uid), 'accepted').catch(() => {})
        )
      );
    } catch {
      /* never block accept */
    }
    return result;
    });
  } catch (err) {
    const message = String((err as Error)?.message || '');
    if (message.includes('Trip request has expired')) {
      await revokeTravellerContact(tripId, 'ACCEPT_EXPIRED');
    }
    throw err;
  }
}

export async function markDriverArrived(
  tripId: string,
  driverUid: string,
  options: { reportUnverified?: boolean } = {}
) {
  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await transaction.get(tripRef);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = tripSnap.data()!;
    if (data.driverUid !== driverUid) {
      throw new Error('PERMISSION_DENIED: Only the assigned driver can mark arrival.');
    }
    {
      const { softArriveIfAlreadyArrived } = await import('./tripTransitionIdempotency');
      const replay = softArriveIfAlreadyArrived(tripId, driverUid, data);
      if (replay) return replay;
    }
    // Reserved future bookings must be promoted to live ACCEPTED before Arrive.
    if (data.status === 'SCHEDULED' || data.assignmentStatus === 'RESERVED') {
      throw Object.assign(
        new Error(
          'FAILED_PRECONDITION: This journey is still a future reservation. Arrive is only available in the live dispatch window.'
        ),
        { status: 409, code: 'NOT_LIVE_YET' }
      );
    }
    if (data.status !== 'ACCEPTED') {
      throw new Error(`FAILED_PRECONDITION: Trip must be ACCEPTED to mark arrival (current: ${data.status}).`);
    }
    const arriveGate = canMarkArrivedForSchedule(data, Date.now());
    if (!arriveGate.ok) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: ${arriveGate.message}`), {
        status: 409,
        code: arriveGate.code || 'TOO_EARLY_TO_ARRIVE',
        earliestArriveAt: arriveGate.earliestArriveAt,
      });
    }
    const now = Date.now();
    const verification = evaluateArrival(data, now);
    const reviewRef = db.collection('tripArrivalReviews').doc(tripId);

    if (verification.verified) {
      transaction.update(tripRef, {
        status: 'ARRIVED',
        assignmentStatus: 'LIVE',
        arrivedAt: now,
        updatedAt: now,
        arrivalState: 'GPS_VERIFIED',
        arrivalVerification: arrivalVerificationRecord('GPS', verification, now),
        ...waitingFieldsOnArrive(now),
      });
      if (data.arrivalState === 'ARRIVED_GPS_UNVERIFIED') {
        transaction.set(
          reviewRef,
          { status: 'RESOLVED_GPS_VERIFIED', resolvedAt: now, updatedAt: now },
          { merge: true }
        );
      }
      return {
        success: true,
        status: 'ARRIVED',
        arrivalState: 'GPS_VERIFIED',
        tripId,
        passengerUid: data.passengerUid,
        arrivedAt: now,
        waitingComplimentaryMs: WAITING_COMPLIMENTARY_MS,
        waitingRateCentsPerMin: WAITING_RATE_CENTS_PER_MIN,
        verification,
      };
    }

    if (!options.reportUnverified) {
      throw arrivalNotVerifiedError(verification);
    }

    {
      const { canReportUnverifiedArrival } = await import('./arrivalVerification');
      const gate = canReportUnverifiedArrival(verification);
      if (!gate.ok) {
        throw Object.assign(new Error(`FAILED_PRECONDITION: ${gate.message}`), {
          status: 409,
          code: gate.code || 'TOO_FAR_FOR_MANUAL_ARRIVAL',
          details: { verification },
        });
      }
    }

    // Unverified claim: status stays ACCEPTED, no arrivedAt, no waiting clock.
    if (data.arrivalState === 'ARRIVED_GPS_UNVERIFIED') {
      return {
        success: true,
        replayed: true,
        status: String(data.status),
        arrivalState: 'ARRIVED_GPS_UNVERIFIED',
        tripId,
        passengerUid: data.passengerUid,
        verification,
        note: 'Unverified arrival already reported — awaiting GPS or passenger confirmation.',
      };
    }
    const claim = {
      claimedAt: now,
      driverUid,
      reason: verification.reason,
      gpsAvailable: verification.gpsAvailable,
      distanceMeters: verification.distanceMeters,
      accuracyMeters: verification.accuracyMeters,
      locationAgeMs: verification.locationAgeMs,
    };
    transaction.update(tripRef, {
      arrivalState: 'ARRIVED_GPS_UNVERIFIED',
      arrivalClaim: claim,
      arrivalReviewRequired: true,
      updatedAt: now,
    });
    transaction.set(reviewRef, {
      tripId,
      passengerUid: data.passengerUid ?? null,
      ...claim,
      message: verification.message,
      status: 'OPEN',
      createdAt: now,
      updatedAt: now,
    });
    return {
      success: true,
      status: 'ACCEPTED',
      arrivalState: 'ARRIVED_GPS_UNVERIFIED',
      tripId,
      passengerUid: data.passengerUid,
      verification,
    };
  }).then((result) => {
    const r = result as { replayed?: boolean; arrivalState?: string; passengerUid?: string };
    if (!r.replayed && r.passengerUid) {
      if (r.arrivalState === 'ARRIVED_GPS_UNVERIFIED') {
        notifyDriverArrivalUnverified(tripId, r.passengerUid).catch(() => {});
      } else {
        notifyDriverArrived(tripId, r.passengerUid).catch(() => {});
      }
    }
    return result;
  });
}

function arrivalVerificationRecord(
  method: 'GPS' | 'PASSENGER_CONFIRMATION' | 'PIN' | 'QR',
  evaluation: ArrivalEvaluation | null,
  now: number
) {
  return {
    method,
    verifiedAt: now,
    distanceMeters: evaluation?.distanceMeters ?? null,
    accuracyMeters: evaluation?.accuracyMeters ?? null,
    locationAgeMs: evaluation?.locationAgeMs ?? null,
    radiusMeters: evaluation?.radiusMeters ?? null,
  };
}

/**
 * Passenger confirms they can see their driver after an unverified arrival claim.
 * Establishes verified arrival (status ARRIVED) and starts the waiting clock from now —
 * never from the earlier unverified claim time.
 */
export async function confirmDriverArrivalByPassenger(tripId: string, passengerUid: string) {
  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await transaction.get(tripRef);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = tripSnap.data()!;
    if (data.passengerUid !== passengerUid) {
      throw new Error('PERMISSION_DENIED: Only the trip passenger can confirm driver arrival.');
    }
    const status = String(data.status || '');
    if (status === 'ARRIVED' || status === 'IN_PROGRESS' || status === 'COMPLETED') {
      return {
        success: true,
        replayed: true,
        status,
        arrivalState: data.arrivalState ?? null,
        tripId,
        note: 'Arrival already established — returning current trip state.',
      };
    }
    if (status !== 'ACCEPTED' || data.arrivalState !== 'ARRIVED_GPS_UNVERIFIED') {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Your driver has not reported arrival yet.'),
        { status: 409, code: 'NO_ARRIVAL_CLAIM' }
      );
    }
    const now = Date.now();
    transaction.update(tripRef, {
      status: 'ARRIVED',
      assignmentStatus: 'LIVE',
      arrivedAt: now,
      updatedAt: now,
      arrivalState: 'PASSENGER_CONFIRMED',
      arrivalVerification: arrivalVerificationRecord('PASSENGER_CONFIRMATION', null, now),
      ...waitingFieldsOnArrive(now),
    });
    transaction.set(
      db.collection('tripArrivalReviews').doc(tripId),
      { status: 'RESOLVED_PASSENGER_CONFIRMED', resolvedAt: now, updatedAt: now },
      { merge: true }
    );
    return {
      success: true,
      status: 'ARRIVED',
      arrivalState: 'PASSENGER_CONFIRMED',
      tripId,
      arrivedAt: now,
      waitingComplimentaryMs: WAITING_COMPLIMENTARY_MS,
      waitingRateCentsPerMin: WAITING_RATE_CENTS_PER_MIN,
    };
  });
}

export type PickupVerificationMethod = 'PIN' | 'QR';

/**
 * The ONE server-authoritative "pickup verified" commit. Both the 4-digit PIN and the QR
 * credential finish here, so either method produces the identical boarding result
 * (ACCEPTED/ARRIVED -> IN_PROGRESS). It never touches payment or cash state: boarding is not payment.
 *
 * Caller must already have authenticated the credential and checked driver + status inside `transaction`.
 * `pinVerifiedAt` keeps its historical meaning ("pickup proof time") because waiting-time billing reads it.
 * `arrivalState` stays 'PIN_VERIFIED' for QR too so existing Android/Web clients keep working;
 * `pickupVerificationMethod` records which credential was actually used.
 */
export function commitPickupVerified(
  transaction: FirebaseFirestore.Transaction,
  tripId: string,
  tripRef: FirebaseFirestore.DocumentReference,
  data: FirebaseFirestore.DocumentData,
  method: PickupVerificationMethod,
  now: number
) {
  const waitingPause = waitingFieldsOnPause(data, now) ?? {};
  // Starting straight from ACCEPTED: the pickup proof is the arrival proof; no waiting was ever billable.
  const proofEstablishesArrival =
    data.status === 'ACCEPTED'
      ? {
          arrivalState: 'PIN_VERIFIED',
          arrivalVerification: arrivalVerificationRecord(method, null, now),
        }
      : {};
  transaction.update(tripRef, {
    status: 'IN_PROGRESS',
    pinVerifiedAt: now,
    pickupVerifiedAt: now,
    pickupVerificationMethod: method,
    startedAt: now,
    updatedAt: now,
    pinAttempts: 0,
    qrAttempts: 0,
    ...LEGACY_PIN_FIELDS_SCRUB,
    ...waitingPause,
    ...proofEstablishesArrival,
  });
  if (data.arrivalState === 'ARRIVED_GPS_UNVERIFIED') {
    transaction.set(
      db.collection('tripArrivalReviews').doc(tripId),
      { status: 'RESOLVED_PIN_VERIFIED', resolvedAt: now, updatedAt: now },
      { merge: true }
    );
  }

  const waitingSnap = waitingSnapshotFromTrip(
    { ...data, ...waitingPause, status: 'IN_PROGRESS', startedAt: now, pinVerifiedAt: now },
    now
  );

  return {
    success: true,
    status: 'IN_PROGRESS',
    tripId,
    passengerUid: data.passengerUid,
    verificationMethod: method,
    waitingBillableMs: waitingSnap.waitingBillableMs,
    waitingChargesCents: waitingSnap.waitingChargesCents,
  };
}

export async function verifyPickupPinTrusted(tripId: string, driverUid: string, pin: string) {
  const trimmedPin = pin.trim();
  if (!/^\d{4}$/.test(trimmedPin)) {
    throw new Error('INVALID_ARGUMENT: Pickup PIN must be a 4-digit code.');
  }

  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const pinRef = tripRef.collection('secure').doc('pin');
    const [tripSnap, pinSnap] = await Promise.all([transaction.get(tripRef), transaction.get(pinRef)]);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = tripSnap.data()!;

    if (data.driverUid !== driverUid) {
      throw new Error('PERMISSION_DENIED: Only the assigned driver can verify the pickup PIN.');
    }
    {
      const { softStartIfAlreadyInProgress } = await import('./tripTransitionIdempotency');
      const replay = softStartIfAlreadyInProgress(tripId, driverUid, data);
      if (replay) return replay;
    }
    if (data.status !== 'ACCEPTED' && data.status !== 'ARRIVED') {
      throw new Error(`FAILED_PRECONDITION: Trip status must be ACCEPTED or ARRIVED (current: ${data.status}).`);
    }

    const attempts = typeof data.pinAttempts === 'number' ? data.pinAttempts : 0;
    if (attempts >= MAX_PIN_ATTEMPTS) {
      throw new Error('FAILED_PRECONDITION: Too many invalid PIN attempts. Contact support.');
    }

    const securePin = pinSnap.exists ? (pinSnap.data()?.pickupPin as string | undefined) : undefined;
    if (!pickupPinMatches(trimmedPin, securePin, data)) {
      // Returned, not thrown: a throw would roll back the attempt counter.
      transaction.update(tripRef, {
        pinAttempts: attempts + 1,
        updatedAt: Date.now()
      });
      return { wrongPin: true as const, attemptsRemaining: Math.max(0, MAX_PIN_ATTEMPTS - attempts - 1) };
    }

    return commitPickupVerified(transaction, tripId, tripRef, data, 'PIN', Date.now());
  }).then((result) => {
    if ('wrongPin' in result) {
      throw new Error(
        (result.attemptsRemaining ?? 0) > 0
          ? `INVALID_ARGUMENT: Incorrect pickup PIN. ${result.attemptsRemaining} attempt(s) left.`
          : 'FAILED_PRECONDITION: Too many invalid PIN attempts. Contact support.'
      );
    }
    if (!(result as { replayed?: boolean }).replayed && result.passengerUid) {
      notifyTripStarted(tripId, result.passengerUid as string).catch(() => {});
    }
    return result;
  });
}

export async function completeTripTrusted(tripId: string, driverUid: string) {
  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await transaction.get(tripRef);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = tripSnap.data()!;
    if (data.driverUid !== driverUid) {
      throw new Error('PERMISSION_DENIED: Only the assigned driver can complete the trip.');
    }
    {
      const { softCompleteIfAlreadyCompleted } = await import('./tripTransitionIdempotency');
      const replay = softCompleteIfAlreadyCompleted(tripId, driverUid, data);
      if (replay) return replay;
    }
    if (data.status !== 'IN_PROGRESS') {
      throw new Error(`FAILED_PRECONDITION: Trip must be IN_PROGRESS to complete (current: ${data.status}).`);
    }
    if (data.finalFare != null) {
      throw new Error('FAILED_PRECONDITION: Trip already completed.');
    }

    const baseFareZar = typeof data.fareEstimate === 'number' ? data.fareEstimate : 0;
    // Share bookings made before the share fare became the agreed fare still settle at the disclosed share fare.
    const legacyShareCents =
      data.rideProduct === 'SHARE' && !Number.isInteger(data.shareFareBp) && typeof data.shareFareEstimateZar === 'number'
        ? fareToCents(data.shareFareEstimateZar)
        : null;
    const baseFareCents: number = legacyShareCents ?? (typeof data.fareEstimateCents === 'number'
      ? data.fareEstimateCents
      : fareToCents(baseFareZar));
    const now = Date.now();
    // Prefer amounts frozen at PIN/cancel; never recompute into a second charge.
    const waiting = resolveWaitingForCompletion(data, now);
    const waitingChargesCents = waiting.waitingChargesCents;
    const finalFareCents = baseFareCents + waitingChargesCents;
    const finalFare = finalFareCents / 100;
    const quoted = await getLockedCommissionRate(tripId);
    const lockedRateType: CommissionRateType = quoted?.rateType
      ?? (data.commissionRateType as CommissionRateType)
      ?? 'STANDARD';
    const lockedRatePercent: number = quoted?.ratePercent
      ?? (typeof data.commissionRatePercent === 'number' ? data.commissionRatePercent : 10);
    const tripPaymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS' =
      (data.paymentMethod as 'CASH' | 'ELECTRONIC' | 'TOKENS') ?? 'CASH';

    const settlement = computeTripFinancials({
      agreedFareCents: baseFareCents,
      waitingChargesCents,
      promoDiscountCents: typeof data.promoDiscountCents === 'number' ? data.promoDiscountCents : 0,
      promoFundingSource: data.promoFundingSource ?? null,
      promoSponsorId: data.promoSponsorId ?? null,
      commissionRatePercent: lockedRatePercent,
      commissionRateType: lockedRateType,
      paymentMethod: ridePaymentMethodOf(data),
    });
    // Elite Pay: capture the booking hold in this same transaction (all reads here, writes below).
    const eliteCapture =
      tripPaymentMethod === 'TOKENS' && settlement.passengerPayableCents > 0
        ? await prepareEliteCaptureInTx(transaction, {
            uid: String(data.passengerUid),
            tripId,
            finalCents: settlement.passengerPayableCents,
          })
        : null;
    const passengerPaymentStatus =
      tripPaymentMethod === 'TOKENS'
        ? eliteCapture && eliteCapture.shortfallCents > 0
          ? 'TOKEN_SHORTFALL'
          : 'PAID'
        : 'UNPAID';
    const commission = {
      ...calculateCommission(finalFareCents, lockedRatePercent, lockedRateType),
      commissionAmountCents: settlement.commissionCents,
      driverNetCents: settlement.driverNetCents,
    };
    const pauseAt =
      typeof data.waitingEndedAt === 'number'
        ? data.waitingEndedAt
        : typeof data.startedAt === 'number'
          ? data.startedAt
          : now;
    const waitingPersist = waitingFieldsOnPause(data, pauseAt) ?? {
      waitingComplimentaryMs: waiting.waitingComplimentaryMs,
      waitingRateCentsPerMin: waiting.waitingRateCentsPerMin,
      waitingBillableMs: waiting.waitingBillableMs,
      waitingChargesCents,
      waitingStartedAt: waiting.waitingStartedAt,
      waitingEndedAt: waiting.waitingEndedAt ?? pauseAt,
      waitingFinalized: true,
    };

    transaction.update(tripRef, {
      status: 'COMPLETED',
      finalFare,
      finalFareCents,
      ...waitingPersist,
      waitingChargesCents,
      waitingIncludedInFinalFare: true,
      ...tripCompanyFieldDeletes(),
      completedAt: now,
      updatedAt: now,
      // Stop live passenger tracking — location is only for active trips.
      driverLocation: FieldValue.delete(),
      paymentStatus: passengerPaymentStatus,
      ...(eliteCapture
        ? {
            elitePayCapturedCents: eliteCapture.consumedCents,
            elitePayReleasedCents: eliteCapture.releasedCents,
            elitePayShortfallCents: eliteCapture.shortfallCents,
          }
        : {}),
      financialProcessingStatus: 'PENDING',
      electronicSettlementStatus: tripPaymentMethod === 'ELECTRONIC' ? 'PENDING' : 'N_A',
      receipt: {
        currency: 'ZAR',
        tripNumber: tripId,
        estimatedFare: data.fareEstimate ?? baseFareZar,
        baseFareCents,
        originalFareCents: baseFareCents,
        promoDiscountCents: settlement.promoDiscountCents,
        passengerPayableCents: settlement.passengerPayableCents,
        promoKind: data.promoKind ?? null,
        promoCode: data.promoCode ?? null,
        promoName: data.promoName ?? null,
        promoFundedBy: settlement.promoFunder,
        ...(data.rideProduct === 'SHARE'
          ? {
              shareFareBp: Number.isInteger(data.shareFareBp) ? data.shareFareBp : null,
              privateFareCents: Number.isInteger(data.privateFareCents) ? data.privateFareCents : null,
            }
          : {}),
        finalFare,
        finalFareCents,
        tipCents: typeof data.tipCents === 'number' ? data.tipCents : 0,
        additionalCharges: waitingChargesCents / 100,
        waitingCharges: waitingChargesCents / 100,
        waitingChargesCents,
        waitingBillableMs: waiting.waitingBillableMs,
        paymentMethod: tripPaymentMethod,
        paymentProvider: data.paymentProvider ?? null,
        paymentStatus: passengerPaymentStatus,
        distanceKm: typeof data.distanceKm === 'number' ? data.distanceKm : null,
        pickupAddress: data.pickupLocation?.address ?? null,
        destinationAddress: data.destination?.address ?? null,
        stops: Array.isArray(data.stops) ? data.stops : [],
        completedAt: now,
        note: 'Fare finalised including waiting (if any). Company commission is stored outside this trip document.'
      }
    });
    transaction.set(
      db.collection('company_trip_financials').doc(tripId),
      finalCompanyFinancialPayload({
        tripId,
        driverUid,
        grossFareCents: finalFareCents,
        commissionAmountCents: commission.commissionAmountCents,
        driverNetCents: commission.driverNetCents,
        rateType: lockedRateType,
        ratePercent: lockedRatePercent,
        paymentMethod: tripPaymentMethod,
        tipsCents: typeof data.tipCents === 'number' ? data.tipCents : 0,
        now,
        settlement,
      }),
      { merge: true }
    );
    for (const line of tripLedgerLines(settlement, { passengerUid: data.passengerUid ?? null, driverUid })) {
      transaction.create(db.collection(PLATFORM_FINANCIAL_LEDGER).doc(`${tripId}_${line.category}`), {
        ...line,
        tripId,
        source: 'TRIP_COMPLETION',
        currency: 'ZAR',
        createdAt: now,
      });
    }

    eliteCapture?.apply();

    return {
      success: true, status: 'COMPLETED', tripId, finalFare, finalFareCents,
      waitingChargesCents,
      waitingBillableMs: waiting.waitingBillableMs,
      commissionAmountCents: commission.commissionAmountCents,
      driverNetCents: commission.driverNetCents,
      currency: 'ZAR',
      passengerUid: data.passengerUid,
      driverUid,
      commission,
      tripPaymentMethod,
      paymentProvider: (data.paymentProvider as 'CARD' | 'PAYSHAP' | null) ?? null,
      serviceArea: (data.pickupLocation?.address as string | null) ?? null,
    };
  }).then(async (result) => {
    if ((result as { replayed?: boolean }).replayed) {
      await revokeTravellerContact(tripId, 'COMPLETE_REPLAY');
      return result; // Soft retry — ledger / rewards / notifications already applied.
    }
    const completed = result as {
      passengerUid: string;
      driverUid: string;
      finalFare: number;
      finalFareCents: number;
      commissionAmountCents: number;
      driverNetCents: number;
      tripPaymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS';
      commission: { commissionRateType: string };
    };
    await revokeTravellerContact(tripId, 'TRIP_COMPLETED');
    notifyTripCompleted(
      tripId,
      completed.passengerUid,
      completed.finalFare,
      completed.driverUid
    ).catch(() => {});
    import('./elitePay/elitePayNotifications')
      .then(({ notifyRidePaymentOutcome }) => notifyRidePaymentOutcome(tripId))
      .catch((err) => console.warn('[Payments] ride payment notification failed', tripId, (err as Error)?.message));
    // Elite Rewards — idempotent points ledger (no cash value until redemption partner).
    awardTripCompletionPoints(
      completed.passengerUid,
      tripId,
      completed.finalFareCents
    ).catch(() => {});

    // Persist durable financial event first (survives API restart), then attempt ledger write.
    // Trip status remains COMPLETED even if ledger write fails — reconciliation retries.
    try {
      const event = await enqueueTripFinancialEvent({
        tripId,
        driverUid: completed.driverUid,
        paymentMethod: completed.tripPaymentMethod,
        grossFareCents: completed.finalFareCents,
        commissionAmountCents: completed.commissionAmountCents,
        driverNetCents: completed.driverNetCents,
        tipsCents: 0,
        commissionRateType: completed.commission.commissionRateType,
      });
      const processed = await processTripFinancialEvent(event.eventId);
      await db.collection('trips').doc(tripId).set(
        {
          financialProcessingStatus: processed.status,
          financialProcessedAt: Date.now(),
        },
        { merge: true }
      );
    } catch (err) {
      console.error(`[Financial] Failed to enqueue/process ledger for trip ${tripId}:`, err);
      await db.collection('trips').doc(tripId).set(
        { financialProcessingStatus: 'FAILED', financialLastError: String(err) },
        { merge: true }
      ).catch(() => {});
    }

    // Campaign progress (idempotent per campaign+trip) — never auto-pays rewards
    try {
      await recordCampaignProgressOnTripCompletion({
        driverUid: completed.driverUid,
        tripId,
        completedAt: Date.now(),
      });
    } catch (err) {
      console.error(`[Campaign] Progress update failed for trip ${tripId}:`, err);
    }

    // Referral eligibility re-check for this driver (if they were referred) — never auto-pays
    evaluateReferralEligibility(completed.driverUid).catch(() => {});

    // Growth, Rewards, Loyalty & Month-End Driver Care processing (idempotent per trip)
    try {
      const {
        finalizePassengerPromoAndLoyaltyOnComplete,
        processDriverTripGrowthOnComplete,
        processPassengerReferralMilestone,
      } = await import('./growth/growthProgramService');
      const provider = (completed as any).paymentProvider ?? null;
      await finalizePassengerPromoAndLoyaltyOnComplete({
        tripId,
        passengerUid: completed.passengerUid,
        driverUid: completed.driverUid,
        finalFareCents: completed.finalFareCents,
        paymentMethod: completed.tripPaymentMethod,
        paymentProvider: provider,
      });
      await processPassengerReferralMilestone({
        tripId,
        passengerUid: completed.passengerUid,
        finalFareCents: completed.finalFareCents,
        paymentMethod: completed.tripPaymentMethod,
        paymentProvider: provider,
        trip: completed as any,
      });
      let driverNetCents: number | null = null;
      try {
        const fin = (await db.collection('company_trip_financials').doc(tripId).get()).data();
        if (typeof fin?.driverNetCents === 'number') driverNetCents = fin.driverNetCents;
      } catch {
        /* optional — growth falls back to estimated DRIVER_NET */
      }
      await processDriverTripGrowthOnComplete({
        tripId,
        driverUid: completed.driverUid,
        finalFareCents: completed.finalFareCents,
        driverNetCents,
        paymentMethod: completed.tripPaymentMethod,
        paymentProvider: provider,
        serviceArea: (completed as any).serviceArea ?? null,
      });
    } catch (err) {
      console.error(`[Growth] Post-completion growth hook failed for trip ${tripId}:`, err);
    }

    // Promo code: mark the redemption used. On cash trips the driver collected only the discounted
    // amount, so the discount is credited to the driver ledger — promotions never come out of earnings.
    try {
      const settled = (await db.collection('company_trip_financials').doc(tripId).get()).data()?.settlement as
        | { promoDiscountCents: number }
        | undefined;
      const discount = settled?.promoDiscountCents ?? 0;
      const { consumePromoCodeReservation } = await import('./promoCodeService');
      const consumed = await consumePromoCodeReservation(tripId, discount);
      if (consumed && discount > 0 && completed.tripPaymentMethod === 'CASH') {
        const { recordTransaction } = await import('./ledgerService');
        await recordTransaction(
          completed.driverUid,
          'PROMO_REIMBURSEMENT',
          discount,
          `Promotion discount reimbursed for cash trip ${tripId}`,
          { tripId, paymentMethod: 'CASH', idempotencyKey: `PROMO-CODE-CASH-${tripId}` }
        );
      }
    } catch (err) {
      console.error(`[PromoCode] Post-completion promo hook failed for trip ${tripId}:`, err);
    }

    // Promote next-trip reservation only after current trip is complete (best-effort)
    try {
      const { promoteReservationIfReady } = await import('./driverExcellenceService');
      await promoteReservationIfReady(completed.driverUid);
    } catch (err) {
      console.error(`[Reservation] Promote failed after trip ${tripId}:`, err);
    }

    // Apply any pending document-expiry restriction now that the active trip has safely ended.
    try {
      const driverSnap = await db.collection('users').doc(completed.driverUid).get();
      const driverData = driverSnap.data() ?? {};
      if (driverData.documentRestriction?.pendingAfterTrip === true) {
        const { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } = await import('./driverOnlineEligibility');
        const eligibility = await checkEliteDriverOnlineEligibility(completed.driverUid, driverData);
        if (!eligibility.eligible) {
          await forceOfflineIfIneligible(completed.driverUid, eligibility, driverData);
        }
        await db.collection('users').doc(completed.driverUid).set(
          { documentRestriction: { ...driverData.documentRestriction, pendingAfterTrip: false } },
          { merge: true }
        );
      }
    } catch (err) {
      console.error(`[DocumentRestriction] Post-trip enforcement failed after trip ${tripId}:`, err);
    }

    return result;
  });
}

export async function cancelTripTrusted(
  tripId: string,
  actorUid: string,
  role: 'PASSENGER' | 'DRIVER',
  options?: { preferRematch?: boolean }
) {
  return db.runTransaction(async (transaction) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await transaction.get(tripRef);
    if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = tripSnap.data()!;
    {
      const { softCancelIfAlreadyCancelled } = await import('./tripTransitionIdempotency');
      const replay = softCancelIfAlreadyCancelled(tripId, actorUid, role, data);
      if (replay) return { ...replay, rematch: false, cancelledBy: role };
    }
    const product = resolveBookingProduct({
      bookingType: data.bookingType,
      rideProduct: data.rideProduct,
      status: data.status,
    });
    const isScheduledProduct =
      product === 'SCHEDULED' || product === 'SHARE' || product === 'CITY_TO_CITY';

    const decision = evaluateCancelPolicy({
      product,
      status: String(data.status || ''),
      actorRole: role,
      actorUid,
      ownerUid: data.passengerUid,
      driverUid: data.driverUid ?? null,
      assignmentStatus: data.assignmentStatus ?? null,
      paymentStatus: data.paymentStatus ?? null,
    });
    if (!decision.allowed) {
      const prefix =
        decision.code === 'CANCEL_OWNERSHIP' || decision.code === 'CANCEL_DRIVER_MISMATCH'
          ? 'PERMISSION_DENIED'
          : 'FAILED_PRECONDITION';
      throw new Error(`${prefix}: ${decision.message || 'Cancel not allowed.'}`);
    }

    const now = Date.now();
    const policy = cancelPolicySnapshot(role);
    const rematch =
      role === 'DRIVER' &&
      isScheduledProduct &&
      SCHEDULE_CANCEL_POLICY.rematchOnDriverCancel &&
      options?.preferRematch !== false &&
      data.status !== 'IN_PROGRESS' &&
      data.status !== 'ARRIVED';

    // Pause waiting clock on cancel/leave while ARRIVED (or if arrivedAt was set).
    const waitingPause =
      data.status === 'ARRIVED' || typeof data.arrivedAt === 'number'
        ? waitingFieldsOnPause(data, now) ?? {}
        : {};

    if (rematch) {
      const priorDriver = data.driverUid;
      const nextStatus =
        typeof data.scheduledFor === 'number' && isFutureScheduleReservation(data, now)
          ? 'SCHEDULED'
          : 'REQUESTED';
      transaction.update(tripRef, {
        status: nextStatus,
        driverUid: FieldValue.delete(),
        assignmentStatus: 'NONE',
        reservedAt: FieldValue.delete(),
        acceptedAt: FieldValue.delete(),
        rematchRequestedAt: now,
        previousDriverUid: priorDriver,
        cancelPolicyCode: policy.code,
        cancelDisclosure: policy.disclosure,
        cancelAudit: {
          at: now,
          by: role,
          actorUid,
          action: 'DRIVER_CANCEL_REMATCH',
          autoFeeZar: 0,
        },
        updatedAt: now,
        ...waitingPause,
      });
      return {
        success: true,
        status: nextStatus,
        rematch: true,
        tripId,
        cancelledBy: role,
        passengerUid: data.passengerUid,
        driverUid: priorDriver ?? null,
        cancelPolicy: policy,
        waitingChargesCents:
          typeof waitingPause.waitingChargesCents === 'number'
            ? waitingPause.waitingChargesCents
            : data.waitingChargesCents ?? 0,
      };
    }

    const { releaseAuthorizationFieldsOnCancel } = await import('./cardPaymentEligibilityService');
    const authRelease = releaseAuthorizationFieldsOnCancel(data, now);

    transaction.update(tripRef, {
      status: 'CANCELLED',
      cancelledAt: now,
      cancelledBy: role,
      cancelPolicyCode: policy.code,
      cancelDisclosure: policy.disclosure,
      cancelAudit: {
        at: now,
        by: role,
        actorUid,
        action: 'CANCEL',
        autoFeeZar: 0,
      },
      assignmentStatus: 'NONE',
      updatedAt: now,
      driverLocation: FieldValue.delete(),
      ...waitingPause,
      ...authRelease,
    });

    return {
      success: true,
      status: 'CANCELLED',
      rematch: false,
      tripId,
      cancelledBy: role,
      passengerUid: data.passengerUid,
      driverUid: data.driverUid ?? null,
      cancelPolicy: policy,
      waitingChargesCents:
        typeof waitingPause.waitingChargesCents === 'number'
          ? waitingPause.waitingChargesCents
          : data.waitingChargesCents ?? 0,
    };
  }).then(async (result) => {
    if (result.rematch) {
      notifyTripCancelled(
        tripId,
        'DRIVER',
        result.passengerUid as string,
        result.driverUid as string | null
      ).catch(() => {});
      // Re-open matching for unassigned schedule booking.
      const t = (await db.collection('trips').doc(tripId).get()).data();
      if (t) {
        const notified = Array.isArray(t.notifiedDriverUids) ? t.notifiedDriverUids : [];
        await Promise.all(
          notified
            .filter((uid: unknown) => typeof uid === 'string')
            .map((uid: string) =>
              notifyTripRequestClosedForDriver(tripId, uid, 'cancelled').catch(() => {})
            )
        );
        notifyTripRequested(tripId, String(t.passengerUid ?? ''), String(t.pickupLocation?.address ?? ''), {
          rideCategory: typeof t.rideCategory === 'string' ? t.rideCategory : null,
          pickupLatitude: Number(t.pickupLocation?.latitude),
          pickupLongitude: Number(t.pickupLocation?.longitude),
        }).catch(() => {});
      }
    } else {
      try {
        const t = (await db.collection('trips').doc(tripId).get()).data();
        await Promise.all(
          requestClosedRecipients(t?.notifiedDriverUids, result.driverUid as string | null).map((uid) =>
            notifyTripRequestClosedForDriver(tripId, uid, 'cancelled').catch(() => {})
          )
        );
      } catch {
        /* never block cancel */
      }
      notifyTripCancelled(
        tripId,
        result.cancelledBy as 'PASSENGER' | 'DRIVER',
        result.passengerUid as string,
        result.driverUid as string | null
      ).catch(() => {});
      import('./pickupReminderService')
        .then((m) => m.cancelPickupRemindersForTrip(tripId))
        .catch(() => {});
      import('./growth/growthProgramService')
        .then((m) => m.releasePassengerPromoOnCancel(tripId))
        .catch(() => {});
      await import('./promoCodeService')
        .then((m) => m.releasePromoCodeReservation(tripId, `TRIP_CANCELLED_BY_${String(result.cancelledBy || 'UNKNOWN')}`))
        .catch((err) => console.error(`[PromoCode] Release failed for cancelled trip ${tripId}:`, err));
      // Elite Pay: free the passenger's held tokens. Idempotent; a failure is logged and self-heals on the next wallet read.
      await releaseEliteHoldForTrip(tripId, `TRIP_CANCELLED_BY_${String(result.cancelledBy || 'UNKNOWN')}`).catch((err) =>
        console.error(`[ElitePay] Hold release failed for cancelled trip ${tripId}:`, err)
      );
      if (!result.rematch) {
        await revokeTravellerContact(tripId, 'TRIP_CANCELLED');
      }
    }
    if (result.driverUid) {
      upsertOfferEvent({
        driverUid: result.driverUid as string,
        tripId,
        outcome: result.rematch ? 'CANCELLED_REMATCH' : 'CANCELLED',
        fairOpportunity: true,
      }).catch(() => {});
    }
    return result;
  });
}

/** Driver declines an open offer (REQUESTED or unassigned SCHEDULED) — durable DECLINED + rejectedTrips. */
export async function declineTripOffer(tripId: string, driverUid: string) {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = tripSnap.data()!;
  const open =
    (data.status === 'REQUESTED' || data.status === 'SCHEDULED') &&
    (!data.driverUid || data.driverUid === '');
  if (!open) {
    throw new Error(
      'FAILED_PRECONDITION: Only unassigned REQUESTED or SCHEDULED offers can be declined.'
    );
  }
  await db.collection('users').doc(driverUid).collection('rejectedTrips').doc(tripId).set({
    tripId,
    declinedAt: Date.now(),
  });
  await upsertOfferEvent({
    driverUid,
    tripId,
    outcome: 'DECLINED',
    fairOpportunity: true,
  });
  return { success: true, status: 'DECLINED', tripId };
}

/** Passenger readiness confirmation before pickup (JourneyGuard / driver prep). */
export async function markPassengerReady(tripId: string, passengerUid: string) {
  const ref = db.collection('trips').doc(tripId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (data.passengerUid !== passengerUid) {
    throw new Error('PERMISSION_DENIED: Only the passenger can confirm readiness.');
  }
  if (!['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED'].includes(String(data.status))) {
    throw new Error(`FAILED_PRECONDITION: Cannot confirm readiness in status ${data.status}.`);
  }
  const now = Date.now();
  await ref.update({
    passengerReadyAt: now,
    passengerReady: true,
    updatedAt: now,
  });
  return { success: true, tripId, passengerReadyAt: now };
}

/** Passenger consents to Share SOLO / private shared-fare if unmatched. */
export async function consentShareSolo(tripId: string, passengerUid: string) {
  const ref = db.collection('trips').doc(tripId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (data.passengerUid !== passengerUid) {
    throw new Error('PERMISSION_DENIED: Only the passenger can consent to SOLO.');
  }
  if (data.rideProduct !== 'SHARE') {
    throw new Error('FAILED_PRECONDITION: SOLO consent applies only to Share a Ride.');
  }
  const now = Date.now();
  const privateFare =
    typeof data.privateFareEstimateZar === 'number'
      ? data.privateFareEstimateZar
      : typeof data.fareEstimate === 'number'
        ? data.fareEstimate
        : null;
  const shareFare =
    typeof data.shareFareEstimateZar === 'number' ? data.shareFareEstimateZar : null;
  await ref.update({
    soloConsentAt: now,
    soloConsentPriceZar: shareFare,
    soloConsentPrivateCompareZar: privateFare,
    shareStatus: data.shareStatus === 'MATCHED' ? data.shareStatus : 'SOLO',
    shareNote:
      data.shareStatus === 'MATCHED'
        ? data.shareNote || null
        : 'Passenger consented to continue without a co-passenger at the disclosed shared-fare.',
    updatedAt: now,
  });
  return {
    success: true,
    tripId,
    soloConsentAt: now,
    shareStatus: data.shareStatus === 'MATCHED' ? data.shareStatus : 'SOLO',
    shareFareEstimateZar: shareFare,
    privateFareEstimateZar: privateFare,
  };
}

/** Standby backup — never shown as confirmed driver. */
export async function setBackupDriverEligible(tripId: string, backupDriverUid: string) {
  await assertApprovedOnlineDriver(backupDriverUid);
  return db.runTransaction(async (tx) => {
    const ref = db.collection('trips').doc(tripId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = snap.data()!;
    if (!data.driverUid || data.driverUid === backupDriverUid) {
      throw new Error('FAILED_PRECONDITION: Backup requires a different primary driver.');
    }
    if (data.assignmentStatus !== 'RESERVED' && data.assignmentStatus !== 'CONFIRMED') {
      throw new Error('FAILED_PRECONDITION: Backup only applies to reserved schedule bookings.');
    }
    tx.update(ref, {
      backupDriverUid,
      backupStatus: 'STANDBY',
      updatedAt: Date.now(),
    });
    return {
      success: true,
      tripId,
      primaryDriverUid: data.driverUid,
      backupDriverUid,
      backupStatus: 'STANDBY',
      passengerVisibleDriver: data.driverUid,
    };
  });
}

/** Promote standby backup to primary after primary cancelled (authoritative single assignment). */
export async function promoteBackupDriver(tripId: string) {
  return db.runTransaction(async (tx) => {
    const ref = db.collection('trips').doc(tripId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = snap.data()!;
    const backup = data.backupDriverUid;
    if (!backup || data.backupStatus !== 'STANDBY') {
      throw new Error('FAILED_PRECONDITION: No standby backup to promote.');
    }
    if (data.driverUid) {
      throw new Error('FAILED_PRECONDITION: Primary still assigned — cancel/rematch first.');
    }
    const now = Date.now();
    tx.update(ref, {
      driverUid: backup,
      assignmentStatus: 'RESERVED',
      reservedAt: now,
      backupStatus: 'PROMOTED',
      backupDriverUid: FieldValue.delete(),
      updatedAt: now,
    });
    return {
      success: true,
      tripId,
      driverUid: backup,
      assignmentStatus: 'RESERVED',
      backupStatus: 'PROMOTED',
    };
  }).then(async (result) => {
    const t = (await db.collection('trips').doc(tripId).get()).data();
    if (t?.passengerUid) {
      notifyTripAccepted(tripId, String(t.passengerUid)).catch(() => {});
    }
    return result;
  });
}

export async function expireTripIfNeeded(tripId: string) {
  const tripRef = db.collection('trips').doc(tripId);
  const snap = await tripRef.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (!isTripExpired(data)) {
    return { success: false, status: data.status, expired: false };
  }
  await tripRef.update({
    status: 'EXPIRED',
    updatedAt: Date.now()
  });
  // Stop ride-request alerts for previously notified drivers (best-effort).
  try {
    const notified: string[] = Array.isArray(data.notifiedDriverUids) ? data.notifiedDriverUids : [];
    const targets = notified.length
      ? notified
      : data.driverUid
        ? [String(data.driverUid)]
        : [];
    await Promise.all(targets.map((uid) => notifyTripOfferExpired(tripId, uid).catch(() => {})));
    if (data.passengerUid) {
      // Passenger-facing: no driver accepted — use typed helper (not driver offer-close).
      await notifyNoDriverAvailable(tripId, String(data.passengerUid)).catch(() => {});
    }
  } catch {
    /* never block expiry */
  }
  await import('./promoCodeService')
    .then((m) => m.releasePromoCodeReservation(tripId, 'TRIP_EXPIRED'))
    .catch(() => {});
  await releaseEliteHoldForTrip(tripId, 'TRIP_EXPIRED').catch((err) =>
    console.error(`[ElitePay] Hold release failed for expired trip ${tripId}:`, err)
  );
  await revokeTravellerContact(tripId, 'TRIP_EXPIRED');
  return { success: true, status: 'EXPIRED', expired: true };
}

const ALLOWED_TIP_AMOUNTS = new Set([0, 500, 1000, 2000, 3000, 5000]);

/**
 * Passenger tips after COMPLETED. Once only.
 * Cash: tipCollectionStatus=CASH_REPORTED — no TIP_CREDIT / paid claim until driver confirms.
 * Electronic: requires trip.paymentMethod=ELECTRONIC; tipCollectionStatus=ELECTRONIC_CONFIRMED
 * (sandbox pending); writes idempotent TIP_CREDIT.
 */
export async function submitTripTip(
  tripId: string,
  passengerUid: string,
  tipCents: number,
  tipMethod?: 'CASH' | 'ELECTRONIC'
) {
  if (!ALLOWED_TIP_AMOUNTS.has(tipCents)) {
    throw new Error('INVALID_ARGUMENT: tipCents must be one of 0, 500, 1000, 2000, 3000, 5000.');
  }
  const tripRef = db.collection('trips').doc(tripId);
  const snap = await tripRef.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (data.passengerUid !== passengerUid) {
    throw new Error('PERMISSION_DENIED: Only the passenger who booked this trip can tip.');
  }
  if (data.status !== 'COMPLETED') {
    throw new Error('FAILED_PRECONDITION: Tips are only allowed after the trip is COMPLETED.');
  }
  if (typeof data.tipCents === 'number' || data.tipSubmittedAt) {
    throw new Error('FAILED_PRECONDITION: A tip has already been submitted for this trip.');
  }
  if (!data.driverUid) {
    throw new Error('FAILED_PRECONDITION: Trip has no assigned driver.');
  }

  if (data.paymentMethod === 'TOKENS' && tipCents > 0) {
    // Elite Pay tips are not in the ledger yet; never record them as cash or as an electronic tip.
    throw new Error('FAILED_PRECONDITION: Tips are not available for Elite Pay rides yet.');
  }
  const tripPay = (data.paymentMethod as string) === 'ELECTRONIC' ? 'ELECTRONIC' : 'CASH';
  const method: 'CASH' | 'ELECTRONIC' =
    tipMethod === 'ELECTRONIC' || tipMethod === 'CASH' ? tipMethod : tripPay;

  if (method === 'ELECTRONIC' && tripPay !== 'ELECTRONIC') {
    throw new Error(
      'FAILED_PRECONDITION: Electronic tip requires the trip paymentMethod to be ELECTRONIC.'
    );
  }

  const now = Date.now();
  const prevReceipt = (data.receipt as Record<string, unknown>) || {};

  if (tipCents === 0) {
    await tripRef.set(
      {
        tipCents: 0,
        tipMethod: method,
        tipCollectionStatus: 'NONE',
        tipSubmittedAt: now,
        updatedAt: now,
        receipt: { ...prevReceipt, tipCents: 0, tipCollectionStatus: 'NONE' },
      },
      { merge: true }
    );
    return {
      success: true,
      tipCents: 0,
      tipMethod: method,
      tipCollectionStatus: 'NONE',
      ledgerWritten: false,
      note: 'No tip recorded.',
    };
  }

  if (method === 'CASH') {
    await tripRef.set(
      {
        tipCents,
        tipMethod: 'CASH',
        tipCollectionStatus: 'CASH_REPORTED',
        tipPaymentStatus: 'PENDING_DRIVER_CONFIRM',
        tipSubmittedAt: now,
        updatedAt: now,
        receipt: {
          ...prevReceipt,
          tipCents,
          tipCollectionStatus: 'CASH_REPORTED',
        },
      },
      { merge: true }
    );
    return {
      success: true,
      tipCents,
      tipMethod: 'CASH',
      tipCollectionStatus: 'CASH_REPORTED',
      tipPaymentStatus: 'PENDING_DRIVER_CONFIRM',
      ledgerWritten: false,
      note: 'Cash tip reported. Not marked paid until the driver confirms collection.',
    };
  }

  // ELECTRONIC — sandbox: mark confirmed collection status but keep payment pending provider.
  const { recordTransaction } = await import('./ledgerService');
  await recordTransaction(
    data.driverUid as string,
    'TIP_CREDIT',
    tipCents,
    `Tip for trip ${tripId} (sandbox electronic)`,
    {
      tripId,
      paymentMethod: 'ELECTRONIC',
      idempotencyKey: `TIP-${tripId}`,
    }
  );

  await tripRef.set(
    {
      tipCents,
      tipMethod: 'ELECTRONIC',
      tipCollectionStatus: 'ELECTRONIC_CONFIRMED',
      tipPaymentStatus: 'PENDING_SANDBOX',
      tipSubmittedAt: now,
      updatedAt: now,
      receipt: {
        ...prevReceipt,
        tipCents,
        tipCollectionStatus: 'ELECTRONIC_CONFIRMED',
        paymentStatus: data.paymentStatus ?? 'PENDING_PROVIDER',
      },
    },
    { merge: true }
  );

  return {
    success: true,
    tipCents,
    tipMethod: 'ELECTRONIC',
    tipCollectionStatus: 'ELECTRONIC_CONFIRMED',
    tipPaymentStatus: 'PENDING_SANDBOX',
    ledgerWritten: true,
    note: 'Sandbox — production payments not activated. TIP_CREDIT pending settlement.',
  };
}

/**
 * The assigned driver confirms the CASH FARE was collected after the ride is completed. Completion alone is never
 * treated as collection (see paymentPresentation). Idempotent: a repeat call changes nothing. Cash rides only; a
 * refunded ride cannot be marked collected. The trip document is written by the backend only (client writes are denied).
 */
export async function confirmCashCollection(tripId: string, driverUid: string, nowMs = Date.now()) {
  const tripRef = db.collection('trips').doc(tripId);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(tripRef);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw new Error('PERMISSION_DENIED: Only the assigned driver can confirm cash collection.');
    }
    if (data.status !== 'COMPLETED') {
      throw new Error('FAILED_PRECONDITION: Complete the trip before confirming cash collection.');
    }
    if (paymentRailOf(data) !== 'CASH') {
      throw new Error('FAILED_PRECONDITION: This ride was not a cash ride, so there is no cash to confirm.');
    }
    const status = String(data.paymentStatus ?? '').toUpperCase();
    if (status.includes('REFUND')) {
      throw new Error('FAILED_PRECONDITION: This ride has been refunded.');
    }
    if (data.cashCollectedAt != null || status === 'CASH_COLLECTED') {
      return { success: true, replayed: true, collectionStatus: 'COLLECTED' as const, cashCollectedAt: data.cashCollectedAt ?? null };
    }
    const prevReceipt = (data.receipt as Record<string, unknown>) || {};
    tx.set(
      tripRef,
      {
        paymentStatus: 'CASH_COLLECTED',
        cashCollectedAt: nowMs,
        cashCollectedByUid: driverUid,
        updatedAt: nowMs,
        receipt: { ...prevReceipt, cashCollectionStatus: 'COLLECTED' },
      },
      { merge: true }
    );
    // Same transaction: a confirmation can never exist without its audit record, and a replay writes neither.
    const auditId = `CASH_COLLECTED_${tripId}`;
    tx.set(db.collection('admin_audit_logs').doc(auditId), {
      logId: auditId,
      action: 'TRIP_CASH_COLLECTION_CONFIRMED',
      actorUid: driverUid,
      actorRole: 'DRIVER',
      targetCollection: 'trips',
      targetId: tripId,
      timestamp: FieldValue.serverTimestamp(),
      details: {
        passengerUid: data.passengerUid ?? null,
        finalFareCents: intOrNull(data.finalFareCents),
        passengerPayableCents: intOrNull(data.passengerPayableCents),
      },
    });
    return { success: true, replayed: false, collectionStatus: 'COLLECTED' as const, cashCollectedAt: nowMs };
  });
  try {
    const trip = (await tripRef.get()).data();
    if (trip?.passengerUid) {
      const { processPassengerReferralMilestone } = await import('./growth/growthProgramService');
      await processPassengerReferralMilestone({
        tripId,
        passengerUid: String(trip.passengerUid),
        finalFareCents: Number(trip.finalFareCents || 0),
        paymentMethod: (trip.tripPaymentMethod || trip.paymentMethod || 'CASH') as 'CASH' | 'ELECTRONIC' | 'TOKENS',
        paymentProvider: (trip.paymentProvider ?? null) as 'CARD' | 'PAYSHAP' | null,
      });
    }
  } catch (err) {
    console.error(`[Growth] Referral re-check after cash collection failed for trip ${tripId}:`, err);
  }
  return result;
}

/** Driver confirms a cash tip was collected — then writes idempotent TIP_CREDIT (CASH). */
export async function confirmCashTip(tripId: string, driverUid: string) {
  const tripRef = db.collection('trips').doc(tripId);
  const snap = await tripRef.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (data.driverUid !== driverUid) {
    throw new Error('PERMISSION_DENIED: Only the assigned driver can confirm a cash tip.');
  }
  if (data.status !== 'COMPLETED') {
    throw new Error('FAILED_PRECONDITION: Trip must be COMPLETED.');
  }
  if (data.tipCollectionStatus !== 'CASH_REPORTED') {
    throw new Error('FAILED_PRECONDITION: No cash tip pending confirmation.');
  }
  const tipCents = typeof data.tipCents === 'number' ? data.tipCents : 0;
  if (tipCents <= 0) {
    throw new Error('FAILED_PRECONDITION: Tip amount is zero.');
  }

  const { recordTransaction } = await import('./ledgerService');
  await recordTransaction(
    driverUid,
    'TIP_CREDIT',
    tipCents,
    `Cash tip confirmed for trip ${tripId}`,
    {
      tripId,
      paymentMethod: 'CASH',
      idempotencyKey: `TIP-${tripId}`,
    }
  );

  const now = Date.now();
  const prevReceipt = (data.receipt as Record<string, unknown>) || {};
  await tripRef.set(
    {
      tipCollectionStatus: 'CASH_CONFIRMED',
      tipPaymentStatus: 'CONFIRMED',
      tipConfirmedAt: now,
      tipConfirmedByUid: driverUid,
      updatedAt: now,
      receipt: { ...prevReceipt, tipCollectionStatus: 'CASH_CONFIRMED' },
    },
    { merge: true }
  );

  return {
    success: true,
    tipCents,
    tipCollectionStatus: 'CASH_CONFIRMED',
    ledgerWritten: true,
  };
}

/**
 * Passenger may change pickup while REQUESTED or ACCEPTED (before ARRIVED / start).
 * Stores previousPickup, updates pickupLocation, sets fareNeedsRefresh.
 */
export async function changeTripPickup(
  tripId: string,
  passengerUid: string,
  pickup: { address: string; latitude: number; longitude: number; pickupNotes?: string }
) {
  const tripRef = db.collection('trips').doc(tripId);
  const snap = await tripRef.get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  if (data.passengerUid !== passengerUid) {
    throw new Error('PERMISSION_DENIED: Only the passenger can change pickup.');
  }
  if (!['REQUESTED', 'ACCEPTED'].includes(String(data.status))) {
    throw new Error(
      'FAILED_PRECONDITION: Pickup can only be changed before the driver arrives (REQUESTED or ACCEPTED).'
    );
  }
  if (
    !pickup.address?.trim() ||
    !Number.isFinite(pickup.latitude) ||
    !Number.isFinite(pickup.longitude)
  ) {
    throw new Error('INVALID_ARGUMENT: Valid pickup address and coordinates are required.');
  }

  const now = Date.now();
  const previousPickup = data.pickupLocation ?? null;
  const newPickup = {
    address: pickup.address.trim(),
    latitude: pickup.latitude,
    longitude: pickup.longitude,
    ...(pickup.pickupNotes ? { pickupNotes: pickup.pickupNotes } : {}),
  };

  // Small curb adjustments keep the agreed fare. A real move is re-priced on the road route and an
  // increase needs the passenger's explicit approval through the trip edit flow.
  const movedMeters = previousPickup ? straightLinePathMeters([previousPickup, newPickup]) : Infinity;
  if (movedMeters > PICKUP_FARE_TOLERANCE_METERS) {
    const edit = await requestTripEdit(tripId, passengerUid, { pickupLocation: newPickup });
    if (edit.editStatus === 'AWAITING_PASSENGER_APPROVAL') {
      const q = edit.revisedQuote!;
      throw Object.assign(
        new Error(
          `FAILED_PRECONDITION: Moving the pickup changes your fare from R${(q.originalFareCents / 100).toFixed(2)} to R${(q.revisedFareCents / 100).toFixed(2)}. Approve the new fare to continue.`
        ),
        { status: 409, code: 'FARE_APPROVAL_REQUIRED', details: { revisedQuote: q } }
      );
    }
    return {
      success: true,
      tripId,
      status: data.status,
      pickupLocation: newPickup,
      previousPickup,
      fareNeedsRefresh: false,
      pickupChangePending: edit.editStatus === 'PENDING_DRIVER_APPROVAL',
      pickupUpdatedAt: now,
      fareEstimateCents: edit.fareEstimateCents,
      editStatus: edit.editStatus,
    };
  }

  const update: Record<string, unknown> = {
    previousPickup,
    pickupLocation: newPickup,
    fareNeedsRefresh: false,
    pickupRepricing: 'WITHIN_TOLERANCE_FARE_KEPT',
    pickupUpdatedAt: now,
    updatedAt: now,
  };
  if (data.status === 'ACCEPTED' && data.driverUid) {
    update.pickupChangePending = true;
  } else {
    update.pickupChangePending = false;
  }

  await tripRef.set(update, { merge: true });

  if (data.status === 'ACCEPTED' && data.driverUid) {
    try {
      const { sendNotificationToUser } = await import('./notificationService');
      await sendNotificationToUser(
        data.driverUid as string,
        'DRIVER',
        {
          title: 'Pickup updated',
          body: 'The passenger updated the pickup point. Open the trip for the new location.',
          data: { screen: 'DriverHome', tripId },
        },
        {
          tripId,
          eventType: 'PICKUP_CHANGED',
          idempotencyKey: `PICKUP_CHANGED-${tripId}-${now}`,
        }
      );
    } catch {
      /* best-effort notify */
    }
  }

  return {
    success: true,
    tripId,
    status: data.status,
    pickupLocation: newPickup,
    previousPickup,
    fareNeedsRefresh: false,
    pickupChangePending: data.status === 'ACCEPTED',
    pickupUpdatedAt: now,
  };
}

type TripEditPatchInput = {
  pickupLocation?: { address: string; latitude: number; longitude: number; pickupNotes?: string };
  destination?: { address: string; latitude: number; longitude: number };
  scheduledFor?: number;
  passengerCount?: number;
  rideCategory?: string;
  stops?: Array<{ address: string; latitude: number; longitude: number }>;
  revisedQuoteId?: string;
  reason?: string;
};

/** Pickup moves up to this distance (curb / gate adjustments) keep the agreed fare. */
export const PICKUP_FARE_TOLERANCE_METERS = 300;

const ROUTE_EDIT_FIELDS = ['pickupLocation', 'destination', 'stops', 'rideCategory'] as const;

function routePatchOf(patch: Record<string, any>): RouteEditPatch | null {
  const out: Record<string, unknown> = {};
  for (const k of ROUTE_EDIT_FIELDS) if (patch[k] !== undefined) out[k] = patch[k];
  return Object.keys(out).length ? (out as RouteEditPatch) : null;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function tripRouteSnapshot(t: Record<string, any>, now: number): Record<string, unknown> {
  return {
    pickupLocation: t.pickupLocation ?? null,
    destination: t.destination ?? null,
    stops: Array.isArray(t.stops) ? t.stops : [],
    rideCategory: t.rideCategory ?? null,
    passengerCount: t.passengerCount ?? null,
    distanceKm: typeof t.distanceKm === 'number' ? t.distanceKm : null,
    fareEstimateCents: Number(t.fareEstimateCents) || 0,
    promoDiscountCents: Number(t.promoDiscountCents) || 0,
    passengerPayableCents: Number.isInteger(t.passengerPayableCents) ? t.passengerPayableCents : Number(t.fareEstimateCents) || 0,
    capturedAt: now,
  };
}

function editQuoteView(q: Record<string, any>) {
  return {
    quoteId: q.quoteId,
    originalFareCents: q.originalFareCents,
    revisedFareCents: q.revisedFareCents,
    fareDifferenceCents: q.fareDifferenceCents,
    distanceMeters: q.distanceMeters,
    durationSeconds: q.durationSeconds,
    routeSource: q.routeSource,
    pricingRuleVersion: q.pricingRuleVersion,
    dynamicFactorBp: q.dynamicFactorBp,
    adjustments: q.adjustments,
    passengerReasons: q.passengerReasons,
    shareFareBp: q.shareFareBp ?? null,
    requiresPassengerApproval: q.requiresPassengerApproval,
    expiresAt: q.expiresAt,
    currency: 'ZAR',
  };
}

function editConflict(message: string): Error {
  return Object.assign(new Error(`FAILED_PRECONDITION: ${message}`), { status: 409, code: 'EDIT_CONFLICT' });
}

/** Validates a passenger-approved revised quote against the current trip (read phase of the transaction). */
function assertEditQuoteUsable(
  q: Record<string, any> | undefined,
  ctx: { tripId: string; passengerUid: string; trip: Record<string, any>; routePatch: RouteEditPatch; now: number; allowConsumedByEditId?: string }
): void {
  if (!q) throw new Error('NOT_FOUND: Revised fare quote not found. Request the change again.');
  if (q.tripId !== ctx.tripId || q.passengerUid !== ctx.passengerUid) {
    throw new Error('PERMISSION_DENIED: Revised fare quote does not belong to this trip.');
  }
  if (q.consumedAt != null && q.consumedByEditId !== ctx.allowConsumedByEditId) {
    throw editConflict('This revised fare was already used.');
  }
  if (ctx.allowConsumedByEditId == null && ctx.now > Number(q.expiresAt)) {
    throw new Error('FAILED_PRECONDITION: The revised fare expired. Request the change again for a fresh price.');
  }
  if ((Number.isInteger(ctx.trip.editVersion) ? ctx.trip.editVersion : 0) !== q.tripEditVersion) {
    throw editConflict('The trip changed since this fare was quoted. Request the change again.');
  }
  if (Number(ctx.trip.fareEstimateCents) !== q.originalFareCents) {
    throw editConflict('The trip fare changed since this quote. Request the change again.');
  }
  if (stableJson(q.patch) !== stableJson(JSON.parse(JSON.stringify(ctx.routePatch)))) {
    throw new Error('INVALID_ARGUMENT: The requested change does not match the approved revised fare.');
  }
}

/**
 * Write phase shared by passenger-applied and driver-approved edits: applies the route patch, the
 * revised fare through the single fare-change path, and keeps the original + amended snapshots.
 */
function applyTripEditInTx(
  tx: FirebaseFirestore.Transaction,
  args: {
    tripId: string;
    trip: Record<string, any>;
    patch: Record<string, any>;
    quote: Record<string, any> | null;
    deps: Awaited<ReturnType<typeof readFareChangeDepsInTx>> | null;
    growthConfig: Awaited<ReturnType<typeof getGrowthConfig>> | null;
    actorUid: string;
    by: 'PASSENGER' | 'DRIVER';
    reason: string | null;
    editId: string | null;
    now: number;
  }
): Record<string, unknown> {
  const { trip, patch, quote, now } = args;
  const ref = db.collection('trips').doc(args.tripId);
  const before = tripRouteSnapshot(trip, now);
  const fareFields =
    quote && args.deps && args.growthConfig && quote.revisedFareCents !== Number(trip.fareEstimateCents)
      ? applyAgreedFareChangeInTx(tx, args.deps, {
          tripId: args.tripId,
          trip,
          newFareCents: quote.revisedFareCents,
          kind: 'TRIP_EDIT',
          actorUid: args.actorUid,
          reason: args.reason || 'Trip edit',
          growthConfig: args.growthConfig,
          offerVersion: typeof trip.offerVersion === 'number' ? trip.offerVersion : 1,
          nowMs: now,
          reference: { editQuoteId: quote.quoteId, editId: args.editId },
        })
      : {};
  const routeFields = quote
    ? {
        distanceKm: quote.distanceMeters / 1000,
        estimatedDurationMs: quote.durationSeconds * 1000,
        rideCategory: quote.categoryId,
        routeSource: quote.routeSource,
        fareBasis: 'ROUTE_BASED',
        ...(Number.isInteger(quote.routeFareCents) ? { routeFareCents: quote.routeFareCents } : {}),
      }
    : {};
  const after = { ...before, ...patch, ...routeFields, ...fareFields };
  const amended = tripRouteSnapshot(after, now);
  const editVersion = (Number.isInteger(trip.editVersion) ? trip.editVersion : 0) + 1;
  if (quote) {
    tx.update(db.collection(TRIP_EDIT_QUOTES_COL).doc(quote.quoteId), { consumedAt: now, consumedByEditId: args.editId ?? 'DIRECT' });
  }
  const acceptedLock =
    trip.acceptedFinancialSnapshot && fareFields.fareEstimateCents != null
      ? {
          acceptedFinancialSnapshot: {
            ...trip.acceptedFinancialSnapshot,
            agreedFareCents: amended.fareEstimateCents,
            promoDiscountCents: amended.promoDiscountCents,
            passengerPayableCents: amended.passengerPayableCents,
            amendedAt: now,
            amendedByEditQuoteId: quote?.quoteId ?? null,
          },
        }
      : {};
  tx.set(
    ref,
    {
      ...patch,
      ...routeFields,
      ...fareFields,
      ...acceptedLock,
      fareNeedsRefresh: false,
      editVersion,
      originalTripSnapshot: trip.originalTripSnapshot ?? before,
      amendedTripSnapshot: amended,
      updatedAt: now,
      lastEdit: { at: now, by: args.by, actorUid: args.actorUid, patch, reason: args.reason, status: 'APPLIED', editQuoteId: quote?.quoteId ?? null },
    },
    { merge: true }
  );
  tx.set(ref.collection('revisions').doc(), {
    at: now,
    by: args.by,
    actorUid: args.actorUid,
    editId: args.editId,
    editQuoteId: quote?.quoteId ?? null,
    patch,
    reason: args.reason,
    status: 'APPLIED',
    before,
    after: amended,
  });
  return { ...fareFields, editVersion, amended };
}

export async function requestTripEdit(
  tripId: string,
  passengerUid: string,
  input: TripEditPatchInput
) {
  const snap = await db.collection('trips').doc(tripId).get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const t = snap.data()!;
  const product = resolveBookingProduct({
    bookingType: t.bookingType,
    rideProduct: t.rideProduct,
    status: t.status,
  });
  const patch: Record<string, any> = {};
  if (input.pickupLocation) patch.pickupLocation = input.pickupLocation;
  if (input.destination) patch.destination = input.destination;
  if (typeof input.scheduledFor === 'number') patch.scheduledFor = input.scheduledFor;
  if (typeof input.passengerCount === 'number') patch.passengerCount = Math.max(1, Math.min(7, Math.floor(input.passengerCount)));
  if (typeof input.rideCategory === 'string' && input.rideCategory.trim()) patch.rideCategory = input.rideCategory.trim().toLowerCase();
  if (Array.isArray(input.stops)) {
    patch.stops = input.stops
      .filter((s) => s && typeof s.address === 'string' && s.address.trim() && Number.isFinite(s.latitude) && Number.isFinite(s.longitude))
      .slice(0, MAX_INTERMEDIATE_STOPS)
      .map((s) => ({ address: s.address.trim(), latitude: s.latitude, longitude: s.longitude }));
  }

  const decision = evaluateEditPolicy({
    product,
    status: String(t.status || ''),
    actorRole: 'PASSENGER',
    actorUid: passengerUid,
    ownerUid: t.passengerUid,
    driverUid: t.driverUid ?? null,
    requestedFields: Object.keys(patch),
    hasPendingEdit: t.pendingEdit?.status === 'PENDING_DRIVER_APPROVAL',
  });
  if (!decision.allowed) {
    const prefix =
      decision.code === 'EDIT_OWNERSHIP' || decision.code === 'EDIT_ROLE_DENIED'
        ? 'PERMISSION_DENIED'
        : decision.code === 'EDIT_EMPTY'
          ? 'INVALID_ARGUMENT'
          : 'FAILED_PRECONDITION';
    throw new Error(`${prefix}: ${decision.message || 'Edit not allowed.'}`);
  }

  const targetCategory = String(patch.rideCategory ?? t.rideCategory ?? 'standard');
  const targetCount = typeof patch.passengerCount === 'number' ? patch.passengerCount : Number(t.passengerCount || 1);
  if ((patch.passengerCount !== undefined || patch.rideCategory !== undefined) && targetCount > seatCapacityForCategory(targetCategory)) {
    throw new Error(
      `FAILED_PRECONDITION: Passenger count ${targetCount} exceeds vehicle capacity (${seatCapacityForCategory(targetCategory)} seats).`
    );
  }

  const needsDriverApproval = !!decision.requiresDriverApproval;
  const reason = String(input.reason || '').slice(0, 240) || null;
  const routePatch = decision.requiresFareRecalc ? routePatchOf(patch) : null;

  // Route changes are priced on a verified road route (no straight-line fallback). An increase is only
  // applied after the passenger approves the revised quote by sending its id back.
  let quoteId: string | null = null;
  if (routePatch) {
    if (input.revisedQuoteId) {
      quoteId = input.revisedQuoteId;
    } else {
      const quote = await createTripEditQuote({ tripId, trip: t, patch: routePatch });
      if (quote.requiresPassengerApproval) {
        return {
          success: true,
          tripId,
          editStatus: 'AWAITING_PASSENGER_APPROVAL',
          requiresPassengerApproval: true,
          requiresDriverApproval: needsDriverApproval,
          revisedQuote: editQuoteView(quote),
          fareEstimate: t.fareEstimate ?? null,
          fareEstimateCents: t.fareEstimateCents ?? null,
        };
      }
      quoteId = quote.quoteId;
    }
  }
  const growthConfig = quoteId ? await getGrowthConfig() : null;
  const baseEditVersion = Number.isInteger(t.editVersion) ? t.editVersion : 0;

  const loadForWrite = async (tx: FirebaseFirestore.Transaction) => {
    const fresh = await tx.get(snap.ref);
    const ft = fresh.data()!;
    if ((Number.isInteger(ft.editVersion) ? ft.editVersion : 0) !== baseEditVersion || ft.pendingEdit?.status === 'PENDING_DRIVER_APPROVAL') {
      throw editConflict('Another change to this trip was made at the same time. Refresh and try again.');
    }
    if (String(ft.status) !== String(t.status)) {
      throw editConflict(`The trip status changed to ${ft.status}. Refresh and try again.`);
    }
    let quote: Record<string, any> | null = null;
    if (quoteId) {
      const qSnap = await tx.get(db.collection(TRIP_EDIT_QUOTES_COL).doc(quoteId));
      quote = qSnap.data() ?? null;
      assertEditQuoteUsable(quote ?? undefined, { tripId, passengerUid, trip: ft, routePatch: routePatch!, now: Date.now() });
    }
    return { ft, quote };
  };

  if (!needsDriverApproval) {
    const applied = await db.runTransaction(async (tx) => {
      const { ft, quote } = await loadForWrite(tx);
      const deps = quote ? await readFareChangeDepsInTx(tx, tripId) : null;
      return applyTripEditInTx(tx, {
        tripId,
        trip: ft,
        patch,
        quote,
        deps,
        growthConfig,
        actorUid: passengerUid,
        by: 'PASSENGER',
        reason,
        editId: null,
        now: Date.now(),
      });
    });
    const amended = applied.amended as Record<string, any>;
    return {
      success: true,
      tripId,
      editStatus: 'APPLIED',
      requiresDriverApproval: false,
      editVersion: applied.editVersion,
      fareEstimate: amended.fareEstimateCents / 100,
      fareEstimateCents: amended.fareEstimateCents,
      passengerPayableCents: amended.passengerPayableCents,
      revisedQuoteId: quoteId,
    };
  }

  const editId = crypto.randomBytes(8).toString('hex');
  const pendingPreview = await db.runTransaction(async (tx) => {
    const { quote } = await loadForWrite(tx);
    const now = Date.now();
    const farePreview = quote
      ? { fareEstimate: quote.revisedFareCents / 100, fareEstimateCents: quote.revisedFareCents }
      : null;
    if (quote) {
      tx.update(db.collection(TRIP_EDIT_QUOTES_COL).doc(quote.quoteId), { consumedAt: now, consumedByEditId: editId });
    }
    tx.set(
      snap.ref,
      {
        pendingEdit: {
          editId,
          status: 'PENDING_DRIVER_APPROVAL',
          requestedAt: now,
          requestedBy: passengerUid,
          reason,
          patch,
          farePreview,
          editQuoteId: quote?.quoteId ?? null,
          baseEditVersion,
        },
        updatedAt: now,
        lastEdit: { at: now, by: 'PASSENGER', actorUid: passengerUid, patch, reason, status: 'PENDING_DRIVER_APPROVAL' },
      },
      { merge: true }
    );
    tx.set(snap.ref.collection('revisions').doc(), {
      at: now,
      by: 'PASSENGER',
      actorUid: passengerUid,
      editId,
      editQuoteId: quote?.quoteId ?? null,
      patch,
      reason,
      status: 'PENDING_DRIVER_APPROVAL',
    });
    return farePreview;
  });
  const fare = pendingPreview;
  try {
    const { sendNotificationToUser } = await import('./notificationService');
    await sendNotificationToUser(
      String(t.driverUid),
      'DRIVER',
      {
        title: 'Trip change requested',
        body: 'Passenger requested a trip change. Open the trip to approve or reject.',
        data: { screen: 'DriverHome', tripId },
      },
      {
        tripId,
        eventType: 'PICKUP_CHANGED',
        idempotencyKey: `TRIP_EDIT_REQUESTED-${tripId}-${editId}`,
      }
    );
  } catch {
    /* non-blocking */
  }
  return {
    success: true,
    tripId,
    editStatus: 'PENDING_DRIVER_APPROVAL',
    requiresDriverApproval: true,
    editId,
    fareEstimate: fare?.fareEstimate ?? t.fareEstimate ?? null,
    fareEstimateCents: fare?.fareEstimateCents ?? t.fareEstimateCents ?? null,
  };
}

export async function resolveTripEditRequest(
  tripId: string,
  driverUid: string,
  decision: 'APPROVE' | 'REJECT',
  note?: string
) {
  const growthConfig = decision === 'APPROVE' ? await getGrowthConfig() : null;
  return db.runTransaction(async (tx) => {
    const ref = db.collection('trips').doc(tripId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const t = snap.data()!;
    if (t.driverUid !== driverUid) throw new Error('PERMISSION_DENIED: Only assigned driver can resolve trip edits.');
    const pending = t.pendingEdit as any;
    if (!pending || !pending.editId) throw new Error('FAILED_PRECONDITION: No pending trip edit request.');
    if (pending.status !== 'PENDING_DRIVER_APPROVAL') {
      return { success: true, tripId, editStatus: pending.status || 'UNKNOWN', alreadyResolved: true };
    }
    const now = Date.now();
    const resolutionNote = String(note || '').slice(0, 240) || null;
    if (decision === 'APPROVE') {
      const currentEditVersion = Number.isInteger(t.editVersion) ? t.editVersion : 0;
      if (pending.baseEditVersion != null && pending.baseEditVersion !== currentEditVersion) {
        throw editConflict('The trip changed since this edit was requested.');
      }
      let quote: Record<string, any> | null = null;
      let deps: Awaited<ReturnType<typeof readFareChangeDepsInTx>> | null = null;
      if (pending.editQuoteId) {
        quote = (await tx.get(db.collection(TRIP_EDIT_QUOTES_COL).doc(String(pending.editQuoteId)))).data() ?? null;
        assertEditQuoteUsable(quote ?? undefined, {
          tripId,
          passengerUid: String(t.passengerUid),
          trip: t,
          routePatch: routePatchOf(pending.patch || {})!,
          now,
          allowConsumedByEditId: String(pending.editId),
        });
        deps = await readFareChangeDepsInTx(tx, tripId);
      }
      applyTripEditInTx(tx, {
        tripId,
        trip: t,
        patch: pending.patch || {},
        quote,
        deps,
        growthConfig,
        actorUid: driverUid,
        by: 'DRIVER',
        reason: pending.reason ?? null,
        editId: String(pending.editId),
        now,
      });
      tx.set(
        ref,
        { pendingEdit: { ...pending, status: 'APPROVED', resolvedAt: now, resolvedBy: driverUid, resolutionNote } },
        { merge: true }
      );
    } else {
      tx.set(
        ref,
        {
          updatedAt: now,
          pendingEdit: { ...pending, status: 'REJECTED', resolvedAt: now, resolvedBy: driverUid, resolutionNote },
        },
        { merge: true }
      );
      tx.set(ref.collection('revisions').doc(), {
        at: now,
        by: 'DRIVER',
        actorUid: driverUid,
        editId: pending.editId,
        decision,
        note: resolutionNote,
        status: 'REJECTED',
      });
    }
    return {
      success: true,
      tripId,
      editId: pending.editId,
      editStatus: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
    };
  }).then(async (result) => {
    try {
      const t = (await db.collection('trips').doc(tripId).get()).data();
      if (t?.passengerUid) {
        const { sendNotificationToUser } = await import('./notificationService');
        await sendNotificationToUser(
          String(t.passengerUid),
          'PASSENGER',
          {
            title: result.editStatus === 'APPROVED' ? 'Trip change approved' : 'Trip change rejected',
            body:
              result.editStatus === 'APPROVED'
                ? 'Your requested trip change was approved.'
                : 'Your requested trip change was rejected by the driver.',
            data: { screen: 'PassengerHome', tripId },
          },
          {
            tripId,
            eventType: 'PICKUP_CHANGED',
            idempotencyKey: `TRIP_EDIT_${result.editStatus}-${tripId}-${result.editId}`,
          }
        );
      }
    } catch {
      /* non-blocking */
    }
    return result;
  });
}

/**
 * Passenger fare proposal while still searching (REQUESTED, no assigned driver).
 * Never silently changes an accepted driver's fare.
 */
export async function proposeTripFare(
  tripId: string,
  passengerUid: string,
  proposedFareZar: number
) {
  const ref = db.collection('trips').doc(tripId);
  const proposedCents = Math.round(Number(proposedFareZar) * 100);
  const growthConfig = await getGrowthConfig();
  // Read, validate and write in one transaction so a concurrent accept or offer change can never be
  // overwritten, and commission/promo records are recomputed from the new amount atomically.
  const { t, original, proposal, offerVersion } = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const t = snap.data()!;
    if (t.passengerUid !== passengerUid) {
      throw new Error('PERMISSION_DENIED: Trip ownership mismatch.');
    }
    const product = resolveBookingProduct({
      bookingType: t.bookingType,
      rideProduct: t.rideProduct,
      status: t.status,
    });
    const currentCents = Number(t.fareEstimateCents) || Math.round(Number(t.fareEstimate || 0) * 100);
    const original = currentCents / 100;
    // Minimum is anchored to the initial quote so repeated proposals cannot compound downwards.
    const minFareZar = Math.max(20, Math.ceil(initialFareCentsOf(t) * 0.7) / 100);
    const decision = evaluateFareProposalPolicy({
      product,
      status: String(t.status || ''),
      originalFareZar: original,
      proposedFareZar: proposedCents / 100,
      minFareZar,
      hasAcceptedDriver: !!t.driverUid,
    });
    if (!decision.allowed) {
      const prefix =
        decision.code === 'FARE_PROPOSAL_UNSUPPORTED' || decision.code === 'FARE_PROPOSAL_STATUS'
          ? 'FAILED_PRECONDITION'
          : 'INVALID_ARGUMENT';
      throw new Error(`${prefix}: ${decision.message || 'Fare proposal rejected.'}`);
    }
    if (t.driverUid) {
      throw new Error('FAILED_PRECONDITION: A driver already accepted this trip — the agreed fare is locked.');
    }
    if (
      t.pendingFareProposal?.status === 'PENDING' ||
      t.pendingFareProposal?.status === 'APPLIED_TO_SEARCH_OFFER'
    ) {
      const expiresAt = Number(t.pendingFareProposal?.expiresAt || 0);
      if (!expiresAt || expiresAt > Date.now()) {
        throw new Error('FAILED_PRECONDITION: A fare proposal is already active for this search.');
      }
    }
    const deps = await readFareChangeDepsInTx(tx, tripId);
    const now = Date.now();
    const offerVersion = (typeof t.offerVersion === 'number' ? t.offerVersion : 1) + 1;
    const proposalId = crypto.randomBytes(8).toString('hex');
    const proposal = {
      proposalId,
      status: 'APPLIED_TO_SEARCH_OFFER',
      originalFareZar: original,
      proposedFareZar: proposedCents / 100,
      originalFareCents: currentCents,
      proposedFareCents: proposedCents,
      offerVersion,
      requestedAt: now,
      requestedBy: passengerUid,
      expiresAt: now + 5 * 60 * 1000,
    };
    const fareFields = applyAgreedFareChangeInTx(tx, deps, {
      tripId,
      trip: t,
      newFareCents: proposedCents,
      kind: 'OFFER_PROPOSAL',
      actorUid: passengerUid,
      reason: 'Passenger fare proposal while searching',
      growthConfig,
      offerVersion,
      nowMs: now,
      reference: { proposalId },
    });
    tx.set(
      ref,
      {
        ...fareFields,
        pendingFareProposal: proposal,
        fareProposalAppliedAt: now,
        updatedAt: now,
        lastFareProposal: proposal,
      },
      { merge: true }
    );
    tx.set(ref.collection('revisions').doc(), {
      at: now,
      by: 'PASSENGER',
      actorUid: passengerUid,
      type: 'FARE_PROPOSAL',
      proposal,
    });
    return { t, original, proposal, offerVersion };
  });
  const proposalId = proposal.proposalId;
  try {
    const notified = Array.isArray(t.notifiedDriverUids) ? t.notifiedDriverUids : [];
    const { sendNotificationToUser } = await import('./notificationService');
    await Promise.all(
      notified
        .filter((uid: unknown) => typeof uid === 'string')
        .map((uid: string) =>
          sendNotificationToUser(
            uid,
            'DRIVER',
            {
              title: 'Updated fare offer',
              body: `Passenger proposed R${Number(proposedFareZar).toFixed(2)} (was R${Number(original).toFixed(2)}).`,
              data: { screen: 'DriverHome', tripId },
            },
            {
              tripId,
              eventType: 'TRIP_REQUESTED',
              idempotencyKey: `FARE_PROPOSAL-${tripId}-${proposalId}`,
            }
          ).catch(() => {})
        )
    );
  } catch {
    /* non-blocking */
  }
  return {
    success: true,
    tripId,
    proposalId,
    status: 'APPLIED_TO_SEARCH_OFFER',
    originalFareZar: original,
    proposedFareZar: proposal.proposedFareZar,
    offerVersion,
    note: 'Proposal updates the searching offer quote. Accepted trips never change silently.',
  };
}

/**
 * Passenger fare increase while searching (REQUESTED, no assigned driver).
 * Rejects decreases. Locks after acceptance via policy. Idempotent with client key.
 */
export async function increaseTripFare(
  tripId: string,
  passengerUid: string,
  increasedOfferZar: number,
  options?: { idempotencyKey?: string; clientOfferVersion?: number }
) {
  const ref = db.collection('trips').doc(tripId);
  const idempotencyKey = String(options?.idempotencyKey || '').trim();
  const increasedCents = Math.round(Number(increasedOfferZar) * 100);
  const growthConfig = await getGrowthConfig();

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
    const t = snap.data()!;
    if (t.passengerUid !== passengerUid) {
      throw new Error('PERMISSION_DENIED: Trip ownership mismatch.');
    }
    const product = resolveBookingProduct({
      bookingType: t.bookingType,
      rideProduct: t.rideProduct,
      status: t.status,
    });
    const currentCents = Number(t.fareEstimateCents) || Math.round(Number(t.fareEstimate || 0) * 100);
    const current = currentCents / 100;
    const offerVersion = typeof t.offerVersion === 'number' ? t.offerVersion : 1;
    const originalBase = initialFareCentsOf(t) / 100;

    if (idempotencyKey && t.lastFareIncrease?.idempotencyKey === idempotencyKey) {
      return { replay: true as const, t, current, offerVersion, originalBase };
    }

    const decision = evaluateFareIncreasePolicy({
      product,
      status: String(t.status || ''),
      currentOfferZar: current,
      increasedOfferZar: increasedCents / 100,
      hasAcceptedDriver: !!t.driverUid,
      offerVersion,
      clientOfferVersion: options?.clientOfferVersion,
    });
    if (!decision.allowed) {
      const prefix =
        decision.code === 'FARE_INCREASE_UNSUPPORTED' ||
        decision.code === 'FARE_INCREASE_PRODUCT' ||
        decision.code === 'FARE_INCREASE_STATUS' ||
        decision.code === 'FARE_INCREASE_STALE_VERSION'
          ? 'FAILED_PRECONDITION'
          : 'INVALID_ARGUMENT';
      throw new Error(`${prefix}: ${decision.message || 'Fare increase rejected.'}`);
    }
    if (t.driverUid) {
      throw new Error('FAILED_PRECONDITION: A driver already accepted this trip — the agreed fare is locked.');
    }

    const deps = await readFareChangeDepsInTx(tx, tripId);
    const now = Date.now();
    const increaseId = crypto.randomBytes(8).toString('hex');
    const nextVersion = offerVersion + 1;
    const record = {
      increaseId,
      status: 'APPLIED_TO_SEARCH_OFFER',
      originalFareZar: originalBase,
      previousOfferZar: current,
      increasedOfferZar: increasedCents / 100,
      amountIncreasedZar: (increasedCents - currentCents) / 100,
      previousOfferCents: currentCents,
      increasedOfferCents: increasedCents,
      requestedAt: now,
      requestedBy: passengerUid,
      offerVersion: nextVersion,
      idempotencyKey: idempotencyKey || null,
    };
    const history = Array.isArray(t.fareIncreaseHistory) ? [...t.fareIncreaseHistory] : [];
    history.push(record);
    const fareFields = applyAgreedFareChangeInTx(tx, deps, {
      tripId,
      trip: t,
      newFareCents: increasedCents,
      kind: 'OFFER_INCREASE',
      actorUid: passengerUid,
      reason: 'Passenger increased offer while searching',
      growthConfig,
      offerVersion: nextVersion,
      nowMs: now,
      reference: { increaseId, idempotencyKey: idempotencyKey || null },
    });
    tx.set(
      ref,
      {
        ...fareFields,
        originalFareEstimate: originalBase,
        lastFareIncrease: record,
        fareIncreaseHistory: history.slice(-20),
        fareIncreaseAppliedAt: now,
        updatedAt: now,
      },
      { merge: true }
    );
    tx.set(ref.collection('revisions').doc(), {
      at: now,
      by: 'PASSENGER',
      actorUid: passengerUid,
      type: 'FARE_INCREASE',
      record,
    });
    return { replay: false as const, t, current, offerVersion, originalBase, record };
  });

  const { t, current, originalBase } = outcome;
  if (outcome.replay) {
    const last = t.lastFareIncrease;
    return {
      success: true,
      tripId,
      increaseId: last.increaseId,
      status: 'APPLIED_TO_SEARCH_OFFER',
      originalFareZar: originalBase,
      previousOfferZar: last.previousOfferZar ?? current,
      increasedOfferZar: last.increasedOfferZar ?? current,
      amountIncreasedZar: last.amountIncreasedZar ?? 0,
      offerVersion: last.offerVersion ?? outcome.offerVersion,
      suggestions: suggestFareIncreaseSteps(last.increasedOfferZar ?? current),
      idempotentReplay: true,
      note: 'Duplicate increase request replayed safely. Accepted trips never change silently.',
    };
  }
  const { increaseId, offerVersion: nextVersion, increasedOfferZar: increased, amountIncreasedZar: amountIncreased } =
    outcome.record;

  try {
    const notified = Array.isArray(t.notifiedDriverUids) ? t.notifiedDriverUids : [];
    const { sendNotificationToUser, notifyTripRequested } = await import('./notificationService');
    if (notified.length > 0) {
      await Promise.all(
        notified
          .filter((uid: unknown) => typeof uid === 'string')
          .map((uid: string) =>
            sendNotificationToUser(
              uid,
              'DRIVER',
              {
                title: 'Higher passenger offer',
                body: `Offer updated to R${increased.toFixed(2)} (was R${current.toFixed(2)}).`,
                data: { screen: 'DriverHome', tripId, offerVersion: String(nextVersion) },
              },
              {
                tripId,
                eventType: 'TRIP_REQUESTED',
                idempotencyKey: `FARE_INCREASE-${tripId}-${increaseId}`,
              }
            ).catch(() => {})
          )
      );
    } else {
      // No drivers were in range earlier — re-run dispatch with the higher offer.
      await notifyTripRequested(tripId, passengerUid, String(t.pickupLocation?.address || ''), {
        rideCategory: t.rideCategory ?? t.vehicleType ?? null,
        pickupLatitude: t.pickupLocation?.latitude ?? null,
        pickupLongitude: t.pickupLocation?.longitude ?? null,
      });
    }
    await sendNotificationToUser(
      passengerUid,
      'PASSENGER',
      {
        title: 'Offer increased',
        body: `Your new offer of R${increased.toFixed(2)} was sent to eligible drivers.`,
        data: { screen: 'PassengerHome', tripId },
      },
      {
        tripId,
        eventType: 'FARE_OFFER_INCREASED',
        idempotencyKey: `FARE_INCREASE_PASSENGER-${tripId}-${increaseId}`,
      }
    ).catch(() => {});
  } catch {
    /* non-blocking */
  }

  return {
    success: true,
    tripId,
    increaseId,
    status: 'APPLIED_TO_SEARCH_OFFER',
    originalFareZar: originalBase,
    previousOfferZar: current,
    increasedOfferZar: increased,
    amountIncreasedZar: amountIncreased,
    offerVersion: nextVersion,
    suggestions: suggestFareIncreaseSteps(increased),
    idempotentReplay: false,
    note: 'Increased offer updates the active search quote. A higher offer does not guarantee acceptance. Accepted trips never change silently.',
  };
}

/**
 * Sanitized trip detail for passenger or assigned driver.
 * Never returns pickup PIN, pin hash, or other secure material.
 */
export async function getTripForRequester(tripId: string, requesterUid: string) {
  const id = String(tripId || '').trim();
  if (!id) throw new Error('INVALID_ARGUMENT: Valid tripId is required.');

  const snap = await db.collection('trips').doc(id).get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;

  const isPassenger = data.passengerUid === requesterUid;
  const isDriver = !!data.driverUid && data.driverUid === requesterUid;
  if (!isPassenger && !isDriver) {
    throw new Error('PERMISSION_DENIED: Only the passenger or assigned driver can view this trip.');
  }
  if (shouldRevokeTravellerContact(data.status) || data.travellerContactRevokePending === true) {
    await revokeTravellerContact(id, `TERMINAL_SWEEP_${String(data.status || 'UNKNOWN')}`);
  }

  const bookingProduct = resolveBookingProduct({
    bookingType: data.bookingType,
    rideProduct: data.rideProduct,
    status: data.status,
    serviceLine: data.serviceLine,
    serviceType: data.serviceType,
  });
  const lifecycleStage = deriveLifecycleStage({
    status: data.status,
    assignmentStatus: data.assignmentStatus,
    driverUid: data.driverUid,
  });
  const actorRole: 'PASSENGER' | 'DRIVER' = isPassenger ? 'PASSENGER' : 'DRIVER';
  const cancelDecision = evaluateCancelPolicy({
    product: bookingProduct,
    status: String(data.status || ''),
    actorRole,
    actorUid: requesterUid,
    ownerUid: data.passengerUid,
    driverUid: data.driverUid ?? null,
    assignmentStatus: data.assignmentStatus ?? null,
    paymentStatus: data.paymentStatus ?? null,
  });
  const editProbe = evaluateEditPolicy({
    product: bookingProduct,
    status: String(data.status || ''),
    actorRole: 'PASSENGER',
    actorUid: isPassenger ? requesterUid : String(data.passengerUid || ''),
    ownerUid: data.passengerUid,
    driverUid: data.driverUid ?? null,
    requestedFields: ['pickupLocation'],
    hasPendingEdit: data.pendingEdit?.status === 'PENDING_DRIVER_APPROVAL',
  });
  const fareProposalProbe = evaluateFareProposalPolicy({
    product: bookingProduct,
    status: String(data.status || ''),
    originalFareZar: Number(data.fareEstimate || 0) || 100,
    proposedFareZar: Math.max(20, (Number(data.fareEstimate || 0) || 100) * 0.85),
    hasAcceptedDriver: !!data.driverUid,
  });
  const currentOffer = Number(data.fareEstimate || 0) || 100;
  const fareIncreaseProbe = evaluateFareIncreasePolicy({
    product: bookingProduct,
    status: String(data.status || ''),
    currentOfferZar: currentOffer,
    increasedOfferZar: currentOffer + 10,
    hasAcceptedDriver: !!data.driverUid,
  });
  return {
    tripId: id,
    status: data.status ?? null,
    passengerUid: data.passengerUid ?? null,
    driverUid: data.driverUid ?? null,
    bookingProduct,
    rideProduct: data.rideProduct ?? null,
    serviceType: data.serviceType ?? null,
    vehicleType: data.vehicleType ?? null,
    rideCategory: data.rideCategory ?? null,
    paymentMethod: data.paymentMethod ?? null,
    paymentStatus: data.paymentStatus ?? null,
    fare: data.fare ?? null,
    fareBreakdown: data.fareBreakdown ?? null,
    estimatedFare: data.estimatedFare ?? null,
    distanceKm: data.distanceKm ?? null,
    durationMinutes: data.durationMinutes ?? null,
    pickupLocation: data.pickupLocation ?? null,
    destination: data.destination ?? null,
    stops: Array.isArray(data.stops) ? data.stops : [],
    passengerCount: data.passengerCount ?? null,
    notes: data.notes ?? null,
    createdAt: data.createdAt ?? null,
    acceptedAt: data.acceptedAt ?? null,
    arrivedAt: data.arrivedAt ?? null,
    startedAt: data.startedAt ?? null,
    completedAt: data.completedAt ?? null,
    cancelledAt: data.cancelledAt ?? null,
    cancelReason: data.cancelReason ?? null,
    cancelledBy: data.cancelledBy ?? null,
    rating: data.rating ?? null,
    driverRating: data.driverRating ?? null,
    passengerRating: data.passengerRating ?? null,
    otpVerified: data.otpVerified === true,
    otpVerifiedAt: data.otpVerifiedAt ?? null,
    updatedAt: data.updatedAt ?? null,
    assignmentStatus: data.assignmentStatus ?? null,
    bookingType: data.bookingType ?? null,
    bookedForOther: data.bookedForOther === true,
    travellerName: data.bookedForOther === true && typeof data.travellerName === 'string' ? data.travellerName : null,
    travellerPhoneLast4:
      data.bookedForOther === true && typeof data.travellerPhoneLast4 === 'string' ? data.travellerPhoneLast4 : null,
    travellerNotifyStatus: data.travellerNotifyStatus ?? null,
    travellerNotifyNote: data.travellerNotifyNote ?? null,
    fareEstimate: data.fareEstimate ?? null,
    fareEstimateCents: data.fareEstimateCents ?? null,
    lifecycleStage,
    pendingEdit: data.pendingEdit ?? null,
    pendingFareProposal: data.pendingFareProposal ?? null,
    lastFareIncrease: data.lastFareIncrease ?? null,
    fareIncreaseHistory: Array.isArray(data.fareIncreaseHistory)
      ? data.fareIncreaseHistory.slice(-12)
      : [],
    offerVersion: typeof data.offerVersion === 'number' ? data.offerVersion : 1,
    originalFareEstimate: data.originalFareEstimate ?? null,
    fareIncreaseSuggestions: isPassenger ? suggestFareIncreaseSteps(currentOffer) : [],
    scheduledFor: data.scheduledFor ?? null,
    bookingDateTime: {
      bookingType: data.bookingType ?? null,
      requestedAt: data.createdAt ?? null,
      scheduledFor: data.scheduledFor ?? null,
      acceptedAt: data.acceptedAt ?? null,
      arrivedAt: data.arrivedAt ?? null,
      startedAt: data.startedAt ?? null,
      completedAt: data.completedAt ?? null,
      timeZone: 'Africa/Johannesburg',
    },
    permittedActions: {
      canCancel: cancelDecision.allowed,
      cancelCode: cancelDecision.code ?? null,
      canEdit: isPassenger && editProbe.allowed,
      editableFields: isPassenger ? editProbe.editableFields ?? [] : [],
      canProposeFare: isPassenger && fareProposalProbe.allowed,
      fareProposalCode: fareProposalProbe.code ?? null,
      canIncreaseFare: isPassenger && fareIncreaseProbe.allowed,
      fareIncreaseCode: fareIncreaseProbe.code ?? null,
    },
  };
}

/** Structured trip receipt for passenger Activity / share. */
export async function getTripReceipt(tripId: string, requesterUid: string) {
  const snap = await db.collection('trips').doc(tripId).get();
  if (!snap.exists) throw new Error('NOT_FOUND: Trip not found.');
  const data = snap.data()!;
  const isPassenger = data.passengerUid === requesterUid;
  const isDriver = data.driverUid === requesterUid;
  if (!isPassenger && !isDriver) {
    throw new Error('PERMISSION_DENIED: Only the passenger or assigned driver can view this receipt.');
  }
  if (data.status !== 'COMPLETED') {
    throw new Error('FAILED_PRECONDITION: Receipt is available after trip completion.');
  }

  let driverInfo: Record<string, unknown> | null = null;
  if (data.driverUid) {
    const dSnap = await db.collection('users').doc(data.driverUid).get();
    if (dSnap.exists) {
      const d = dSnap.data()!;
      const vehicle = d.vehicleInfo ?? {};
      driverInfo = {
        driverUid: data.driverUid,
        displayName: d.fullName || d.displayName || null,
        vehicleMake: vehicle.make ?? null,
        vehicleModel: vehicle.model ?? null,
        vehicleColor: vehicle.color ?? null,
        vehiclePlate: vehicle.registrationNumber ?? null,
      };
    }
  }

  const baseFareCents =
    typeof data.fareEstimateCents === 'number'
      ? data.fareEstimateCents
      : typeof data.fareEstimate === 'number'
        ? Math.round(data.fareEstimate * 100)
        : 0;
  const waitingChargesCents = typeof data.waitingChargesCents === 'number' ? data.waitingChargesCents : 0;
  const tipCents = typeof data.tipCents === 'number' ? data.tipCents : 0;
  const finalFareCents =
    typeof data.finalFareCents === 'number'
      ? data.finalFareCents
      : baseFareCents + waitingChargesCents;
  const totalCents = finalFareCents + tipCents;
  const receipt = (data.receipt as Record<string, unknown>) || {};
  /** Paid only when the driver confirmed the cash or a provider/wallet status confirms — never COMPLETED alone. */
  const receiptKind = receiptKindOf(data);
  const isPaidReceipt = receiptKind !== 'UNPAID';
  const payment = await receiptPaymentDetails(tripId, data, receipt, finalFareCents, isPassenger);

  return {
    tripId,
    tripNumber: tripId,
    status: data.status,
    currency: 'ZAR',
    pickup: data.pickupLocation ?? null,
    destination: data.destination ?? null,
    stops: Array.isArray(data.stops) ? data.stops : [],
    createdAt: data.createdAt ?? null,
    acceptedAt: data.acceptedAt ?? null,
    arrivedAt: data.arrivedAt ?? null,
    startedAt: data.startedAt ?? null,
    completedAt: data.completedAt ?? null,
    distanceKm: typeof data.distanceKm === 'number' ? data.distanceKm : null,
    baseFareCents,
    waitingChargesCents,
    tipCents,
    tipCollectionStatus: data.tipCollectionStatus ?? null,
    tipPaymentStatus: data.tipPaymentStatus ?? null,
    tipSubmittedAt: data.tipSubmittedAt ?? null,
    finalFareCents,
    totalCents,
    paymentMethod: data.paymentMethod ?? 'CASH',
    paymentProvider: data.paymentProvider ?? null,
    paymentStatus: data.paymentStatus ?? 'UNPAID',
    paymentSandboxNote: data.paymentSandboxNote ?? null,
    isPaidReceipt,
    receiptKind,
    paidReceiptNote: isPaidReceipt
      ? receiptKind === 'SANDBOX_PAID'
        ? 'Sandbox/TEST payment confirmation — not live bank settlement.'
        : 'Payment confirmed for this receipt.'
      : 'Payment not confirmed — this is not a paid receipt.',
    driver: driverInfo,
    receipt,
    payment,
    shareText: buildReceiptShareText({
      tripId,
      pickup: data.pickupLocation?.address,
      destination: data.destination?.address,
      baseFareCents,
      waitingChargesCents,
      tipCents,
      totalCents,
      paymentMethod: payment.methodLabel,
      paymentStatus: data.paymentStatus ?? 'UNPAID',
      completedAt: data.completedAt,
      receiptKind,
      discountCents: payment.discountCents,
      tokensUsed: payment.elitePay?.tokensUsed ?? null,
    }),
  };
}

const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/**
 * Receipt payment block, read only from authoritative records: the trip financial snapshot, the
 * Elite Pay ledger and the verified Paystack record. Token and wallet detail is for the passenger;
 * the driver sees ZAR only.
 */
async function receiptPaymentDetails(
  tripId: string,
  data: Record<string, any>,
  receipt: Record<string, any>,
  finalFareCents: number,
  forPassenger: boolean
) {
  const rail = paymentRailOf(data);
  const confirmation = paymentConfirmationOf(data);
  const originalFareCents = intOrNull(receipt.originalFareCents) ?? intOrNull(receipt.baseFareCents) ?? finalFareCents;
  const discountCents = intOrNull(receipt.promoDiscountCents) ?? 0;
  const finalPayableCents =
    intOrNull(receipt.passengerPayableCents) ?? intOrNull(data.passengerPayableCents) ?? finalFareCents;

  let transactionReference: string | null = null;
  let elitePay: Record<string, any> | null = null;
  let cash: Record<string, any> | null = null;
  let provider: Record<string, any> | null = null;

  if (rail === 'ELITE_PAY') {
    const capturedCents = intOrNull(data.elitePayCapturedCents) ?? 0;
    const rows = (await db.collection('elitePayLedger').where('tripId', '==', tripId).limit(50).get()).docs;
    const capture = rows.find((d) => d.id === `CAPTURE_${tripId}`);
    transactionReference = capture ? capture.id : null;
    const refundedCents = rows
      .filter((d) => d.data().type === 'TOKEN_REFUND')
      .reduce((sum, d) => sum + (intOrNull(d.data().balanceDeltaCents) ?? 0), 0);
    if (forPassenger) {
      const wallet = await getEliteWallet(String(data.passengerUid)).catch(() => null);
      elitePay = {
        tokensUsed: (capturedCents / TOKEN_VALUE_CENTS).toFixed(2),
        tokenValueCents: TOKEN_VALUE_CENTS,
        conversionNote: `1 token = R${(TOKEN_VALUE_CENTS / 100).toFixed(2)}`,
        capturedCents,
        shortfallCents: intOrNull(data.elitePayShortfallCents) ?? 0,
        refundedCents,
        refundedTokens: (refundedCents / TOKEN_VALUE_CENTS).toFixed(2),
        walletAvailableCents: wallet ? wallet.availableCents : null,
        walletAvailableTokens: wallet ? wallet.availableTokensDisplay : null,
        walletBalanceNote: 'Current Elite Pay balance at the time this receipt was opened.',
      };
    } else {
      elitePay = { capturedCents, shortfallCents: intOrNull(data.elitePayShortfallCents) ?? 0, refundedCents };
    }
  } else if (rail === 'CASH') {
    cash = {
      amountToCollectCents: finalPayableCents,
      collectionStatus: confirmation.state === 'CASH_COLLECTED' ? 'COLLECTED' : 'DUE',
    };
  } else {
    const reference = typeof data.paymentReference === 'string' ? data.paymentReference.trim() : '';
    transactionReference = reference || null;
    if (reference) {
      const tx = await db.collection('paystack_transactions').doc(reference).get();
      const t = tx.exists ? tx.data()! : null;
      provider = {
        providerReference: reference,
        providerStatus: t?.status ?? 'UNKNOWN',
        verifiedAmountCents: t?.status === 'SUCCESS' ? intOrNull(t.amountCents) : null,
        mode: t?.mode ?? null,
      };
    } else {
      provider = { providerReference: null, providerStatus: 'NOT_STARTED', verifiedAmountCents: null, mode: null };
    }
  }

  return {
    rail,
    methodLabel: paymentRailLabel(rail),
    confirmation,
    currency: 'ZAR',
    originalFareCents,
    discountCents,
    finalPayableCents,
    transactionReference,
    elitePay,
    cash,
    provider,
  };
}

function buildReceiptShareText(p: {
  tripId: string;
  pickup?: string;
  destination?: string;
  baseFareCents: number;
  waitingChargesCents: number;
  tipCents: number;
  totalCents: number;
  paymentMethod: string;
  paymentStatus: string;
  completedAt?: number;
  receiptKind?: string;
  discountCents?: number;
  tokensUsed?: string | null;
}): string {
  const zar = (c: number) => `R${(c / 100).toFixed(2)}`;
  const when =
    typeof p.completedAt === 'number' ? new Date(p.completedAt).toISOString() : '';
  const kindNote =
    p.receiptKind === 'UNPAID'
      ? 'Payment not confirmed'
      : p.receiptKind === 'SANDBOX_PAID'
        ? 'TEST/sandbox payment'
        : null;
  return [
    'Elite Go trip receipt',
    `Trip: ${p.tripId}`,
    when ? `Completed: ${when}` : null,
    p.pickup ? `Pickup: ${p.pickup}` : null,
    p.destination ? `Destination: ${p.destination}` : null,
    `Base fare: ${zar(p.baseFareCents)}`,
    p.waitingChargesCents > 0 ? `Waiting: ${zar(p.waitingChargesCents)}` : null,
    p.tipCents > 0 ? `Tip: ${zar(p.tipCents)}` : null,
    p.discountCents && p.discountCents > 0 ? `Discount: -${zar(p.discountCents)}` : null,
    `Total: ${zar(p.totalCents)}`,
    `Payment: ${p.paymentMethod} (${p.paymentStatus})`,
    p.tokensUsed ? `Tokens used: ${p.tokensUsed} (1 token = R2.50)` : null,
    kindNote,
  ]
    .filter(Boolean)
    .join('\n');
}

export function mapApiError(error: any, res: import('express').Response): void {
  const msg = error?.message || '';
  if (typeof error?.status === 'number' && typeof error?.code === 'string') {
    res.status(error.status).json({
      error: msg.replace(/^[A-Z_]+: /, ''),
      code: error.code,
      ...(Array.isArray(error.reasons) ? { reasons: error.reasons } : {}),
      ...(error.details && typeof error.details === 'object' ? error.details : {}),
    });
  } else if (msg.startsWith('NOT_FOUND')) {
    res.status(404).json({ error: msg.replace('NOT_FOUND: ', '') });
  } else if (msg.startsWith('PERMISSION_DENIED')) {
    res.status(403).json({ error: msg.replace('PERMISSION_DENIED: ', '') });
  } else if (msg.startsWith('FAILED_PRECONDITION') || msg.startsWith('INVALID_ARGUMENT')) {
    res.status(400).json({ error: msg.replace(/^[A-Z_]+: /, '') });
  } else {
    // Unexpected failures can carry internal detail (Firestore, stack text); log it, never show it.
    console.error('[trip] Unexpected trip operation failure:', msg || error);
    res.status(500).json({ error: 'Something went wrong with this trip. Please try again.' });
  }
}

// silence unused import warning for FieldValue if not used in this module
void FieldValue;
