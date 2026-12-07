/**
 * Authoritative edit/cancel policy for Elite Go booking products.
 * Ride products and parcel products are intentionally separate — do not
 * apply passenger-ride rules to Elite Send / Elite Courier.
 */

export type BookingProduct =
  | 'RIDE_NOW'
  | 'SCHEDULED'
  | 'SHARE'
  | 'CITY_TO_CITY'
  | 'ELITE_SEND'
  | 'ELITE_COURIER';

export type BookingActorRole = 'PASSENGER' | 'DRIVER' | 'ADMIN';

export type TripEditField =
  | 'pickupLocation'
  | 'destination'
  | 'stops'
  | 'scheduledFor'
  | 'passengerCount'
  | 'rideCategory'
  | 'seatsRequested'
  | 'luggageCount'
  | 'luggageNotes'
  | 'specialTravelInstructions'
  | 'collectionAddress'
  | 'deliveryAddress'
  | 'parcelNotes'
  | 'recipientName'
  | 'recipientPhone';

export type PolicyDecision = {
  allowed: boolean;
  code?: string;
  message?: string;
  requiresDriverApproval?: boolean;
  requiresFareRecalc?: boolean;
  editableFields?: TripEditField[];
  notifyEvents?: string[];
  feePolicy?: {
    autoFeeZar: number;
    disclosure: string;
    refundRepresentation: 'NONE' | 'SANDBOX_VOID_ELIGIBLE' | 'SANDBOX_REFUND_ELIGIBLE' | 'MANUAL_REVIEW';
  };
};

const RIDE_EDITABLE_STATUSES = new Set(['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED']);
const RIDE_CANCEL_PASSENGER_STATUSES = new Set(['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED']);
const RIDE_CANCEL_DRIVER_STATUSES = new Set([
  'SCHEDULED',
  'REQUESTED',
  'ACCEPTED',
  'ARRIVED',
  'IN_PROGRESS',
]);

const PARCEL_CANCEL_PASSENGER_STATUSES = new Set([
  'REQUESTED',
  'SEARCHING_FOR_DRIVER',
  'DRIVER_ASSIGNED',
  'DRIVER_ARRIVING',
]);

const PARCEL_EDITABLE_STATUSES = new Set([
  'REQUESTED',
  'SEARCHING_FOR_DRIVER',
  'DRIVER_ASSIGNED',
]);

const NO_AUTO_FEE = {
  autoFeeZar: 0,
  disclosure:
    'Elite Go does not apply an automatic cancellation fee in this pilot. Cash already paid to a driver is never held by Elite Go.',
  refundRepresentation: 'NONE' as const,
};

export function resolveBookingProduct(input: {
  bookingType?: unknown;
  rideProduct?: unknown;
  status?: unknown;
  serviceLine?: unknown;
  serviceType?: unknown;
}): BookingProduct {
  const serviceLine = String(input.serviceLine || input.serviceType || '').toUpperCase();
  if (serviceLine === 'ELITE_SEND') return 'ELITE_SEND';
  if (serviceLine === 'ELITE_COURIER' || serviceLine === 'COURIER') return 'ELITE_COURIER';

  const rideProduct = String(input.rideProduct || '').toUpperCase();
  if (rideProduct === 'SHARE') return 'SHARE';
  if (rideProduct === 'CITY_TO_CITY') return 'CITY_TO_CITY';

  const bookingType = String(input.bookingType || '').toUpperCase();
  const status = String(input.status || '').toUpperCase();
  if (bookingType === 'SCHEDULED' || status === 'SCHEDULED') return 'SCHEDULED';
  return 'RIDE_NOW';
}

function isParcelProduct(product: BookingProduct): boolean {
  return product === 'ELITE_SEND' || product === 'ELITE_COURIER';
}

function baseRideEditableFields(product: BookingProduct, status: string): TripEditField[] {
  const st = status.toUpperCase();
  if (st === 'ARRIVED') return ['pickupLocation'];
  if (st === 'ACCEPTED') {
    const fields: TripEditField[] = ['pickupLocation', 'destination', 'stops', 'passengerCount', 'specialTravelInstructions'];
    if (product === 'SHARE') fields.push('seatsRequested');
    if (product === 'CITY_TO_CITY' || product === 'SCHEDULED') {
      fields.push('luggageCount', 'luggageNotes');
    }
    return fields;
  }
  // REQUESTED / SCHEDULED pre-assignment
  const open: TripEditField[] = [
    'pickupLocation',
    'destination',
    'stops',
    'passengerCount',
    'rideCategory',
    'specialTravelInstructions',
  ];
  if (product === 'SCHEDULED' || product === 'SHARE' || product === 'CITY_TO_CITY') {
    open.push('scheduledFor');
  }
  if (product === 'SHARE') open.push('seatsRequested');
  if (product === 'CITY_TO_CITY' || product === 'SCHEDULED') {
    open.push('luggageCount', 'luggageNotes');
  }
  return open;
}

function parcelEditableFields(status: string): TripEditField[] {
  const st = status.toUpperCase();
  if (st === 'DRIVER_ASSIGNED') {
    return ['collectionAddress', 'parcelNotes', 'recipientName', 'recipientPhone'];
  }
  return [
    'collectionAddress',
    'deliveryAddress',
    'parcelNotes',
    'recipientName',
    'recipientPhone',
  ];
}

function materialRideFields(fields: string[]): boolean {
  return fields.some((f) =>
    ['destination', 'stops', 'scheduledFor', 'rideCategory', 'passengerCount', 'seatsRequested', 'luggageCount'].includes(f)
  );
}

function materialParcelFields(fields: string[]): boolean {
  return fields.some((f) => ['deliveryAddress', 'collectionAddress'].includes(f));
}

export function evaluateEditPolicy(input: {
  product: BookingProduct;
  status: string;
  actorRole: BookingActorRole;
  actorUid: string;
  ownerUid?: string | null;
  driverUid?: string | null;
  requestedFields: string[];
  hasPendingEdit?: boolean;
}): PolicyDecision {
  const status = String(input.status || '').toUpperCase();
  const fields = input.requestedFields.map((f) => String(f));

  if (input.actorRole !== 'PASSENGER' && input.actorRole !== 'ADMIN') {
    return {
      allowed: false,
      code: 'EDIT_ROLE_DENIED',
      message: 'Only the booking owner (or admin) can request edits.',
    };
  }
  if (input.actorRole === 'PASSENGER' && input.ownerUid && input.ownerUid !== input.actorUid) {
    return {
      allowed: false,
      code: 'EDIT_OWNERSHIP',
      message: 'Only the booking owner can request edits.',
    };
  }
  if (input.hasPendingEdit) {
    return {
      allowed: false,
      code: 'EDIT_PENDING',
      message: 'A previous edit is already pending approval.',
    };
  }
  if (!fields.length) {
    return {
      allowed: false,
      code: 'EDIT_EMPTY',
      message: 'Provide at least one editable field.',
    };
  }

  if (isParcelProduct(input.product)) {
    if (!PARCEL_EDITABLE_STATUSES.has(status)) {
      return {
        allowed: false,
        code: 'EDIT_STATUS',
        message: `Cannot edit ${input.product} in status ${status}.`,
      };
    }
    const allowedFields = parcelEditableFields(status);
    const disallowed = fields.filter((f) => !allowedFields.includes(f as TripEditField));
    if (disallowed.length) {
      return {
        allowed: false,
        code: 'EDIT_FIELD_DENIED',
        message: `Field(s) not editable now: ${disallowed.join(', ')}.`,
        editableFields: allowedFields,
      };
    }
    const needsApproval = !!input.driverUid && materialParcelFields(fields);
    return {
      allowed: true,
      requiresDriverApproval: needsApproval,
      requiresFareRecalc: materialParcelFields(fields),
      editableFields: allowedFields,
      notifyEvents: needsApproval
        ? ['PARCEL_EDIT_REQUESTED']
        : ['PARCEL_EDIT_APPLIED'],
    };
  }

  if (!RIDE_EDITABLE_STATUSES.has(status)) {
    return {
      allowed: false,
      code: 'EDIT_STATUS',
      message: `Cannot edit ${input.product} in status ${status}.`,
    };
  }
  const allowedFields = baseRideEditableFields(input.product, status);
  const disallowed = fields.filter((f) => !allowedFields.includes(f as TripEditField));
  if (disallowed.length) {
    return {
      allowed: false,
      code: 'EDIT_FIELD_DENIED',
      message: `Field(s) not editable now: ${disallowed.join(', ')}.`,
      editableFields: allowedFields,
    };
  }
  const needsApproval = !!input.driverUid && materialRideFields(fields);
  return {
    allowed: true,
    requiresDriverApproval: needsApproval,
    requiresFareRecalc: materialRideFields(fields) || fields.includes('pickupLocation'),
    editableFields: allowedFields,
    notifyEvents: needsApproval ? ['TRIP_EDIT_REQUESTED'] : ['TRIP_EDIT_APPLIED'],
  };
}

export function evaluateCancelPolicy(input: {
  product: BookingProduct;
  status: string;
  actorRole: BookingActorRole;
  actorUid: string;
  ownerUid?: string | null;
  driverUid?: string | null;
  assignmentStatus?: string | null;
  paymentStatus?: string | null;
}): PolicyDecision {
  const status = String(input.status || '').toUpperCase();
  const assignment = String(input.assignmentStatus || '').toUpperCase();
  const pay = String(input.paymentStatus || '').toUpperCase();

  if (input.actorRole === 'PASSENGER') {
    if (input.ownerUid && input.ownerUid !== input.actorUid) {
      return {
        allowed: false,
        code: 'CANCEL_OWNERSHIP',
        message: 'Only the booking owner can cancel.',
      };
    }
  } else if (input.actorRole === 'DRIVER') {
    if (input.driverUid && input.driverUid !== input.actorUid) {
      return {
        allowed: false,
        code: 'CANCEL_DRIVER_MISMATCH',
        message: 'Only the assigned driver can cancel.',
      };
    }
  } else if (input.actorRole !== 'ADMIN') {
    return {
      allowed: false,
      code: 'CANCEL_ROLE_DENIED',
      message: 'Unsupported cancel role.',
    };
  }

  if (isParcelProduct(input.product)) {
    if (input.actorRole === 'DRIVER') {
      return {
        allowed: false,
        code: 'CANCEL_DRIVER_PARCEL',
        message: 'Drivers cannot cancel parcel jobs. Use fail/return workflows.',
      };
    }
    if (['COLLECTED', 'IN_TRANSIT', 'ARRIVED_AT_DESTINATION', 'DELIVERED', 'RETURNED'].includes(status)) {
      return {
        allowed: false,
        code: 'CANCEL_AFTER_COLLECTION',
        message: 'Cannot cancel after collection. Request return-to-sender or report an incident.',
      };
    }
    if (!PARCEL_CANCEL_PASSENGER_STATUSES.has(status) && input.actorRole !== 'ADMIN') {
      return {
        allowed: false,
        code: 'CANCEL_STATUS',
        message: `Cannot cancel ${input.product} in status ${status}.`,
      };
    }
    let refundRepresentation:
      | 'NONE'
      | 'SANDBOX_VOID_ELIGIBLE'
      | 'SANDBOX_REFUND_ELIGIBLE'
      | 'MANUAL_REVIEW' = 'NONE';
    if (input.product === 'ELITE_COURIER' && pay === 'SANDBOX_AUTHORIZED') {
      refundRepresentation = 'SANDBOX_VOID_ELIGIBLE';
    } else if (input.product === 'ELITE_COURIER' && pay === 'SANDBOX_CAPTURED') {
      refundRepresentation = 'SANDBOX_REFUND_ELIGIBLE';
    }
    return {
      allowed: true,
      feePolicy: {
        autoFeeZar: 0,
        disclosure: NO_AUTO_FEE.disclosure,
        refundRepresentation,
      },
      notifyEvents: ['PARCEL_CANCELLED', 'OFFER_CLOSE'],
    };
  }

  if (input.actorRole === 'PASSENGER') {
    if (!RIDE_CANCEL_PASSENGER_STATUSES.has(status)) {
      return {
        allowed: false,
        code: 'CANCEL_STATUS',
        message: `Cannot cancel trip in status ${status}.`,
      };
    }
  } else if (input.actorRole === 'DRIVER') {
    const scheduledHold =
      (input.product === 'SCHEDULED' ||
        input.product === 'SHARE' ||
        input.product === 'CITY_TO_CITY') &&
      (assignment === 'RESERVED' ||
        assignment === 'CONFIRMED' ||
        status === 'SCHEDULED' ||
        status === 'REQUESTED');
    if (!RIDE_CANCEL_DRIVER_STATUSES.has(status) && !scheduledHold) {
      return {
        allowed: false,
        code: 'CANCEL_STATUS',
        message: `Cannot cancel trip in status ${status}.`,
      };
    }
    if (!input.driverUid && input.actorRole === 'DRIVER') {
      return {
        allowed: false,
        code: 'CANCEL_UNASSIGNED',
        message: 'No assigned driver on this booking.',
      };
    }
  }

  const rematchEligible =
    input.actorRole === 'DRIVER' &&
    (input.product === 'SCHEDULED' ||
      input.product === 'SHARE' ||
      input.product === 'CITY_TO_CITY') &&
    status !== 'IN_PROGRESS' &&
    status !== 'ARRIVED';

  return {
    allowed: true,
    feePolicy: NO_AUTO_FEE,
    notifyEvents: rematchEligible
      ? ['TRIP_CANCELLED_REMATCH', 'OFFER_CLOSE', 'TRIP_REQUESTED']
      : ['TRIP_CANCELLED', 'OFFER_CLOSE'],
  };
}

export function evaluateFareProposalPolicy(input: {
  product: BookingProduct;
  status: string;
  originalFareZar: number;
  proposedFareZar: number;
  minFareZar?: number;
  hasAcceptedDriver?: boolean;
}): PolicyDecision {
  if (isParcelProduct(input.product)) {
    return {
      allowed: false,
      code: 'FARE_PROPOSAL_UNSUPPORTED',
      message: 'Fare negotiation is not supported for parcel products.',
    };
  }
  if (String(input.status).toUpperCase() !== 'REQUESTED') {
    return {
      allowed: false,
      code: 'FARE_PROPOSAL_STATUS',
      message: input.hasAcceptedDriver
        ? 'After driver acceptance, fare changes require an explicit agreement flow.'
        : 'Fare proposals are only allowed while searching for a driver.',
    };
  }
  const original = Number(input.originalFareZar);
  const proposed = Number(input.proposedFareZar);
  const minFare = Number.isFinite(input.minFareZar) ? Number(input.minFareZar) : Math.max(20, original * 0.7);
  if (!Number.isFinite(proposed) || proposed <= 0) {
    return {
      allowed: false,
      code: 'FARE_PROPOSAL_INVALID',
      message: 'Proposed fare must be a positive amount.',
    };
  }
  if (proposed >= original) {
    return {
      allowed: false,
      code: 'FARE_PROPOSAL_NOT_LOWER',
      message: 'Proposed fare must be lower than the current quote.',
    };
  }
  if (proposed < minFare) {
    return {
      allowed: false,
      code: 'FARE_PROPOSAL_BELOW_MIN',
      message: `Proposed fare is below the minimum permitted fare of R${minFare.toFixed(2)}.`,
    };
  }
  return {
    allowed: true,
    requiresDriverApproval: false,
    requiresFareRecalc: false,
    notifyEvents: ['FARE_PROPOSAL_PENDING'],
  };
}

/**
 * Passenger-controlled offer increase while searching (Ride Now and eligible ride products).
 * Never allows a decrease. Never applies after driver acceptance.
 * Parcel / Taxi fixed pricing must not reuse this path.
 */
export function evaluateFareIncreasePolicy(input: {
  product: BookingProduct;
  status: string;
  currentOfferZar: number;
  increasedOfferZar: number;
  maxOfferZar?: number;
  maxIncreaseRatio?: number;
  hasAcceptedDriver?: boolean;
  offerVersion?: number;
  clientOfferVersion?: number;
}): PolicyDecision {
  if (isParcelProduct(input.product)) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_UNSUPPORTED',
      message: 'Passenger fare increases are not supported for parcel products.',
    };
  }
  if (input.product !== 'RIDE_NOW' && input.product !== 'SHARE') {
    return {
      allowed: false,
      code: 'FARE_INCREASE_PRODUCT',
      message:
        input.product === 'SCHEDULED'
          ? 'Scheduled reservations use fixed reservation pricing — not immediate search bidding.'
          : 'Fare increases are only enabled for Ride Now searching (and Share while searching).',
    };
  }
  if (String(input.status).toUpperCase() !== 'REQUESTED') {
    return {
      allowed: false,
      code: 'FARE_INCREASE_STATUS',
      message: input.hasAcceptedDriver
        ? 'The agreed offer is locked after driver acceptance. Use the authorised fare proposal flow for later adjustments.'
        : 'Fare increases are only allowed while searching for a driver.',
    };
  }
  if (
    typeof input.clientOfferVersion === 'number' &&
    typeof input.offerVersion === 'number' &&
    input.clientOfferVersion !== input.offerVersion
  ) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_STALE_VERSION',
      message: 'This offer version is outdated. Refresh and try again.',
    };
  }
  const current = Number(input.currentOfferZar);
  const increased = Number(input.increasedOfferZar);
  if (!Number.isFinite(current) || current <= 0) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_INVALID_CURRENT',
      message: 'Current offer is unavailable.',
    };
  }
  if (!Number.isFinite(increased) || increased <= 0) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_INVALID',
      message: 'Increased offer must be a positive amount.',
    };
  }
  if (increased <= current) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_NOT_HIGHER',
      message: 'You can only increase your offer — decreases are not allowed here.',
    };
  }
  const maxRatio = Number.isFinite(input.maxIncreaseRatio) ? Number(input.maxIncreaseRatio) : 2.5;
  const maxCap =
    Number.isFinite(input.maxOfferZar) && Number(input.maxOfferZar) > 0
      ? Number(input.maxOfferZar)
      : Math.max(current * maxRatio, current + 50);
  if (increased > maxCap) {
    return {
      allowed: false,
      code: 'FARE_INCREASE_ABOVE_MAX',
      message: `Increased offer exceeds the maximum permitted amount of R${maxCap.toFixed(2)}.`,
    };
  }
  return {
    allowed: true,
    requiresDriverApproval: false,
    requiresFareRecalc: false,
    notifyEvents: ['FARE_OFFER_INCREASED'],
  };
}

/** Transparent suggestion steps — never invent demand figures. */
export function suggestFareIncreaseSteps(currentOfferZar: number): number[] {
  const current = Number(currentOfferZar);
  if (!Number.isFinite(current) || current <= 0) return [];
  const steps = [10, 20, 35, 50]
    .map((delta) => Math.round((current + delta) * 100) / 100)
    .filter((v) => v > current);
  return Array.from(new Set(steps)).slice(0, 4);
}

export function productPolicySummary(product: BookingProduct) {
  return {
    product,
    identity: isParcelProduct(product) ? 'PARCEL' : 'RIDE',
    passengerCancelBeforeStart: true,
    driverCancelUsesRematch:
      product === 'SCHEDULED' || product === 'SHARE' || product === 'CITY_TO_CITY',
    fareProposalWhileSearching: !isParcelProduct(product),
    fareIncreaseWhileSearching: product === 'RIDE_NOW' || product === 'SHARE',
    autoCancellationFeeZar: 0,
  };
}
