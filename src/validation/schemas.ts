import { z } from 'zod';

export const sosSchema = z.object({
  tripId: z.string().optional().nullable(),
  currentLocation: z.object({
    latitude: z.number(),
    longitude: z.number()
  }).optional().nullable(),
  requestId: z.string().min(1, "Valid requestId is required")
});

export const generateTripShareSchema = z.object({
  tripId: z.string().min(1, "Valid tripId is required"),
  contactId: z.string().min(1, "Valid contactId is required"),
  rawToken: z.string().min(1, "Valid rawToken is required"),
  idempotencyKey: z.string().min(1, "Valid idempotencyKey is required")
});

export const verifyPinSchema = z.object({
  tripId: z.string().min(1, "Valid tripId is required"),
  pin: z.string().regex(/^\d{4}$/, "4-digit pickup PIN is required")
});

export const verifyQrSchema = z.object({
  tripId: z.string().min(1, "Valid tripId is required"),
  // Raw 256-bit base64url token, or the scanned payload "EGPQ1.<token>".
  token: z.string().min(43, "Scanned QR is required").max(60)
});

const locationSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  pickupNotes: z.string().max(200).optional()
});

const stopSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
});

export const createTripSchema = z.object({
  pickupLocation: locationSchema,
  destination: locationSchema,
  /** Intermediate stops — max 5 in addition to pickup and destination */
  stops: z.array(stopSchema).max(5).optional(),
  /** Required server quote id from POST /passenger/fare-quote */
  fareQuoteId: z.string().min(8).max(64),
  /** Ignored client hint. New bookings lock the fare from fareQuoteId only. */
  fareEstimate: z.number().min(0).max(100000).optional(),
  /** Ride Now categories — keep legacy ids; map Send → Elite Courier on client */
  rideCategory: z
    .enum([
      'standard',
      'faster',
      'priority',
      'female_only',
      'xl',
      'comfort',
      'van',
      'premium',
      'send',
    ])
    .optional(),
  distanceKm: z.number().min(0).max(2000).optional(),
  routeIsEstimated: z.boolean().optional(),
  passengerCount: z.number().int().min(1).max(7).optional(),
  /** LOCAL vs CITY_TO_CITY; server may also infer from distance */
  tripCategory: z.enum(['LOCAL', 'CITY_TO_CITY']).optional(),
  bookingType: z.enum(['NOW', 'SCHEDULED']).optional(),
  /** Required when bookingType is SCHEDULED — epoch ms in the future */
  scheduledFor: z.number().int().positive().optional(),
  /** Product variant for scheduled / advanced bookings */
  rideProduct: z.enum(['STANDARD', 'SHARE', 'CITY_TO_CITY']).optional(),
  seatsRequested: z.number().int().min(1).max(3).optional(),
  departureCity: z.string().min(2).max(80).optional(),
  destinationCity: z.string().min(2).max(80).optional(),
  luggageCount: z.number().int().min(0).max(10).optional(),
  luggageNotes: z.string().max(400).optional(),
  quietCabin: z.boolean().optional(),
  recurringWeekly: z.boolean().optional(),
  specialTravelInstructions: z.string().max(400).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
  /** CASH (default), ELECTRONIC (PayShap / Card) or TOKENS (Elite Pay wallet) */
  paymentMethod: z.enum(['CASH', 'ELECTRONIC', 'TOKENS']).optional(),
  /** Required when paymentMethod is ELECTRONIC */
  paymentProvider: z.enum(['PAYSHAP', 'CARD']).optional(),
  /** Optional tokenized saved payment method id (server-verified; never raw card data) */
  paymentMethodId: z.string().min(1).max(128).optional(),
  /** Optional pre-authorized Paystack transaction reference (server-verified) */
  paymentAuthorizationReference: z.string().min(4).max(128).optional(),
  /** Promo code — reserved atomically at booking; an ineligible code rejects the booking. */
  promoCode: z.string().trim().min(3).max(32).optional(),
  /** True when the account holder is booking for a different traveller. Owner remains the authenticated passenger. */
  bookedForOther: z.boolean().optional(),
  travellerName: z.string().trim().min(2).max(80).optional(),
  travellerPhone: z.string().trim().min(9).max(20).optional(),
}).refine((b) => b.bookingType !== 'SCHEDULED' || (typeof b.scheduledFor === 'number' && b.scheduledFor > Date.now()), {
  message: 'scheduledFor must be a future timestamp when bookingType is SCHEDULED'
}).refine((b) => b.paymentMethod !== 'ELECTRONIC' || !!b.paymentProvider, {
  message: 'paymentProvider (PAYSHAP or CARD) is required when paymentMethod is ELECTRONIC'
}).refine((b) => b.rideProduct !== 'SHARE' || (typeof b.seatsRequested === 'number' && b.seatsRequested >= 1), {
  message: 'seatsRequested is required for SHARE rides'
}).refine((b) => b.rideProduct !== 'CITY_TO_CITY' || !!b.departureCity && !!b.destinationCity, {
  message: 'departureCity and destinationCity are required for CITY_TO_CITY'
}).refine((b: any) => !('cardNumber' in b || 'pan' in b || 'cvv' in b || 'cvc' in b), {
  message: 'Raw card numbers and CVV values are forbidden'
}).refine((b) => b.bookedForOther !== true || (!!b.travellerName && !!b.travellerPhone), {
  message: 'travellerName and travellerPhone are required when bookedForOther is true'
});

/** Preset tip amounts in cents — 0 = no tip; common R5/R10/R20/R30/R50 */
export const ALLOWED_TIP_CENTS = [0, 500, 1000, 2000, 3000, 5000] as const;

export const tipTripSchema = z.object({
  tipCents: z.number().int().refine((v) => (ALLOWED_TIP_CENTS as readonly number[]).includes(v), {
    message: `tipCents must be one of ${ALLOWED_TIP_CENTS.join(', ')}`
  }),
  /** CASH tip pending driver confirm, or ELECTRONIC sandbox — defaults from trip.paymentMethod */
  tipMethod: z.enum(['CASH', 'ELECTRONIC']).optional()
});

export const changePickupSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  pickupNotes: z.string().max(200).optional()
});

export const cancelTripSchema = z.object({
  /** Deprecated — ignored; role is resolved from the authenticated user profile. */
  role: z.enum(['PASSENGER', 'DRIVER']).optional(),
  reasonCode: z.string().max(64).optional(),
  reasonNote: z.string().max(300).optional()
});

const tripEditLocationSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  pickupNotes: z.string().max(200).optional(),
});

export const tripEditRequestSchema = z.object({
  pickupLocation: tripEditLocationSchema.optional(),
  destination: z.object({
    address: z.string().min(1).max(300),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }).optional(),
  scheduledFor: z.number().int().positive().optional(),
  passengerCount: z.number().int().min(1).max(7).optional(),
  rideCategory: z.enum(['standard', 'faster', 'priority', 'female_only', 'xl', 'comfort', 'van', 'premium']).optional(),
  /** Full replacement list of intermediate stops in travel order (empty array removes all stops). */
  stops: z.array(stopSchema).max(5).optional(),
  /** Passenger approval of a revised fare returned by a previous edit request. */
  revisedQuoteId: z.string().min(8).max(64).optional(),
  reason: z.string().max(240).optional(),
}).refine((b) =>
  !!b.pickupLocation || !!b.destination || typeof b.scheduledFor === 'number' || typeof b.passengerCount === 'number' || !!b.rideCategory || Array.isArray(b.stops),
  { message: 'At least one editable field is required.' }
);

export const tripEditDecisionSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  note: z.string().max(240).optional(),
});

export const tripFareProposalSchema = z.object({
  proposedFareZar: z.number().positive().max(50000),
});

export const tripFareIncreaseSchema = z.object({
  increasedOfferZar: z.number().positive().max(50000),
  idempotencyKey: z.string().min(8).max(128).optional(),
  offerVersion: z.number().int().positive().optional(),
});

const eliteSendLocationEditSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  notes: z.string().max(200).optional(),
});

export const eliteSendEditRequestSchema = z.object({
  collection: eliteSendLocationEditSchema.optional(),
  delivery: eliteSendLocationEditSchema.optional(),
  parcelNotes: z.string().max(400).optional(),
  recipientName: z.string().max(120).optional(),
  recipientPhone: z.string().max(32).optional(),
  reason: z.string().max(240).optional(),
}).refine(
  (b) =>
    !!b.collection ||
    !!b.delivery ||
    typeof b.parcelNotes === 'string' ||
    typeof b.recipientName === 'string' ||
    typeof b.recipientPhone === 'string',
  { message: 'At least one editable field is required.' }
);

export const fareQuoteSchema = z.object({
  pickup: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    address: z.string().max(300).optional()
  }),
  destination: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    address: z.string().max(300).optional()
  }),
  stops: z
    .array(
      z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        address: z.string().max(300).optional()
      })
    )
    .max(5)
    .optional(),
  distanceKm: z.number().min(0).max(2000),
  routeIsEstimated: z.boolean().optional(),
  selectedCategory: z
    .enum(['standard', 'faster', 'priority', 'female_only', 'xl', 'comfort', 'van', 'premium'])
    .optional(),
  passengerCount: z.number().int().min(1).max(7).optional(),
  /** Requested pickup time (epoch ms) for scheduled rides and future estimates. */
  scheduledAt: z.number().int().positive().optional(),
  rideProduct: z.enum(['STANDARD', 'SHARE', 'CITY_TO_CITY']).optional(),
  promoCode: z.string().trim().min(3).max(32).optional(),
  paymentMethod: z.enum(['CASH', 'ELECTRONIC', 'TOKENS']).optional(),
  paymentProvider: z.enum(['CARD', 'PAYSHAP']).nullable().optional(),
  paymentOption: z.string().trim().max(32).optional(),
});

export const rejectDriverSchema = z.object({
  rejectionReason: z.string().min(1, "Valid rejection reason is required")
});

export const updatePassengerStatusSchema = z.object({
  newStatus: z.enum(["ACTIVE", "SUSPENDED"]),
  reason: z.string().min(3).max(500).optional()
});

export const updateDriverAccountStatusSchema = z.object({
  // Must match adminController.updateDriverAccountStatus allowedStatuses (M18).
  newStatus: z.enum(["ACTIVE", "SUSPENDED", "RESTRICTED", "DISABLED", "UNDER_REVIEW"]),
  reason: z.string().min(3).max(500),
});

export const updateSafetyIncidentStatusSchema = z.object({
  newStatus: z.enum(["SUBMITTED", "DELIVERY_PENDING", "DELIVERED", "ACKNOWLEDGED", "INVESTIGATING", "RESOLVED", "CLOSED"]),
  assignedToUid: z.string().trim().min(1).max(128).optional(),
  investigationNote: z.string().trim().max(2000).optional(),
});

export const updateSupportCaseStatusSchema = z.object({
  newStatus: z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"])
});

export const broadcastNotificationSchema = z.object({
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  targetAudience: z.enum(["ALL", "PASSENGERS", "DRIVERS"]).default("ALL")
});

export const registerDeviceTokenSchema = z.object({
  token: z.string().min(10).max(512, "FCM token too long"),
  platform: z.enum(["ANDROID", "IOS", "WEB", "UNKNOWN"]).default("ANDROID"),
  /** Previous token from this device. Deactivated for this user only. */
  replacedToken: z.string().min(10).max(512).optional()
});

export const deregisterDeviceTokenSchema = z.object({
  token: z.string().min(10).max(512, "FCM token too long")
});

const journeyPointSchema = z.object({
  address: z.string().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

export const createDriverJourneySchema = z.object({
  journeyType: z.enum(['LOCAL', 'TOWN', 'PROVINCE']),
  origin: journeyPointSchema,
  destination: journeyPointSchema,
  pickupPoint: journeyPointSchema.optional(),
  dropoffPoint: journeyPointSchema.optional(),
  stops: z.array(journeyPointSchema).max(8).optional(),
  departureAt: z.number().int().positive(),
  estimatedArrivalAt: z.number().int().positive().optional(),
  totalSeats: z.number().int().min(1).max(14),
  pricePerSeatZar: z.number().min(5).max(5000),
  luggageAllowance: z.string().max(120).optional(),
  vehicleSummary: z.string().max(160).optional(),
  departureProvince: z.string().max(80).optional(),
  destinationProvince: z.string().max(80).optional(),
  recurringWeekly: z.boolean().optional(),
  paymentMethods: z.array(z.enum(['CASH', 'ELECTRONIC'])).optional(),
  publish: z.boolean().optional(),
});

export const requestSeatBookingSchema = z.object({
  journeyId: z.string().min(8).max(64),
  seatsRequested: z.number().int().min(1).max(6).optional(),
  pickupPoint: journeyPointSchema.optional(),
  dropoffPoint: journeyPointSchema.optional(),
  luggageNotes: z.string().max(200).optional(),
  paymentMethod: z.enum(['CASH', 'ELECTRONIC']).optional(),
  /** Required when detour surcharge raises the fare above published seat total. */
  acceptedAgreedPriceZar: z.number().positive().max(50000).optional(),
  /** Replay-safe client key; identical key returns the prior booking. */
  idempotencyKey: z.string().min(8).max(128).optional(),
});

export const journeyStatusSchema = z.object({
  status: z.enum(['DRAFT', 'BOOKING_OPEN', 'PAUSED', 'FULL', 'CONFIRMED', 'DEPARTED', 'COMPLETED', 'CANCELLED']),
});

export const verifyJourneyCodeSchema = z.object({
  code: z.string().regex(/^\d{4}$/, '4-digit code required'),
});

export const updateDriverJourneySchema = z.object({
  stops: z.array(journeyPointSchema).max(8).optional(),
  luggageAllowance: z.string().max(120).optional(),
  vehicleSummary: z.string().max(160).optional(),
  pickupPoint: journeyPointSchema.optional(),
  dropoffPoint: journeyPointSchema.optional(),
  estimatedArrivalAt: z.number().int().positive().optional(),
  totalSeats: z.number().int().min(1).max(14).optional(),
  pricePerSeatZar: z.number().min(5).max(5000).optional(),
});

export const acceptJourneyPriceSchema = z.object({
  acceptedPricePerSeatZar: z.number().min(5).max(5000),
});

/** Driver bank destination — account number is accepted once, stored encrypted, and never returned in full. */
export const driverBankPayoutDestinationSchema = z.object({
  accountHolderName: z.string().trim().min(2).max(80),
  bankName: z.string().trim().min(2).max(80),
  bankCode: z.string().trim().regex(/^\d{3,10}$/, 'bankCode must be the numeric bank or branch code'),
  accountNumber: z.string().trim().regex(/^\d{6,16}$/, 'accountNumber must be 6 to 16 digits'),
  accountType: z.enum(['personal', 'business']),
  branchCode: z.string().trim().regex(/^\d{3,10}$/).optional(),
});
