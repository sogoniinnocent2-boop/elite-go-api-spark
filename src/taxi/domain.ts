import { SOS_INCIDENT_CONFIRMATION } from '../safety/sosHonesty';

/**
 * Elite Taxi domain rules. Pure functions only.
 * Seat inventory, booking status, cash labels and activation are decided here
 * and re-checked inside a transaction by the engine. Clients cannot override them.
 */

export const HOLD_MS = 10 * 60 * 1000;
export const LOCATION_FRESH_MS = 5 * 60 * 1000;

export const BOOKING_STATUSES = [
  'DRAFT',
  'SEATS_HELD',
  'PENDING_APPROVAL',
  'AWAITING_CASH_AT_BOARDING',
  'CONFIRMED',
  'BOARDING',
  'BOARDED',
  'DEPARTED',
  'COMPLETED',
  'CANCELLED',
  'EXPIRED',
  'MISSED_DEPARTURE',
  'DECLINED',
] as const;

export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const SEAT_STATUSES = [
  'AVAILABLE',
  'SELECTED',
  'TEMPORARILY_HELD',
  'BOOKED',
  'UNAVAILABLE',
] as const;

export type SeatStatus = (typeof SEAT_STATUSES)[number];

export const CASH_STATUSES = [
  'FARE_DUE',
  'CASH_AWAITING',
  'CASH_RECORDED_BY_DRIVER',
  'CASH_COLLECTED_DRIVER_REPORTED',
  'CASH_DISPUTED',
  'COLLECTION_DISPUTED',
  'COLLECTION_NOT_CONFIRMED',
  'REFUNDED',
] as const;

export const CANCEL_CLOSE_MS = 15 * 60 * 1000;
export const REQUEST_CLOSE_MS = 10 * 60 * 1000;
export const DEFAULT_GRACE_MS = 5 * 60 * 1000;

export type CashStatus = (typeof CASH_STATUSES)[number];

export const BOOKING_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  DRAFT: ['SEATS_HELD', 'CANCELLED', 'EXPIRED'],
  // Passenger submit holds seats for driver approval — QR is minted only on accept.
  SEATS_HELD: ['PENDING_APPROVAL', 'CANCELLED', 'EXPIRED'],
  PENDING_APPROVAL: ['AWAITING_CASH_AT_BOARDING', 'DECLINED', 'CANCELLED', 'EXPIRED'],
  AWAITING_CASH_AT_BOARDING: ['CONFIRMED', 'BOARDING', 'BOARDED', 'CANCELLED', 'MISSED_DEPARTURE'],
  CONFIRMED: ['BOARDING', 'BOARDED', 'CANCELLED', 'MISSED_DEPARTURE'],
  BOARDING: ['BOARDED', 'MISSED_DEPARTURE', 'CANCELLED'],
  BOARDED: ['DEPARTED', 'CANCELLED'],
  DEPARTED: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  EXPIRED: [],
  MISSED_DEPARTURE: [],
  DECLINED: [],
};

export type QueuePolicy = 'ARRIVAL_ORDER' | 'ASSOCIATION_ROTATION' | 'CAPACITY_FIRST';

export interface SeatCell {
  number: string;
  row: number;
  status: SeatStatus;
  holdBy?: string | null;
  holdBookingId?: string | null;
  holdExpiresAt?: number | null;
  bookingId?: string | null;
}

export interface QueueEntry {
  entryId: string;
  actorUid: string;
  joinedAt: number;
  associationSequence: number;
  availableSeats: number;
  status: string;
}

export class TaxiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function assertTransition(from: BookingStatus, to: BookingStatus): void {
  if (!BOOKING_TRANSITIONS[from]?.includes(to)) {
    throw new TaxiError(409, 'INVALID_TRANSITION', `Cannot move a booking from ${from} to ${to}.`);
  }
}

export function cashLabel(status: CashStatus | string | null | undefined): string {
  switch (status) {
    case 'FARE_DUE':
    case 'CASH_AWAITING':
      return 'Awaiting cash. This is not a recorded receipt.';
    case 'CASH_RECORDED_BY_DRIVER':
    case 'CASH_COLLECTED_DRIVER_REPORTED':
      return 'Cash recorded by the driver. This is not an independently verified payment.';
    case 'CASH_DISPUTED':
    case 'COLLECTION_DISPUTED':
      return 'Cash record disputed';
    case 'REFUNDED':
      return 'Refund recorded. This is not an in-app refund.';
    case 'COLLECTION_NOT_CONFIRMED':
      return 'Collection not confirmed';
    default:
      return 'Collection not confirmed';
  }
}

/** Passenger fares are never an electronic payment. */
export function isElectronicPaymentLabel(label: string): boolean {
  return /\b(paid|card|eft|wallet)\b/i.test(label);
}

/**
 * Pay-before-board waiver. The stored record must name who allowed it, why, and when.
 * A bare authorised flag is not an audited exception.
 */
export function isAuditedBoardingException(exception: Record<string, any> | null | undefined): boolean {
  if (!exception || exception.authorised !== true) return false;
  const by = String(exception.by || '').trim();
  const reason = String(exception.reason || '').trim();
  const at = Number(exception.at);
  return by.length > 0 && reason.length >= 8 && Number.isFinite(at) && at > 0;
}

export function releaseExpiredSeats(seats: SeatCell[], now: number): SeatCell[] {
  return seats.map((seat) => {
    if (seat.status === 'TEMPORARILY_HELD' && (seat.holdExpiresAt || 0) <= now) {
      return {
        ...seat,
        status: 'AVAILABLE',
        holdBy: null,
        holdBookingId: null,
        holdExpiresAt: null,
        bookingId: null,
      };
    }
    return seat;
  });
}

export function holdSeats(input: {
  seats: SeatCell[];
  requested: string[];
  uid: string;
  bookingId: string;
  now: number;
  holdMs?: number;
  departureActive: boolean;
}): SeatCell[] {
  if (!input.departureActive) {
    throw new TaxiError(409, 'DEPARTURE_INACTIVE', 'This departure is not open for reservation.');
  }
  if (!input.requested.length) {
    throw new TaxiError(400, 'NO_SEATS', 'Select at least one seat.');
  }
  const unique = Array.from(new Set(input.requested));
  if (unique.length !== input.requested.length) {
    throw new TaxiError(400, 'DUPLICATE_SEAT', 'The same seat was selected more than once.');
  }
  const live = releaseExpiredSeats(input.seats, input.now);
  const byNumber = new Map(live.map((s) => [s.number, s]));
  for (const number of unique) {
    const seat = byNumber.get(number);
    if (!seat) throw new TaxiError(404, 'SEAT_NOT_FOUND', `Seat ${number} is not on this vehicle.`);
    // Same passenger may only refresh a hold for the *same* bookingId.
    // A second booking from the same uid must not steal seats from the first hold
    // (that caused HOLD_MISSING on confirm after a duplicate hold).
    const ownHold =
      seat.status === 'TEMPORARILY_HELD' &&
      seat.holdBy === input.uid &&
      seat.holdBookingId === input.bookingId &&
      (seat.holdExpiresAt || 0) > input.now;
    if (seat.status !== 'AVAILABLE' && !ownHold) {
      throw new TaxiError(409, 'SEAT_UNAVAILABLE', `Seat ${number} is ${seat.status}.`);
    }
  }
  const expires = input.now + (input.holdMs ?? HOLD_MS);
  return live.map((seat) => {
    if (!unique.includes(seat.number)) return seat;
    return {
      ...seat,
      status: 'TEMPORARILY_HELD' as SeatStatus,
      holdBy: input.uid,
      holdBookingId: input.bookingId,
      holdExpiresAt: expires,
      bookingId: null,
    };
  });
}

export function confirmHeldSeats(input: {
  seats: SeatCell[];
  bookingId: string;
  uid: string;
  now: number;
}): SeatCell[] {
  const live = releaseExpiredSeats(input.seats, input.now);
  const held = live.filter((s) => s.holdBookingId === input.bookingId);
  if (!held.length) {
    throw new TaxiError(409, 'HOLD_MISSING', 'The seat hold has expired or does not belong to this booking.');
  }
  for (const seat of held) {
    if (seat.holdBy !== input.uid || seat.status !== 'TEMPORARILY_HELD' || (seat.holdExpiresAt || 0) <= input.now) {
      throw new TaxiError(409, 'HOLD_EXPIRED', `Seat ${seat.number} is no longer held for you.`);
    }
  }
  return live.map((seat) => {
    if (seat.holdBookingId !== input.bookingId) return seat;
    return {
      ...seat,
      status: 'BOOKED' as SeatStatus,
      bookingId: input.bookingId,
      holdBy: null,
      holdExpiresAt: null,
    };
  });
}

export function releaseBookingSeats(seats: SeatCell[], bookingId: string): SeatCell[] {
  return seats.map((seat) => {
    if (seat.bookingId === bookingId || seat.holdBookingId === bookingId) {
      return {
        ...seat,
        status: 'AVAILABLE',
        holdBy: null,
        holdBookingId: null,
        holdExpiresAt: null,
        bookingId: null,
      };
    }
    return seat;
  });
}

export function orderQueue(entries: QueueEntry[], policy: QueuePolicy): QueueEntry[] {
  const waiting = entries.filter((e) => e.status === 'WAITING' || e.status === 'CALLED' || e.status === 'LOADING');
  const rest = entries.filter((e) => !waiting.includes(e));
  const sorted = [...waiting].sort((a, b) => {
    if (policy === 'ASSOCIATION_ROTATION' && a.associationSequence !== b.associationSequence) {
      return a.associationSequence - b.associationSequence;
    }
    if (policy === 'CAPACITY_FIRST' && a.availableSeats !== b.availableSeats) {
      return b.availableSeats - a.availableSeats;
    }
    return a.joinedAt - b.joinedAt;
  });
  return [...sorted, ...rest];
}

export function subscriptionQuote(input: {
  kind: 'INDEPENDENT' | 'FLEET_VEHICLE';
  vehicleCount: number;
  independentMonthlyCents: number;
  fleetVehicleMonthlyCents: number;
}): { amountCents: number; label: string; coversAssignedDriver: boolean } {
  if (input.kind === 'INDEPENDENT') {
    return {
      amountCents: input.independentMonthlyCents,
      label: 'Independent taxi operator membership',
      coversAssignedDriver: false,
    };
  }
  const count = Math.max(0, input.vehicleCount);
  return {
    amountCents: count * input.fleetVehicleMonthlyCents,
    label: `Fleet membership for ${count} taxi${count === 1 ? '' : 's'}`,
    coversAssignedDriver: true,
  };
}

export function canOperate(input: {
  accountStatus: string;
  subscriptionStatus: string;
  servicesApproved: string[];
  requestedService: string;
  vehicleStatus: string;
  criticalDefectOpen: boolean;
  documentsVerified: boolean;
}): { allowed: boolean; reason: string } {
  if (input.criticalDefectOpen || input.vehicleStatus === 'SUSPENDED') {
    return { allowed: false, reason: 'Vehicle is suspended until a critical safety defect is cleared.' };
  }
  if (input.vehicleStatus !== 'FRESH_CERTIFIED') {
    return { allowed: false, reason: 'Fresh Taxi certification is required before this vehicle can operate.' };
  }
  if (!input.documentsVerified) {
    return { allowed: false, reason: 'Licence, PrDP and operating licence are not all verified.' };
  }
  if (input.subscriptionStatus !== 'ACTIVE' && input.subscriptionStatus !== 'COVERED_BY_FLEET' && input.subscriptionStatus !== 'SANDBOX_RECORDED') {
    if (input.subscriptionStatus === 'AWAITING_PAYMENT' || input.subscriptionStatus === 'FLEET_AWAITING_PAYMENT' || input.subscriptionStatus === 'SANDBOX_RECORDED') {
      return {
        allowed: false,
        reason: 'Your driver account is approved, but your membership is awaiting payment. Complete the subscription step before going online.',
      };
    }
    return { allowed: false, reason: 'Membership is not active. A submitted form is not a payment, and a sandbox reference is not a collected payment.' };
  }
  if (input.accountStatus !== 'ACTIVE') {
    return { allowed: false, reason: 'This taxi profile is not activated.' };
  }
  if (!input.servicesApproved.includes(input.requestedService) && !input.servicesApproved.includes('BOTH')) {
    return { allowed: false, reason: 'This service is not approved for the operator.' };
  }
  return { allowed: true, reason: 'Eligible to operate.' };
}

export function publicTicketPayload(bookingId: string, token: string): string {
  return JSON.stringify({ b: bookingId, t: token });
}

export function parseTicketPayload(raw: string): { bookingId: string; token: string } | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const bookingId = String(parsed?.b || parsed?.bookingId || '').trim();
    const token = String(parsed?.t || parsed?.token || '').trim();
    if (bookingId && token) return { bookingId, token };
  } catch {
    const parts = text.split('|');
    if (parts.length === 2 && parts[0]?.trim() && parts[1]?.trim()) {
      return { bookingId: parts[0].trim(), token: parts[1].trim() };
    }
  }
  return null;
}

/** Interprets a scheduled departure as South African Standard Time (UTC+2, no daylight saving). */
export function departureEpoch(travelDate: string, departureTime: string): number {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(travelDate || ''));
  const time = /^(\d{2}):(\d{2})/.exec(String(departureTime || ''));
  if (!date || !time) return Number.NaN;
  return Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]), Number(time[1]), Number(time[2])) - 2 * 60 * 60 * 1000;
}

export function occupancy(seats: SeatCell[], at: number) {
  const live = releaseExpiredSeats(seats || [], at);
  const confirmed = live.filter((seat) => seat.status === 'BOOKED').length;
  const held = live.filter((seat) => seat.status === 'TEMPORARILY_HELD').length;
  const available = live.filter((seat) => seat.status === 'AVAILABLE').length;
  return {
    capacity: live.length,
    confirmed,
    held,
    occupied: confirmed + held,
    available,
    full: live.length > 0 && available === 0,
  };
}

/** Time/status gate only — used when confirming or accepting an existing hold (holds already occupy seats). */
export function assertDepartureStillOpen(departure: Record<string, any>, at: number): void {
  if (departure.status !== 'PUBLISHED') {
    throw new TaxiError(409, 'REQUESTS_CLOSED', 'This departure is not open for new bookings.');
  }
  const leaves = departureEpoch(departure.travelDate, departure.departureTime);
  if (!Number.isFinite(leaves)) {
    throw new TaxiError(409, 'DEPARTURE_TIME_UNKNOWN', 'This departure has no scheduled time, so new requests are closed.');
  }
  if (at >= leaves - REQUEST_CLOSE_MS) {
    throw new TaxiError(409, 'REQUESTS_CLOSED', 'New booking requests close 10 minutes before departure.');
  }
}

export function assertRequestsOpen(departure: Record<string, any>, at: number): void {
  assertDepartureStillOpen(departure, at);
  const seats = occupancy(departure.seats || [], at);
  if (seats.full) throw new TaxiError(409, 'TAXI_FULL', 'This taxi is full. No further seats can be requested.');
}

export function assertPassengerCanCancel(departure: Record<string, any> | null, booking: Record<string, any>, at: number): void {
  if (['BOARDED', 'DEPARTED', 'COMPLETED'].includes(booking.status) || booking.boardedAt) {
    throw new TaxiError(409, 'TOO_LATE', 'A boarded passenger cannot be cancelled through the normal booking flow.');
  }
  if (departure && ['DEPARTED', 'COMPLETED'].includes(departure.status)) {
    throw new TaxiError(409, 'TOO_LATE', 'Normal cancellation is closed after departure.');
  }
  if (!departure) return;
  const leaves = departureEpoch(departure.travelDate, departure.departureTime);
  if (!Number.isFinite(leaves)) return;
  if (at > leaves - CANCEL_CLOSE_MS) {
    throw new TaxiError(409, 'CANCEL_CLOSED', 'Passenger cancellation closes 15 minutes before departure.');
  }
}

export function redactDepartureForPassenger(departure: Record<string, any>): Record<string, any> {
  const seats = Array.isArray(departure.seats) ? departure.seats : [];
  const counts = occupancy(seats, Date.now());
  const leaves = departureEpoch(departure.travelDate, departure.departureTime);
  return {
    departureId: departure.departureId,
    serviceType: departure.serviceType,
    origin: departure.origin,
    destination: departure.destination,
    stops: departure.stops || [],
    travelDate: departure.travelDate,
    departureTime: departure.departureTime,
    estimatedArrivalTime: departure.estimatedArrivalTime || null,
    departureRank: departure.departureRank || null,
    arrivalRank: departure.arrivalRank || null,
    farePerPassengerCents: departure.farePerPassengerCents,
    currency: departure.currency || 'ZAR',
    operatorName: departure.operatorName,
    driverName: departure.operatorName,
    vehicleLabel: departure.vehicleLabel,
    vehicleRegistration: String(departure.vehicleRegistration || ''),
    vehicleRegistrationMasked: maskRegistration(departure.vehicleRegistration),
    driverVerified: departure.driverVerified === true,
    vehicleVerified: departure.vehicleVerified === true,
    luggageAllowance: departure.luggageAllowance || '',
    cancellationPolicy: departure.cancellationPolicy || '',
    status: departure.status,
    availableSeats: counts.available,
    capacity: counts.capacity,
    confirmedSeats: counts.confirmed,
    heldSeats: counts.held,
    occupiedSeats: counts.occupied,
    full: counts.full,
    requestsCloseAt: Number.isFinite(leaves) ? leaves - REQUEST_CLOSE_MS : null,
    cancellationClosesAt: Number.isFinite(leaves) ? leaves - CANCEL_CLOSE_MS : null,
    departureEpoch: Number.isFinite(leaves) ? leaves : null,
    countdownMs: Number.isFinite(leaves) ? leaves - Date.now() : null,
    seats: seats.map((s: SeatCell) => ({
      number: s.number,
      row: s.row,
      status: s.status === 'TEMPORARILY_HELD' ? 'TEMPORARILY_HELD' : s.status,
    })),
    reservationsEnabled: departure.reservationsEnabled !== false,
  };
}

export const LOCAL_REQUEST_TRANSITIONS: Record<string, string[]> = {
  REQUESTED: ['CONFIRMED', 'DECLINED', 'EXPIRED', 'CANCELLED'],
  CONFIRMED: ['BOARDING', 'BOARDED', 'CANCELLED'],
  BOARDING: ['BOARDED', 'CANCELLED'],
  BOARDED: ['DEPARTED'],
  DEPARTED: ['COMPLETED'],
  COMPLETED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED: [],
};

export function assertLocalTransition(from: string, to: string): void {
  if (!LOCAL_REQUEST_TRANSITIONS[from]?.includes(to)) {
    throw new TaxiError(409, 'INVALID_TRANSITION', `Cannot move a local booking from ${from} to ${to}.`);
  }
}

export function remainingCapacity(capacity: number, acceptedSeats: number, requestedSeats: number): boolean {
  return acceptedSeats + requestedSeats <= capacity && requestedSeats > 0;
}

export function paymentLabel(status: string | null | undefined): string {
  switch (status) {
    case 'PENDING':
      return 'Pending';
    case 'DUE':
      return 'Due';
    case 'PAID_OPERATOR_CONFIRMED':
      return 'Paid \u2014 operator confirmed';
    case 'OVERDUE':
      return 'Overdue';
    case 'DISPUTED':
      return 'Disputed';
    case 'CORRECTED':
      return 'Corrected — operator record updated by admin review';
    case 'REVERSED':
      return 'Reversed — original record retained';
    case 'CANCELLED':
      return 'Cancelled';
    default:
      return 'Pending';
  }
}

/** Arrangement label only — not a payment service provider settlement. */
export const WORK_PAYMENT_MODELS = ['COMPANY_PAID', 'EMPLOYEE_PAID', 'SHARED'] as const;
export type WorkPaymentModel = (typeof WORK_PAYMENT_MODELS)[number];

export function paymentModelLabel(model: string | null | undefined): string {
  switch (model) {
    case 'COMPANY_PAID':
      return 'Company paid';
    case 'EMPLOYEE_PAID':
      return 'Employee paid';
    case 'SHARED':
      return 'Shared';
    default:
      return 'Not specified';
  }
}

export function normalizeWorkPaymentModel(value: unknown): WorkPaymentModel {
  const raw = String(value || '').toUpperCase();
  return (WORK_PAYMENT_MODELS as readonly string[]).includes(raw) ? (raw as WorkPaymentModel) : 'EMPLOYEE_PAID';
}

export function maskRegistration(value: unknown): string {
  const raw = String(value || '').replace(/\s/g, '');
  if (raw.length < 3) return '';
  return `ending ${raw.slice(-3)}`;
}

export function sosView(incident: Record<string, any>) {
  return {
    incidentId: incident.incidentId,
    status: incident.status || 'SUBMITTED',
    emergencyServicesContacted: false,
    emergencyDispatch: 'UNAVAILABLE',
    recorded: true,
    deliveryAttempts: incident.deliveryAttempts || [],
    escalation: incident.escalation || 'NOT_ESCALATED',
    supportChannels: [
      'In-app support case',
      'Share your live journey with a trusted contact',
      'Call 10111 or 112 yourself if you are in immediate danger',
    ],
    message: SOS_INCIDENT_CONFIRMATION,
    note: SOS_INCIDENT_CONFIRMATION,
  };
}
