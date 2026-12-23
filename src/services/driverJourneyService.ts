/**
 * Elite Rides — driver-published journeys + passenger seat bookings.
 * PILOT / emulator safe. Atomic seat holds via Firestore transactions.
 */
import crypto from 'crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';

export const JOURNEY_TYPES = ['LOCAL', 'TOWN', 'PROVINCE'] as const;
export type JourneyType = (typeof JOURNEY_TYPES)[number];

export const JOURNEY_STATUSES = [
  'DRAFT',
  'PUBLISHED',
  'BOOKING_OPEN',
  'FULL',
  'CONFIRMED',
  'DEPARTED',
  'COMPLETED',
  'PAUSED',
  'CANCELLED',
  'EXPIRED',
] as const;
export type JourneyStatus = (typeof JOURNEY_STATUSES)[number];

export const BOOKING_STATUSES = [
  'REQUESTED',
  'SEAT_HELD',
  'ACCEPTED',
  'CONFIRMED',
  'AT_RISK',
  'BOARDED',
  'COMPLETED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
  'NO_SHOW',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

/** Per-journey booking read cap (>> maxSeats). Truncation refuses mutating cascades. */
export const JOURNEY_BOOKINGS_READ_MAX = 100;

async function loadJourneyBookingDocs(journeyId: string): Promise<{
  docs: FirebaseFirestore.QueryDocumentSnapshot[];
  truncated: boolean;
}> {
  const snap = await db
    .collection('journey_bookings')
    .where('journeyId', '==', journeyId)
    .limit(JOURNEY_BOOKINGS_READ_MAX)
    .get();
  return { docs: snap.docs, truncated: snap.size >= JOURNEY_BOOKINGS_READ_MAX };
}

export const ELITE_RIDES_CONFIG = {
  seatHoldMs: 5 * 60 * 1000,
  reconfirmLeadMs: 2 * 60 * 60 * 1000,
  maxSeats: 14,
  maxPricePerSeatZar: 5000,
  minPricePerSeatZar: 5,
  commissionRate: 0.15,
  /** Hard API cap — Android must not advertise a wider search. */
  maxSearchRadiusKm: 80,
  minSearchRadiusKm: 5,
  /** Passenger may cancel CONFIRMED/ACCEPTED until this lead before departure. */
  passengerCancelMinLeadMs: 30 * 60 * 1000,
};

/** Active booking states that occupy seats on a journey. */
const ACTIVE_BOOKING_STATUSES: string[] = [
  'REQUESTED',
  'SEAT_HELD',
  'ACCEPTED',
  'CONFIRMED',
  'AT_RISK',
  'BOARDED',
];

/**
 * Elite Rides eligibility policy (documented):
 * - Publish / accept / reject require role DRIVER + verificationStatus APPROVED.
 * - Online/heartbeat is NOT required (scheduled marketplace, not Ride Now matching).
 * - Going offline must not cancel published journeys or confirmed bookings.
 */
async function assertApprovedEliteDriver(driverUid: string): Promise<FirebaseFirestore.DocumentData> {
  const snap = await db.collection('users').doc(driverUid).get();
  if (!snap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Driver profile not found.'), { status: 404 });
  }
  const user = snap.data()!;
  if (user.role !== 'DRIVER') {
    throw Object.assign(new Error('PERMISSION_DENIED: DRIVER role required.'), { status: 403 });
  }
  if (user.verificationStatus !== 'APPROVED') {
    throw Object.assign(
      new Error('PERMISSION_DENIED: Driver must be APPROVED to publish or manage Elite Rides.'),
      { status: 403, code: 'DRIVER_NOT_APPROVED' }
    );
  }
  return user;
}

type LatLng = { latitude: number; longitude: number; address?: string };

function journeyRef(): string {
  return `EJ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function bookingRef(): string {
  return `EB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function generateCode(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function hashCode(code: string, salt: string): string {
  return crypto.createHash('sha256').update(`${salt}:${code.trim()}`).digest('hex');
}

function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function notify(uid: string, title: string, body: string, type: string, meta?: Record<string, unknown>) {
  await db
    .collection('user_notifications')
    .doc(uid)
    .collection('items')
    .add({
      title,
      body,
      type,
      read: false,
      createdAt: Date.now(),
      ...(meta ? { meta } : {}),
      deliveryChannel: 'IN_APP',
      note: 'In-app only — SMS/push not claimed without provider confirmation.',
    });
}

function publicJourney(id: string, data: FirebaseFirestore.DocumentData) {
  // Never present an unconfirmed journey as confirmed — expose atRisk / reconfirm state explicitly.
  const confirmed = data.status === 'CONFIRMED' && !!data.reconfirmedAt;
  return {
    journeyId: id,
    bookingReference: data.bookingReference,
    driverUid: data.driverUid,
    journeyType: data.journeyType,
    origin: data.origin,
    destination: data.destination,
    pickupPoint: data.pickupPoint,
    dropoffPoint: data.dropoffPoint,
    stops: data.stops || [],
    departureAt: data.departureAt,
    estimatedArrivalAt: data.estimatedArrivalAt ?? null,
    totalSeats: data.totalSeats,
    availableSeats: data.availableSeats,
    heldSeats: data.heldSeats || 0,
    seatsLabel:
      Number(data.availableSeats) <= 0
        ? `Fully booked (0 available of ${data.totalSeats})`
        : `${data.availableSeats} available of ${data.totalSeats}`,
    pricePerSeatZar: data.pricePerSeatZar,
    pendingPricePerSeatZar: data.pendingPricePerSeatZar ?? null,
    priceIncreaseRequiresAcceptance: data.priceIncreaseRequiresAcceptance === true,
    luggageAllowance: data.luggageAllowance || '',
    status: data.status,
    isConfirmed: confirmed,
    atRisk: data.atRisk === true || data.status === 'AT_RISK',
    reconfirmedAt: data.reconfirmedAt ?? null,
    vehicleSummary: data.vehicleSummary || null,
    distanceKm: data.distanceKm ?? null,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    departureProvince: data.departureProvince || null,
    destinationProvince: data.destinationProvince || null,
    recurringWeekly: data.recurringWeekly === true,
    paymentMethods: data.paymentMethods || ['CASH'],
  };
}

function publicBooking(id: string, data: FirebaseFirestore.DocumentData, opts?: { includeCodes?: boolean }) {
  const out: Record<string, unknown> = {
    bookingId: id,
    bookingReference: data.bookingReference,
    journeyId: data.journeyId,
    passengerUid: data.passengerUid,
    driverUid: data.driverUid,
    seatsRequested: data.seatsRequested,
    pickupPoint: data.pickupPoint,
    dropoffPoint: data.dropoffPoint,
    agreedPriceZar: data.agreedPriceZar,
    publishedPricePerSeatZar: data.publishedPricePerSeatZar ?? null,
    deviationKm: Number(data.deviationKm || 0),
    luggageNotes: data.luggageNotes || '',
    holdExpiresAt: data.holdExpiresAt ?? null,
    status: data.status,
    paymentMethod: data.paymentMethod || 'CASH',
    paymentStatus: data.paymentStatus || 'UNPAID',
    paymentSandbox: data.paymentMethod === 'ELECTRONIC',
    deviationApproved: data.deviationApproved === true,
    passengerPriceAccepted: data.passengerPriceAccepted === true,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    confirmedAt: data.confirmedAt ?? null,
  };
  if (opts?.includeCodes) {
    out.pickupCode = data.pickupCodePlain ?? null;
    out.dropoffCode = data.dropoffCodePlain ?? null;
  }
  return out;
}

export async function createJourney(driverUid: string, body: any) {
  await assertApprovedEliteDriver(driverUid);
  const journeyType = String(body.journeyType || '').toUpperCase() as JourneyType;
  if (!JOURNEY_TYPES.includes(journeyType)) {
    throw Object.assign(new Error('INVALID_ARGUMENT: journeyType must be LOCAL, TOWN or PROVINCE'), { status: 400 });
  }
  const totalSeats = Number(body.totalSeats);
  const pricePerSeatZar = Number(body.pricePerSeatZar);
  if (!Number.isInteger(totalSeats) || totalSeats < 1 || totalSeats > ELITE_RIDES_CONFIG.maxSeats) {
    throw Object.assign(new Error(`INVALID_ARGUMENT: totalSeats must be 1–${ELITE_RIDES_CONFIG.maxSeats}`), {
      status: 400,
    });
  }
  if (
    !Number.isFinite(pricePerSeatZar) ||
    pricePerSeatZar < ELITE_RIDES_CONFIG.minPricePerSeatZar ||
    pricePerSeatZar > ELITE_RIDES_CONFIG.maxPricePerSeatZar
  ) {
    throw Object.assign(new Error('INVALID_ARGUMENT: pricePerSeatZar out of range'), { status: 400 });
  }
  const departureAt = Number(body.departureAt);
  if (!Number.isFinite(departureAt) || departureAt <= Date.now() + 5 * 60 * 1000) {
    throw Object.assign(new Error('INVALID_ARGUMENT: departureAt must be at least 5 minutes from now'), {
      status: 400,
    });
  }
  const origin = body.origin as LatLng;
  const destination = body.destination as LatLng;
  if (
    !origin?.latitude ||
    !origin?.longitude ||
    !destination?.latitude ||
    !destination?.longitude
  ) {
    throw Object.assign(new Error('INVALID_ARGUMENT: origin and destination coordinates required'), { status: 400 });
  }
  const distanceKm = Math.round(haversineKm(origin, destination) * 10) / 10;
  if (journeyType === 'TOWN' && distanceKm > 0 && distanceKm < 25) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Town-to-town journeys typically need ≥25 km routes'), {
      status: 400,
    });
  }
  if (journeyType === 'PROVINCE' && distanceKm > 0 && distanceKm < 80) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Province journeys typically need ≥80 km routes'), {
      status: 400,
    });
  }

  const now = Date.now();
  const publish = body.publish !== false;
  const doc = {
    bookingReference: journeyRef(),
    driverUid,
    journeyType,
    origin: {
      address: String(origin.address || body.originAddress || 'Origin'),
      latitude: origin.latitude,
      longitude: origin.longitude,
    },
    destination: {
      address: String(destination.address || body.destinationAddress || 'Destination'),
      latitude: destination.latitude,
      longitude: destination.longitude,
    },
    pickupPoint: body.pickupPoint || {
      address: String(origin.address || 'Pickup'),
      latitude: origin.latitude,
      longitude: origin.longitude,
    },
    dropoffPoint: body.dropoffPoint || {
      address: String(destination.address || 'Drop-off'),
      latitude: destination.latitude,
      longitude: destination.longitude,
    },
    stops: Array.isArray(body.stops) ? body.stops.slice(0, 8) : [],
    departureAt,
    estimatedArrivalAt: body.estimatedArrivalAt ? Number(body.estimatedArrivalAt) : null,
    totalSeats,
    availableSeats: totalSeats,
    heldSeats: 0,
    pricePerSeatZar,
    luggageAllowance: String(body.luggageAllowance || 'Small bag').slice(0, 120),
    status: publish ? 'BOOKING_OPEN' : 'DRAFT',
    vehicleSummary: body.vehicleSummary ? String(body.vehicleSummary).slice(0, 160) : null,
    departureProvince: body.departureProvince ? String(body.departureProvince).slice(0, 80) : null,
    destinationProvince: body.destinationProvince ? String(body.destinationProvince).slice(0, 80) : null,
    recurringWeekly: body.recurringWeekly === true,
    paymentMethods: Array.isArray(body.paymentMethods) ? body.paymentMethods : ['CASH'],
    distanceKm,
    createdAt: now,
    updatedAt: now,
    publishedAt: publish ? now : null,
    reconfirmedAt: null,
    productLabel: 'Elite Rides',
  };

  const ref = await db.collection('driver_journeys').add(doc);
  return publicJourney(ref.id, doc);
}

export async function listDriverJourneys(driverUid: string) {
  const snap = await db.collection('driver_journeys').where('driverUid', '==', driverUid).limit(50).get();
  return snap.docs
    .map((d) => publicJourney(d.id, d.data()))
    .sort((a, b) => Number(b.departureAt) - Number(a.departureAt));
}

export async function getJourney(journeyId: string) {
  const snap = await db.collection('driver_journeys').doc(journeyId).get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  return publicJourney(snap.id, snap.data()!);
}

export async function updateJourneyStatus(driverUid: string, journeyId: string, status: JourneyStatus) {
  await assertApprovedEliteDriver(driverUid);
  const ref = db.collection('driver_journeys').doc(journeyId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.data()!;
  if (data.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  const allowed: Record<string, JourneyStatus[]> = {
    DRAFT: ['BOOKING_OPEN', 'CANCELLED'],
    BOOKING_OPEN: ['PAUSED', 'FULL', 'CONFIRMED', 'CANCELLED'],
    PUBLISHED: ['BOOKING_OPEN', 'PAUSED', 'CANCELLED'],
    PAUSED: ['BOOKING_OPEN', 'CANCELLED'],
    FULL: ['BOOKING_OPEN', 'CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['DEPARTED', 'CANCELLED'],
    // Departed journeys may complete — never cancel (would corrupt boarding state).
    DEPARTED: ['COMPLETED'],
  };
  const next = allowed[data.status] || [];
  if (!next.includes(status)) {
    throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot transition ${data.status} → ${status}`), {
      status: 409,
    });
  }
  const now = Date.now();
  if (status === 'CANCELLED') {
    await cancelJourneyWithCascade(driverUid, journeyId, data, now);
  } else {
    await ref.update({ status, updatedAt: now });
  }
  if (status === 'COMPLETED' && data.recurringWeekly === true && !data.nextWeekJourneyId) {
    try {
      await duplicateJourneyNextWeek(driverUid, journeyId);
    } catch {
      /* the completed journey stays completed even if the next week copy fails */
    }
  }
  const fresh = await ref.get();
  return publicJourney(journeyId, fresh.data() || { ...data, status, updatedAt: now });
}

/** Cancel journey and cascade outstanding bookings; restore seat inventory. */
async function cancelJourneyWithCascade(
  driverUid: string,
  journeyId: string,
  journeyData: FirebaseFirestore.DocumentData,
  now: number
) {
  const journeyRef = db.collection('driver_journeys').doc(journeyId);
  const bookingsSnap = await loadJourneyBookingDocs(journeyId);
  if (bookingsSnap.truncated) {
    throw Object.assign(
      new Error(
        'FAILED_PRECONDITION: Journey booking volume exceeds safe read bound; refuse incomplete cancel cascade.'
      ),
      { status: 409, code: 'JOURNEY_BOOKINGS_TRUNCATED' }
    );
  }
  let seatsRestored = 0;
  const toNotify: Array<{ uid: string; bookingId: string; ref: string }> = [];

  await db.runTransaction(async (tx) => {
    const jSnap = await tx.get(journeyRef);
    if (!jSnap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const j = jSnap.data()!;
    if (j.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    if (['DEPARTED', 'COMPLETED', 'EXPIRED'].includes(j.status)) {
      throw Object.assign(
        new Error(`FAILED_PRECONDITION: Cannot cancel journey in status ${j.status}`),
        { status: 409 }
      );
    }
    if (j.status === 'CANCELLED') return;

    for (const doc of bookingsSnap.docs) {
      const bSnap = await tx.get(doc.ref);
      if (!bSnap.exists) continue;
      const b = bSnap.data()!;
      if (!['REQUESTED', 'SEAT_HELD', 'ACCEPTED', 'CONFIRMED', 'AT_RISK'].includes(b.status)) continue;
      const seats = Number(b.seatsRequested || 1);
      // Holds still counted in heldSeats; accepted/confirmed already released heldSeats but occupy seats.
      if (b.status === 'SEAT_HELD' || b.status === 'REQUESTED') {
        seatsRestored += seats;
      } else {
        seatsRestored += seats;
      }
      tx.update(doc.ref, {
        status: 'CANCELLED',
        cancelledBy: 'DRIVER',
        cancellationReason: 'JOURNEY_CANCELLED',
        updatedAt: now,
      });
      toNotify.push({ uid: b.passengerUid, bookingId: doc.id, ref: String(b.bookingReference || doc.id) });
    }

    const availableSeats = Number(j.totalSeats || 0);
    tx.update(journeyRef, {
      status: 'CANCELLED',
      availableSeats,
      heldSeats: 0,
      cancelledAt: now,
      updatedAt: now,
      cancelNote: `Cascade cancelled bookings; seats restored baseline=${availableSeats}`,
    });
  });

  for (const n of toNotify) {
    try {
      await notify(
        n.uid,
        'Journey cancelled',
        `${n.ref}: the driver cancelled this Elite Ride. Your seat is no longer reserved.`,
        'ELITE_RIDES_JOURNEY_CANCELLED',
        { bookingId: n.bookingId, journeyId }
      );
    } catch {
      /* best-effort */
    }
  }
  void seatsRestored;
}

export async function duplicateJourneyNextWeek(driverUid: string, journeyId: string) {
  const snap = await db.collection('driver_journeys').doc(journeyId);
  const existing = await snap.get();
  if (!existing.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = existing.data()!;
  if (data.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (data.nextWeekJourneyId) {
    const prior = await db.collection('driver_journeys').doc(String(data.nextWeekJourneyId)).get();
    if (prior.exists) return publicJourney(prior.id, prior.data()!);
  }
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const departureAt = Math.max(Number(data.departureAt) + weekMs, Date.now() + 60 * 60 * 1000);
  const now = Date.now();
  const doc = {
    bookingReference: journeyRef(),
    driverUid,
    journeyType: data.journeyType,
    origin: data.origin,
    destination: data.destination,
    pickupPoint: data.pickupPoint,
    dropoffPoint: data.dropoffPoint,
    stops: data.stops || [],
    departureAt,
    estimatedArrivalAt: data.estimatedArrivalAt ? Number(data.estimatedArrivalAt) + weekMs : null,
    totalSeats: data.totalSeats,
    availableSeats: data.totalSeats,
    heldSeats: 0,
    pricePerSeatZar: data.pricePerSeatZar,
    luggageAllowance: data.luggageAllowance || '',
    status: 'BOOKING_OPEN',
    vehicleSummary: data.vehicleSummary || null,
    departureProvince: data.departureProvince || null,
    destinationProvince: data.destinationProvince || null,
    recurringWeekly: data.recurringWeekly === true,
    paymentMethods: data.paymentMethods || ['CASH'],
    distanceKm: data.distanceKm ?? null,
    createdAt: now,
    updatedAt: now,
    publishedAt: now,
    reconfirmedAt: null,
    productLabel: 'Elite Rides',
    clonedFromJourneyId: journeyId,
  };
  const ref = await db.collection('driver_journeys').add(doc);
  await snap.update({ nextWeekJourneyId: ref.id, updatedAt: now });
  return publicJourney(ref.id, doc);
}

/**
 * Edit published journey details (stops, luggage, vehicle, optional price/seats).
 * Price increases flag bookings for passenger acceptance; never silently raise fare.
 */
export async function updateJourneyDetails(driverUid: string, journeyId: string, body: any) {
  const ref = db.collection('driver_journeys').doc(journeyId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.data()!;
  if (data.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (['CANCELLED', 'COMPLETED', 'EXPIRED', 'DEPARTED'].includes(data.status)) {
    throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot edit journey in status ${data.status}`), {
      status: 409,
    });
  }

  const patch: Record<string, unknown> = { updatedAt: Date.now() };
  if (Array.isArray(body.stops)) patch.stops = body.stops.slice(0, 8);
  if (body.luggageAllowance != null) patch.luggageAllowance = String(body.luggageAllowance).slice(0, 120);
  if (body.vehicleSummary != null) patch.vehicleSummary = String(body.vehicleSummary).slice(0, 160);
  if (body.pickupPoint) patch.pickupPoint = body.pickupPoint;
  if (body.dropoffPoint) patch.dropoffPoint = body.dropoffPoint;
  if (body.estimatedArrivalAt != null) patch.estimatedArrivalAt = Number(body.estimatedArrivalAt);

  if (body.totalSeats != null) {
    const totalSeats = Number(body.totalSeats);
    if (!Number.isInteger(totalSeats) || totalSeats < 1 || totalSeats > ELITE_RIDES_CONFIG.maxSeats) {
      throw Object.assign(new Error(`INVALID_ARGUMENT: totalSeats must be 1–${ELITE_RIDES_CONFIG.maxSeats}`), {
        status: 400,
      });
    }
    const held = Number(data.heldSeats || 0);
    const booked = Number(data.totalSeats) - Number(data.availableSeats) - held;
    const occupied = Math.max(0, booked) + held;
    if (totalSeats < occupied) {
      throw Object.assign(new Error('FAILED_PRECONDITION: totalSeats cannot be below occupied + held seats'), {
        status: 409,
      });
    }
    patch.totalSeats = totalSeats;
    patch.availableSeats = totalSeats - occupied;
    if (Number(patch.availableSeats) > 0 && data.status === 'FULL') patch.status = 'BOOKING_OPEN';
    if (Number(patch.availableSeats) <= 0) patch.status = 'FULL';
  }

  let priceIncrease = false;
  if (body.pricePerSeatZar != null) {
    const pricePerSeatZar = Number(body.pricePerSeatZar);
    if (
      !Number.isFinite(pricePerSeatZar) ||
      pricePerSeatZar < ELITE_RIDES_CONFIG.minPricePerSeatZar ||
      pricePerSeatZar > ELITE_RIDES_CONFIG.maxPricePerSeatZar
    ) {
      throw Object.assign(new Error('INVALID_ARGUMENT: pricePerSeatZar out of range'), { status: 400 });
    }
    if (pricePerSeatZar > Number(data.pricePerSeatZar) + 0.009) {
      priceIncrease = true;
      patch.pendingPricePerSeatZar = pricePerSeatZar;
      patch.priceIncreaseRequiresAcceptance = true;
      // Keep published price until passengers accept; do not silently raise.
    } else {
      patch.pricePerSeatZar = pricePerSeatZar;
      patch.pendingPricePerSeatZar = null;
      patch.priceIncreaseRequiresAcceptance = false;
    }
  }

  await ref.update(patch);
  if (priceIncrease) {
    const bookings = await loadJourneyBookingDocs(journeyId);
    for (const doc of bookings.docs) {
      const b = doc.data();
      if (['SEAT_HELD', 'ACCEPTED', 'CONFIRMED'].includes(b.status)) {
        await notify(
          b.passengerUid,
          'Fare increase proposed',
          `${data.bookingReference}: new seat price R${Number(body.pricePerSeatZar).toFixed(0)} requires your acceptance before it applies.`,
          'ELITE_RIDES_PRICE_INCREASE',
          { bookingId: doc.id, journeyId, pendingPricePerSeatZar: Number(body.pricePerSeatZar) }
        );
      }
    }
  }
  const fresh = await ref.get();
  return publicJourney(journeyId, fresh.data()!);
}

/** Best-effort release of expired SEAT_HELD bookings — restores availableSeats. */
export async function releaseExpiredSeatHolds(limit = 40): Promise<number> {
  const now = Date.now();
  const snap = await db
    .collection('journey_bookings')
    .where('status', '==', 'SEAT_HELD')
    .where('holdExpiresAt', '<', now)
    .limit(limit)
    .get();
  let released = 0;
  for (const doc of snap.docs) {
    const b = doc.data();
    try {
      await db.runTransaction(async (tx) => {
        const bookingRef = doc.ref;
        const fresh = await tx.get(bookingRef);
        if (!fresh.exists) return;
        const data = fresh.data()!;
        if (data.status !== 'SEAT_HELD') return;
        if (Number(data.holdExpiresAt || 0) >= Date.now()) return;
        const journeyRef = db.collection('driver_journeys').doc(String(data.journeyId));
        const jSnap = await tx.get(journeyRef);
        if (jSnap.exists) {
          const j = jSnap.data()!;
          const seats = Number(data.seatsRequested || 1);
          const availableSeats = Number(j.availableSeats || 0) + seats;
          tx.update(journeyRef, {
            availableSeats,
            heldSeats: Math.max(0, Number(j.heldSeats || 0) - seats),
            status: j.status === 'FULL' && availableSeats > 0 ? 'BOOKING_OPEN' : j.status,
            updatedAt: Date.now(),
          });
        }
        tx.update(bookingRef, {
          status: 'EXPIRED',
          updatedAt: Date.now(),
        });
      });
      released += 1;
      const journeyId = String(b.journeyId || '');
      if (journeyId) {
        try {
          await promoteJourneyWaitlist(journeyId);
        } catch {
          /* waitlist promotion is best-effort */
        }
      }
    } catch {
      /* skip contested docs */
    }
  }
  return released;
}

export async function searchJourneys(query: {
  journeyType?: string;
  originLat?: number;
  originLng?: number;
  destLat?: number;
  destLng?: number;
  departureFrom?: number;
  departureTo?: number;
  seatsNeeded?: number;
  maxPriceZar?: number;
  radiusKm?: number;
}) {
  try {
    await releaseExpiredSeatHolds(25);
  } catch {
    /* non-blocking */
  }
  const seatsNeeded = Math.max(1, Number(query.seatsNeeded || 1));
  const radiusKm = Math.min(
    ELITE_RIDES_CONFIG.maxSearchRadiusKm,
    Math.max(ELITE_RIDES_CONFIG.minSearchRadiusKm, Number(query.radiusKm || 25))
  );
  let q: FirebaseFirestore.Query = db
    .collection('driver_journeys')
    .where('status', 'in', ['BOOKING_OPEN', 'FULL', 'CONFIRMED']);
  if (query.journeyType && JOURNEY_TYPES.includes(query.journeyType.toUpperCase() as JourneyType)) {
    q = q.where('journeyType', '==', query.journeyType.toUpperCase());
  }
  // Search reads every open journey, then filters by date/seats/price (was: any 100, so matching journeys could be invisible).
  const snap = { docs: await collectAll(q, { label: 'journey-search', ceiling: 20_000 }) };
  const from = query.departureFrom || Date.now();
  const to = query.departureTo || Date.now() + 30 * 24 * 60 * 60 * 1000;
  const results = snap.docs
    .map((d) => ({ id: d.id, data: d.data() }))
    .filter(({ data }) => {
      if (Number(data.departureAt) < from || Number(data.departureAt) > to) return false;
      if (Number(data.availableSeats) < seatsNeeded) return false;
      if (query.maxPriceZar != null && Number(data.pricePerSeatZar) > Number(query.maxPriceZar)) return false;
      if (
        query.originLat != null &&
        query.originLng != null &&
        data.pickupPoint?.latitude != null
      ) {
        const dKm = haversineKm(
          { latitude: query.originLat, longitude: query.originLng },
          { latitude: data.pickupPoint.latitude, longitude: data.pickupPoint.longitude }
        );
        if (dKm > radiusKm) return false;
      }
      if (query.destLat != null && query.destLng != null && data.dropoffPoint?.latitude != null) {
        const dKm = haversineKm(
          { latitude: query.destLat, longitude: query.destLng },
          { latitude: data.dropoffPoint.latitude, longitude: data.dropoffPoint.longitude }
        );
        if (dKm > radiusKm) return false;
      }
      return true;
    })
    .map(({ id, data }) => {
      let pickupProximityKm: number | null = null;
      if (query.originLat != null && query.originLng != null && data.pickupPoint?.latitude != null) {
        pickupProximityKm =
          Math.round(
            haversineKm(
              { latitude: query.originLat, longitude: query.originLng },
              { latitude: data.pickupPoint.latitude, longitude: data.pickupPoint.longitude }
            ) * 10
          ) / 10;
      }
      return { ...publicJourney(id, data), pickupProximityKm };
    })
    .sort((a, b) => {
      const pa = a.pickupProximityKm ?? 999;
      const pb = b.pickupProximityKm ?? 999;
      if (pa !== pb) return pa - pb;
      return Number(a.departureAt) - Number(b.departureAt);
    });
  return {
    results,
    matchingNote:
      'Results use published journeys only — no fabricated drivers or fares.',
    searchRadiusKm: radiusKm,
    maxSearchRadiusKm: ELITE_RIDES_CONFIG.maxSearchRadiusKm,
  };
}

/**
 * Stage 1: passenger requests seats → temporary SEAT_HELD with atomic decrement of availableSeats.
 */
export async function requestSeatBooking(passengerUid: string, body: any) {
  const journeyId = String(body.journeyId || '');
  const seatsRequested = Math.max(1, Math.min(6, Number(body.seatsRequested || 1)));
  const journeyRefDoc = db.collection('driver_journeys').doc(journeyId);
  const bookingCol = db.collection('journey_bookings');
  const holdUntil = Date.now() + ELITE_RIDES_CONFIG.seatHoldMs;
  const pickupCode = generateCode();
  const dropoffCode = generateCode();
  const now = Date.now();
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim().length >= 8
      ? String(body.idempotencyKey).trim().slice(0, 128)
      : null;

  if (idempotencyKey) {
    const prior = await bookingCol
      .where('passengerUid', '==', passengerUid)
      .where('idempotencyKey', '==', idempotencyKey)
      .limit(1)
      .get();
    if (!prior.empty) {
      const doc = prior.docs[0];
      return publicBooking(doc.id, doc.data()!, { includeCodes: false });
    }
  }

  // Pre-read candidate duplicates; re-validated inside the transaction via tx.get.
  const existingForPassenger = await bookingCol
    .where('journeyId', '==', journeyId)
    .where('passengerUid', '==', passengerUid)
    .limit(20)
    .get();
  const existingActiveRefs = existingForPassenger.docs.filter((d) =>
    ACTIVE_BOOKING_STATUSES.includes(d.data().status)
  );

  const bookingId = await db.runTransaction(async (tx) => {
    const snap = await tx.get(journeyRefDoc);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND: Journey'), { status: 404 });
    const j = snap.data()!;
    if (j.driverUid === passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED: Drivers cannot book seats on their own journey'), {
        status: 403,
        code: 'SELF_BOOKING_FORBIDDEN',
      });
    }
    if (!['BOOKING_OPEN', 'CONFIRMED'].includes(j.status)) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Journey is not open for booking'), { status: 409 });
    }
    if (Number(j.availableSeats) < seatsRequested) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Not enough seats available'), { status: 409 });
    }
    if (Number(j.departureAt) <= Date.now() + 10 * 60 * 1000) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Departure too soon to book'), { status: 409 });
    }

    for (const ed of existingActiveRefs) {
      const fresh = await tx.get(ed.ref);
      if (!fresh.exists) continue;
      const eb = fresh.data()!;
      if (ACTIVE_BOOKING_STATUSES.includes(eb.status)) {
        throw Object.assign(
          new Error(
            `FAILED_PRECONDITION: You already have an active booking (${eb.bookingReference}) on this journey`
          ),
          { status: 409, code: 'DUPLICATE_ACTIVE_BOOKING', bookingId: ed.id }
        );
      }
    }

    let agreedPriceZar = Number(j.pricePerSeatZar) * seatsRequested;
    let deviationKm = 0;
    const pickupPoint = body.pickupPoint || j.pickupPoint;
    if (
      body.pickupPoint?.latitude != null &&
      j.pickupPoint?.latitude != null &&
      (Math.abs(body.pickupPoint.latitude - j.pickupPoint.latitude) > 0.0001 ||
        Math.abs(body.pickupPoint.longitude - j.pickupPoint.longitude) > 0.0001)
    ) {
      deviationKm = haversineKm(j.pickupPoint, body.pickupPoint);
      // Transparent detour surcharge: R8/km extra, passenger must see before accept.
      agreedPriceZar = Math.round((agreedPriceZar + deviationKm * 8) * 100) / 100;
    }

    const publishedTotal = Number(j.pricePerSeatZar) * seatsRequested;
    const priceIncreased = agreedPriceZar > publishedTotal + 0.009;
    if (priceIncreased) {
      const accepted = Number(body.acceptedAgreedPriceZar);
      if (!Number.isFinite(accepted) || Math.abs(accepted - agreedPriceZar) > 0.05) {
        throw Object.assign(
          new Error(
            `PRICE_ACCEPTANCE_REQUIRED: Proposed fare ZAR ${agreedPriceZar.toFixed(2)} ` +
              `(published ${publishedTotal.toFixed(2)} + detour). Resubmit with acceptedAgreedPriceZar.`
          ),
          {
            status: 409,
            code: 'PRICE_ACCEPTANCE_REQUIRED',
            proposedAgreedPriceZar: agreedPriceZar,
            publishedTotalZar: publishedTotal,
            deviationKm: Math.round(deviationKm * 100) / 100,
          }
        );
      }
    }

    const availableSeats = Number(j.availableSeats) - seatsRequested;
    const nextStatus = availableSeats <= 0 ? 'FULL' : j.status;
    tx.update(journeyRefDoc, {
      availableSeats,
      heldSeats: Number(j.heldSeats || 0) + seatsRequested,
      status: nextStatus,
      updatedAt: now,
    });

    const bookingDoc = bookingCol.doc();
    tx.set(bookingDoc, {
      bookingReference: bookingRef(),
      journeyId,
      passengerUid,
      driverUid: j.driverUid,
      seatsRequested,
      pickupPoint,
      dropoffPoint: body.dropoffPoint || j.dropoffPoint,
      agreedPriceZar,
      publishedPricePerSeatZar: j.pricePerSeatZar,
      deviationKm: Math.round(deviationKm * 100) / 100,
      // Material detours (≥0.5 km) need explicit driver approval.
      deviationApproved: deviationKm < 0.5,
      passengerPriceAccepted: priceIncreased === true,
      status: 'SEAT_HELD',
      holdExpiresAt: holdUntil,
      paymentMethod: body.paymentMethod === 'ELECTRONIC' ? 'ELECTRONIC' : 'CASH',
      paymentStatus: body.paymentMethod === 'ELECTRONIC' ? 'SANDBOX_PENDING' : 'UNPAID',
      pickupCodeHash: hashCode(pickupCode, 'pickup'),
      dropoffCodeHash: hashCode(dropoffCode, 'dropoff'),
      pickupCodePlain: pickupCode,
      dropoffCodePlain: dropoffCode,
      luggageNotes: String(body.luggageNotes || '').slice(0, 200),
      createdAt: now,
      updatedAt: now,
      confirmedAt: null,
      productLabel: 'Elite Rides',
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    return bookingDoc.id;
  });

  const bookingSnap = await bookingCol.doc(bookingId).get();
  const booking = bookingSnap.data()!;
  await notify(
    booking.driverUid,
    'Elite Rides seat request',
    `${seatsRequested} seat(s) requested on ${booking.bookingReference}`,
    'ELITE_RIDES_SEAT_REQUEST',
    { bookingId, journeyId }
  );
  return publicBooking(bookingId, booking, { includeCodes: false });
}

export async function acceptSeatBooking(driverUid: string, bookingId: string) {
  await assertApprovedEliteDriver(driverUid);
  const bookingRef = db.collection('journey_bookings').doc(bookingId);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(bookingRef);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const b = snap.data()!;
    if (b.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    if (!['SEAT_HELD', 'REQUESTED'].includes(b.status)) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot accept status ${b.status}`), { status: 409 });
    }
    if (b.holdExpiresAt && Number(b.holdExpiresAt) < now && b.status === 'SEAT_HELD') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Seat hold expired'), { status: 409 });
    }
    const journeyRef = db.collection('driver_journeys').doc(b.journeyId);
    const jSnap = await tx.get(journeyRef);
    if (!jSnap.exists) throw Object.assign(new Error('NOT_FOUND: Journey'), { status: 404 });
    const j = jSnap.data()!;
    if (!['BOOKING_OPEN', 'FULL', 'CONFIRMED'].includes(j.status)) {
      throw Object.assign(
        new Error(`FAILED_PRECONDITION: Cannot accept booking — journey is ${j.status}`),
        { status: 409, code: 'JOURNEY_NOT_ACCEPTABLE' }
      );
    }
    const materialDeviation = Number(b.deviationKm || 0) >= 0.5 && b.deviationApproved !== true;
    const withinT2 =
      Number(j.departureAt) - now < ELITE_RIDES_CONFIG.reconfirmLeadMs;
    const journeyAlreadyReconfirmed = !!j.reconfirmedAt;
    // Driver accept inside T-2 (or after explicit reconfirm) confirms the seat.
    // Outside T-2 without reconfirm → ACCEPTED until driver reconfirms the journey.
    // Material detours stay ACCEPTED until deviation is approved.
    let nextStatus: BookingStatus = 'ACCEPTED';
    if (!materialDeviation && (withinT2 || journeyAlreadyReconfirmed)) nextStatus = 'CONFIRMED';
    tx.update(bookingRef, {
      status: nextStatus,
      confirmedAt: nextStatus === 'CONFIRMED' ? now : null,
      updatedAt: now,
      heldReleased: true,
      awaitingDeviationApproval: materialDeviation,
      atRiskFrom: FieldValue.delete(),
    });
    const journeyPatch: Record<string, unknown> = {
      heldSeats: Math.max(0, Number(j.heldSeats || 0) - Number(b.seatsRequested)),
      updatedAt: now,
    };
    // Accepting a seat inside the T-2 window is an active driver confirmation of the journey.
    if (withinT2 && !journeyAlreadyReconfirmed) {
      journeyPatch.reconfirmedAt = now;
      journeyPatch.atRisk = false;
      if (['BOOKING_OPEN', 'FULL', 'PUBLISHED'].includes(String(j.status))) {
        journeyPatch.status = 'CONFIRMED';
      }
    }
    tx.update(journeyRef, journeyPatch);
  });
  const snap = await bookingRef.get();
  const b = snap.data()!;
  await notify(
    b.passengerUid,
    b.status === 'CONFIRMED' ? 'Journey confirmed' : 'Seat request accepted',
    `Booking ${b.bookingReference} is ${b.status}. Pickup/drop-off codes unlock after confirmation.`,
    'ELITE_RIDES_ACCEPTED',
    { bookingId }
  );
  return publicBooking(bookingId, b, { includeCodes: b.status === 'CONFIRMED' });
}

/**
 * Passenger cancels own seat booking. Restores inventory transactionally.
 * Idempotent if already CANCELLED by this passenger.
 */
export async function cancelPassengerBooking(
  passengerUid: string,
  bookingId: string,
  reason?: string
) {
  const bookingRef = db.collection('journey_bookings').doc(bookingId);
  const now = Date.now();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(bookingRef);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const b = snap.data()!;
    if (b.passengerUid !== passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    if (b.status === 'CANCELLED' && b.cancelledBy === 'PASSENGER') {
      return; // idempotent
    }
    if (['BOARDED', 'COMPLETED', 'NO_SHOW'].includes(b.status)) {
      throw Object.assign(
        new Error(`FAILED_PRECONDITION: Cannot cancel booking in status ${b.status}`),
        { status: 409 }
      );
    }
    if (!['REQUESTED', 'SEAT_HELD', 'ACCEPTED', 'CONFIRMED', 'AT_RISK', 'REJECTED', 'EXPIRED'].includes(b.status)) {
      throw Object.assign(
        new Error(`FAILED_PRECONDITION: Cannot cancel booking in status ${b.status}`),
        { status: 409 }
      );
    }
    // REJECTED/EXPIRED: mark cancelled for passenger history without seat math.
    const restoresSeats = ['REQUESTED', 'SEAT_HELD', 'ACCEPTED', 'CONFIRMED', 'AT_RISK'].includes(b.status);
    if (restoresSeats && ['ACCEPTED', 'CONFIRMED', 'AT_RISK'].includes(b.status)) {
      const journeySnap = await tx.get(db.collection('driver_journeys').doc(b.journeyId));
      if (journeySnap.exists) {
        const j = journeySnap.data()!;
        const lead = Number(j.departureAt) - now;
        if (lead < ELITE_RIDES_CONFIG.passengerCancelMinLeadMs && lead > 0) {
          throw Object.assign(
            new Error(
              'FAILED_PRECONDITION: Too close to departure to cancel (minimum 30 minutes). Contact support if needed.'
            ),
            { status: 409, code: 'CANCEL_TOO_LATE' }
          );
        }
      }
    }

    if (restoresSeats) {
      const journeyRef = db.collection('driver_journeys').doc(b.journeyId);
      const jSnap = await tx.get(journeyRef);
      if (jSnap.exists) {
        const j = jSnap.data()!;
        if (!['CANCELLED', 'COMPLETED', 'EXPIRED', 'DEPARTED'].includes(j.status)) {
          const seats = Number(b.seatsRequested || 1);
          const availableSeats = Number(j.availableSeats || 0) + seats;
          const heldDelta =
            b.status === 'SEAT_HELD' || b.status === 'REQUESTED'
              ? Math.max(0, Number(j.heldSeats || 0) - seats)
              : Number(j.heldSeats || 0);
          tx.update(journeyRef, {
            availableSeats,
            heldSeats: heldDelta,
            status: j.status === 'FULL' && availableSeats > 0 ? 'BOOKING_OPEN' : j.status,
            updatedAt: now,
          });
        }
      }
    }

    tx.update(bookingRef, {
      status: 'CANCELLED',
      cancelledBy: 'PASSENGER',
      cancellationReason: String(reason || 'PASSENGER_CANCELLED').slice(0, 120),
      updatedAt: now,
    });
  });

  const snap = await bookingRef.get();
  const b = snap.data()!;
  try {
    await notify(
      b.driverUid,
      'Seat booking cancelled',
      `Passenger cancelled ${b.bookingReference}.`,
      'ELITE_RIDES_PASSENGER_CANCEL',
      { bookingId, journeyId: b.journeyId }
    );
  } catch {
    /* best-effort */
  }
  return publicBooking(bookingId, b, { includeCodes: false });
}

export async function rejectSeatBooking(driverUid: string, bookingId: string) {
  await assertApprovedEliteDriver(driverUid);
  const bookingRef = db.collection('journey_bookings').doc(bookingId);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(bookingRef);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const b = snap.data()!;
    if (b.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    if (!['SEAT_HELD', 'REQUESTED'].includes(b.status)) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Booking not rejectable'), { status: 409 });
    }
    const journeyRef = db.collection('driver_journeys').doc(b.journeyId);
    const jSnap = await tx.get(journeyRef);
    const j = jSnap.data()!;
    tx.update(bookingRef, { status: 'REJECTED', updatedAt: now });
    tx.update(journeyRef, {
      availableSeats: Number(j.availableSeats) + Number(b.seatsRequested),
      heldSeats: Math.max(0, Number(j.heldSeats || 0) - Number(b.seatsRequested)),
      status: j.status === 'FULL' ? 'BOOKING_OPEN' : j.status,
      updatedAt: now,
    });
  });
  const snap = await bookingRef.get();
  return publicBooking(bookingId, snap.data()!);
}

export async function reconfirmJourney(driverUid: string, journeyId: string) {
  const ref = db.collection('driver_journeys').doc(journeyId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const j = snap.data()!;
  if (j.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  const now = Date.now();
  const lead = Number(j.departureAt) - now;
  if (lead > ELITE_RIDES_CONFIG.reconfirmLeadMs + 15 * 60 * 1000) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Reconfirm only within ~2 hours of departure'), {
      status: 409,
    });
  }
  // Journey reconfirm clears T-2 risk. It must NOT auto-confirm SEAT_HELD — that bypasses driver Accept.
  await ref.update({
    status: 'CONFIRMED',
    reconfirmedAt: now,
    atRisk: false,
    updatedAt: now,
  });
  const bookings = await loadJourneyBookingDocs(journeyId);
  if (bookings.truncated) {
    throw Object.assign(
      new Error(
        'FAILED_PRECONDITION: Journey booking volume exceeds safe read bound; refuse incomplete reconfirm.'
      ),
      { status: 409, code: 'JOURNEY_BOOKINGS_TRUNCATED' }
    );
  }
  const batch = db.batch();
  const promoted: Array<{ id: string; passengerUid: string; pickupCodePlain: string }> = [];
  for (const doc of bookings.docs) {
    const b = doc.data();
    // ACCEPTED = driver already accepted, awaiting journey reconfirm.
    // AT_RISK = accepted booking flagged because journey entered T-2 without reconfirm.
    if (b.status === 'ACCEPTED' || b.status === 'AT_RISK') {
      batch.update(doc.ref, {
        status: 'CONFIRMED',
        confirmedAt: now,
        updatedAt: now,
        atRiskFrom: FieldValue.delete(),
      });
      promoted.push({
        id: doc.id,
        passengerUid: String(b.passengerUid),
        pickupCodePlain: String(b.pickupCodePlain || ''),
      });
    }
  }
  if (promoted.length > 0) {
    await batch.commit();
  }
  for (const row of promoted) {
    await notify(
      row.passengerUid,
      'Departure confirmed',
      `${j.bookingReference}: pickup code ${row.pickupCodePlain}. Drop-off code arrives after boarding.`,
      'ELITE_RIDES_RECONFIRMED',
      { bookingId: row.id, journeyId }
    );
  }
  return publicJourney(journeyId, {
    ...j,
    status: 'CONFIRMED',
    reconfirmedAt: now,
    atRisk: false,
    updatedAt: now,
  });
}

export async function verifyPickupCode(driverUid: string, bookingId: string, code: string) {
  const ref = db.collection('journey_bookings').doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const b = snap.data()!;
  if (b.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (!['CONFIRMED', 'ACCEPTED'].includes(b.status)) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Booking not ready for boarding'), { status: 409 });
  }
  const attempts = Number(b.pickupPinAttempts || 0);
  if (attempts >= 5) throw Object.assign(new Error('FAILED_PRECONDITION: Too many PIN attempts'), { status: 429 });
  if (hashCode(code, 'pickup') !== b.pickupCodeHash) {
    await ref.update({ pickupPinAttempts: attempts + 1, updatedAt: Date.now() });
    throw Object.assign(new Error('INVALID_ARGUMENT: Incorrect pickup code'), { status: 400 });
  }
  await ref.update({
    status: 'BOARDED',
    boardedAt: Date.now(),
    updatedAt: Date.now(),
    pickupCodePlain: null,
  });
  return { verified: true, status: 'BOARDED' };
}

export async function verifyDropoffCode(driverUid: string, bookingId: string, code: string) {
  const ref = db.collection('journey_bookings').doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const b = snap.data()!;
  if (b.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (b.status !== 'BOARDED') {
    throw Object.assign(new Error('FAILED_PRECONDITION: Passenger must be boarded first'), { status: 409 });
  }
  const attempts = Number(b.dropoffPinAttempts || 0);
  if (attempts >= 5) throw Object.assign(new Error('FAILED_PRECONDITION: Too many PIN attempts'), { status: 429 });
  if (hashCode(code, 'dropoff') !== b.dropoffCodeHash) {
    await ref.update({ dropoffPinAttempts: attempts + 1, updatedAt: Date.now() });
    throw Object.assign(new Error('INVALID_ARGUMENT: Incorrect drop-off code'), { status: 400 });
  }
  const now = Date.now();
  const commissionZar =
    Math.round(Number(b.agreedPriceZar) * ELITE_RIDES_CONFIG.commissionRate * 100) / 100;
  const driverNetZar = Math.round((Number(b.agreedPriceZar) - commissionZar) * 100) / 100;
  const paymentMethod = b.paymentMethod === 'ELECTRONIC' ? 'ELECTRONIC' : 'CASH';
  const paymentStatus =
    paymentMethod === 'CASH'
      ? 'CASH_COLLECTED_PENDING_COMMISSION'
      : 'SANDBOX_SETTLED_NOT_LIVE';
  await ref.update({
    status: 'COMPLETED',
    completedAt: now,
    updatedAt: now,
    dropoffCodePlain: null,
    paymentStatus,
    ledgerPosted: false,
    platformCommissionZar: FieldValue.delete(),
    driverNetZar: FieldValue.delete(),
  });
  const { saveEliteRideCompanyFinancial } = await import('./companyTripFinancials');
  await saveEliteRideCompanyFinancial({
    bookingId,
    driverUid,
    grossFareCents: Math.round(Number(b.agreedPriceZar) * 100),
    commissionAmountCents: Math.round(commissionZar * 100),
    driverNetCents: Math.round(driverNetZar * 100),
    paymentMethod,
    paymentStatus,
    now,
  });

  // Cash commission is recorded separately from money the platform actually received.
  try {
    const { recordTripCompletion } = await import('./ledgerService');
    await recordTripCompletion({
      driverUid,
      tripId: `elite-rides-${bookingId}`,
      grossFareCents: Math.round(Number(b.agreedPriceZar) * 100),
      commissionAmountCents: Math.round(commissionZar * 100),
      driverNetCents: Math.round(driverNetZar * 100),
      tipsCents: 0,
      paymentMethod: paymentMethod === 'ELECTRONIC' ? 'ELECTRONIC' : 'CASH',
      commissionRateType: 'ELITE_RIDES_15PCT',
    });
    await ref.update({ ledgerPosted: true, updatedAt: Date.now() });
  } catch (err: any) {
    // Completion still succeeds; ledger can be reconciled later. Never fabricate payment success.
    await ref.update({
      ledgerPostError: String(err?.message || 'ledger_failed').slice(0, 200),
      updatedAt: Date.now(),
    });
  }

  return {
    verified: true,
    status: 'COMPLETED',
    platformCommissionZar: commissionZar,
    driverNetZar,
    paymentNote:
      paymentMethod === 'ELECTRONIC'
        ? 'Card sandbox only — no live charge was made.'
        : 'Cash collected by driver; platform commission owed separately.',
  };
}

/** Driver approves a material pickup/route deviation after reviewing the adjusted fare. */
export async function approveBookingDeviation(driverUid: string, bookingId: string) {
  const ref = db.collection('journey_bookings').doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const b = snap.data()!;
  if (b.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (!['ACCEPTED', 'SEAT_HELD', 'CONFIRMED'].includes(b.status)) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Booking not eligible for deviation approval'), {
      status: 409,
    });
  }
  const now = Date.now();
  const journeySnap = await db.collection('driver_journeys').doc(b.journeyId).get();
  const j = journeySnap.data()!;
  const needsImmediate = Number(j.departureAt) - now < ELITE_RIDES_CONFIG.reconfirmLeadMs;
  const nextStatus: BookingStatus =
    needsImmediate || b.status === 'CONFIRMED' ? 'CONFIRMED' : 'ACCEPTED';
  await ref.update({
    deviationApproved: true,
    awaitingDeviationApproval: false,
    status: nextStatus,
    confirmedAt: nextStatus === 'CONFIRMED' ? now : b.confirmedAt ?? null,
    updatedAt: now,
  });
  await notify(
    b.passengerUid,
    'Route change approved',
    `${b.bookingReference}: driver approved your pickup adjustment.`,
    'ELITE_RIDES_DEVIATION_APPROVED',
    { bookingId }
  );
  const fresh = await ref.get();
  return publicBooking(bookingId, fresh.data()!, { includeCodes: nextStatus === 'CONFIRMED' });
}

/** Passenger accepts a driver-proposed seat price increase on an open journey. */
export async function acceptJourneyPriceIncrease(passengerUid: string, bookingId: string, acceptedPricePerSeatZar: number) {
  const bookingRef = db.collection('journey_bookings').doc(bookingId);
  const bookingSnap = await bookingRef.get();
  if (!bookingSnap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const b = bookingSnap.data()!;
  if (b.passengerUid !== passengerUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  const journeyRef = db.collection('driver_journeys').doc(b.journeyId);
  const journeySnap = await journeyRef.get();
  if (!journeySnap.exists) throw Object.assign(new Error('NOT_FOUND: Journey'), { status: 404 });
  const j = journeySnap.data()!;
  const pending = Number(j.pendingPricePerSeatZar);
  if (!j.priceIncreaseRequiresAcceptance || !Number.isFinite(pending)) {
    throw Object.assign(new Error('FAILED_PRECONDITION: No pending price increase'), { status: 409 });
  }
  if (Math.abs(acceptedPricePerSeatZar - pending) > 0.05) {
    throw Object.assign(
      new Error(`INVALID_ARGUMENT: acceptedPricePerSeatZar must equal pending ${pending}`),
      { status: 400 }
    );
  }
  const now = Date.now();
  const newAgreed = Math.round(pending * Number(b.seatsRequested) * 100) / 100;
  // Apply only for this booking; journey published price updates when driver confirms all accepted or separately.
  await bookingRef.update({
    agreedPriceZar: newAgreed,
    publishedPricePerSeatZar: pending,
    passengerPriceAccepted: true,
    priceIncreaseAcceptedAt: now,
    updatedAt: now,
  });
  await journeyRef.update({
    pricePerSeatZar: pending,
    pendingPricePerSeatZar: null,
    priceIncreaseRequiresAcceptance: false,
    updatedAt: now,
  });
  const fresh = await bookingRef.get();
  return publicBooking(bookingId, fresh.data()!);
}

/** Persisted resume point for the T-2 sweep (only present while a previous sweep was cut short). */
export const AT_RISK_CURSOR_DOC = 'system_state/elite_rides_at_risk_cursor';
const AT_RISK_OPEN_STATUSES = new Set(['BOOKING_OPEN', 'FULL', 'PUBLISHED']);
const AT_RISK_MAX_PAGE_SIZE = 200;
const AT_RISK_DEFAULT_MAX_PAGES = 25;

export type AtRiskSweepOptions = {
  /** Max pages (each `pageSize` journeys) read in this run. Bounds Firestore reads per run. Default 25. */
  maxPages?: number;
  /** Use/maintain the persisted cursor so a cut-short sweep continues where it stopped. Default true. */
  resume?: boolean;
  /** Test seams. Errors thrown from hooks propagate (they simulate a process crash). */
  hooks?: {
    beforeJourney?: (journeyId: string) => Promise<void> | void;
    afterPage?: (page: number) => Promise<void> | void;
  };
  now?: number;
};

export type AtRiskSweepResult = {
  journeysMarked: number;
  bookingsMarked: number;
  scanned: number;
  pages: number;
  skippedNotDue: number;
  failed: number;
  /** True when the page budget ran out before the whole window was covered. The cursor is persisted and the next run resumes. */
  truncated: boolean;
  /** Set when Firestore reported RESOURCE_EXHAUSTED. The run stopped immediately and did NOT retry. */
  aborted?: 'RESOURCE_EXHAUSTED';
};

function isResourceExhausted(err: any): boolean {
  return err?.code === 8 || /RESOURCE_EXHAUSTED/i.test(String(err?.message ?? err?.code ?? ''));
}

type AtRiskCursor = { departureAt: number; id: string };

async function readAtRiskCursor(): Promise<AtRiskCursor | null> {
  const snap = await db.doc(AT_RISK_CURSOR_DOC).get();
  const d = snap.data();
  return snap.exists && typeof d?.departureAt === 'number' && typeof d?.id === 'string'
    ? { departureAt: d.departureAt, id: d.id }
    : null;
}

/**
 * Mark journeys inside the T-2 window that have not been reconfirmed as at-risk.
 *
 * Lifecycle rules (P1 AT_RISK fix):
 * - Journey gets atRisk=true (operational status unchanged).
 * - Only ACCEPTED bookings become AT_RISK (driver already accepted; departure not reconfirmed).
 * - SEAT_HELD / REQUESTED are NEVER mutated here — the driver must still Accept/Reject,
 *   and hold expiry remains the authoritative timeout for pending holds.
 * - Never auto-promote anything to CONFIRMED.
 * - Repeated runs are idempotent (no double notify / no terminal rewrites).
 *
 * Batching (reliability fix): the window is walked in a DETERMINISTIC order (departureAt, document id) with a
 * keyset cursor, `pageSize` journeys per query, at most `maxPages` queries per run — so nothing is silently skipped
 * and every Firestore read is bounded. If the budget runs out, the cursor is persisted and the next run resumes there
 * (then wraps around to cover journeys that became due behind the cursor). Each journey is handled in ONE transaction
 * (journey + its bookings re-read inside), so concurrent workers cannot double-mark or double-notify: only the worker
 * whose transaction performs a transition sends that transition's notification. RESOURCE_EXHAUSTED stops the run
 * immediately (no retry loop); a per-journey failure is counted and retried on the next run.
 */
export async function markUnconfirmedJourneysAtRisk(
  pageSize = 40,
  options: AtRiskSweepOptions = {}
): Promise<AtRiskSweepResult> {
  const size = Math.min(AT_RISK_MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize) || 40));
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? AT_RISK_DEFAULT_MAX_PAGES));
  const useCursor = options.resume !== false;
  const now = options.now ?? Date.now();
  const windowEnd = now + ELITE_RIDES_CONFIG.reconfirmLeadMs;

  const result: AtRiskSweepResult = {
    journeysMarked: 0,
    bookingsMarked: 0,
    scanned: 0,
    pages: 0,
    skippedNotDue: 0,
    failed: 0,
    truncated: false,
  };
  let lastSeen: AtRiskCursor | null = null;

  const processJourney = async (journeyId: string) => {
    const journeyRef = db.collection('driver_journeys').doc(journeyId);
    const outcome = await db.runTransaction(async (tx) => {
      const jSnap = await tx.get(journeyRef);
      const j = jSnap.data();
      if (
        !j ||
        !AT_RISK_OPEN_STATUSES.has(String(j.status || '')) ||
        j.reconfirmedAt ||
        !(Number(j.departureAt) > now && Number(j.departureAt) <= windowEnd)
      ) {
        return { due: false as const };
      }
      const bSnap = await tx.get(
        // Only ACCEPTED seats are moved to AT_RISK; selecting them by status (was: first 100 bookings of any status, so
        // an accepted passenger behind cancelled/rejected rows could miss the at-risk notice). Transaction write ceiling is 500.
        db.collection('journey_bookings').where('journeyId', '==', journeyId).where('status', '==', 'ACCEPTED').limit(JOURNEY_BOOKINGS_READ_MAX * 4)
      );
      const newlyAtRisk = j.atRisk !== true;
      if (newlyAtRisk) tx.update(journeyRef, { atRisk: true, atRiskSince: now, updatedAt: now });
      const bookings: Array<{ id: string; passengerUid: string; bookingReference: string }> = [];
      for (const bDoc of bSnap.docs) {
        const b = bDoc.data();
        // Pending holds stay SEAT_HELD so Accept/Reject/expiry keep working.
        if (b.status !== 'ACCEPTED') continue;
        tx.update(bDoc.ref, { status: 'AT_RISK', atRiskFrom: 'ACCEPTED', updatedAt: now });
        bookings.push({ id: bDoc.id, passengerUid: String(b.passengerUid), bookingReference: String(b.bookingReference) });
      }
      return {
        due: true as const,
        newlyAtRisk,
        bookings,
        driverUid: String(j.driverUid),
        bookingReference: String(j.bookingReference),
      };
    });
    if (!outcome.due) {
      result.skippedNotDue += 1;
      return;
    }
    // Notifications only for transitions THIS transaction performed (another worker's would have been a no-op here).
    if (outcome.newlyAtRisk) {
      result.journeysMarked += 1;
      await notify(
        outcome.driverUid,
        'Reconfirm required',
        `${outcome.bookingReference} departs within 2 hours. Reconfirm now or accepted bookings stay at risk.`,
        'ELITE_RIDES_AT_RISK',
        { journeyId }
      ).catch((e) => console.warn('[EliteRidesAtRisk] journey notify failed', journeyId, e?.message));
    }
    for (const b of outcome.bookings) {
      result.bookingsMarked += 1;
      await notify(
        b.passengerUid,
        'Journey awaiting driver reconfirmation',
        `${b.bookingReference} was accepted but is not confirmed yet. The driver must reconfirm within the 2-hour window.`,
        'ELITE_RIDES_BOOKING_AT_RISK',
        { bookingId: b.id, journeyId }
      ).catch((e) => console.warn('[EliteRidesAtRisk] booking notify failed', b.id, e?.message));
    }
  };

  /** Walks (after, before] in keyset order. Returns true when the range was fully covered. */
  const sweep = async (after: AtRiskCursor | null, upTo: AtRiskCursor | null): Promise<boolean> => {
    let cursor = after;
    for (;;) {
      if (result.pages >= maxPages) {
        result.truncated = true;
        return false;
      }
      let q = db
        .collection('driver_journeys')
        .where('departureAt', '>', now)
        .where('departureAt', '<=', windowEnd)
        .orderBy('departureAt')
        .orderBy(FieldPath.documentId())
        .limit(size);
      if (cursor) q = q.startAfter(cursor.departureAt, cursor.id);
      const snap = await q.get();
      result.pages += 1;
      for (const doc of snap.docs) {
        const here = { departureAt: Number(doc.get('departureAt')), id: doc.id };
        if (
          upTo &&
          (here.departureAt > upTo.departureAt || (here.departureAt === upTo.departureAt && here.id > upTo.id))
        ) {
          return true; // wrapped around to where the previous sweep started
        }
        result.scanned += 1;
        await options.hooks?.beforeJourney?.(doc.id);
        try {
          await processJourney(doc.id);
        } catch (err: any) {
          if (isResourceExhausted(err)) throw err;
          result.failed += 1;
          console.error('[EliteRidesAtRisk] journey failed (will be retried next run)', doc.id, err?.message);
        }
        lastSeen = here;
      }
      await options.hooks?.afterPage?.(result.pages);
      if (snap.size < size) return true;
      cursor = lastSeen;
      if (useCursor && lastSeen) await db.doc(AT_RISK_CURSOR_DOC).set({ ...lastSeen, updatedAt: now });
    }
  };

  try {
    const resumeFrom = useCursor ? await readAtRiskCursor() : null;
    let complete = await sweep(resumeFrom, null);
    if (complete && resumeFrom) {
      // The tail is done; cover journeys that fell behind the cursor since the cut-short sweep.
      complete = await sweep(null, resumeFrom);
    }
    if (useCursor) {
      if (complete && !result.failed) await db.doc(AT_RISK_CURSOR_DOC).delete();
      else if (lastSeen) await db.doc(AT_RISK_CURSOR_DOC).set({ ...(lastSeen as AtRiskCursor), updatedAt: now });
    }
  } catch (err: any) {
    if (isResourceExhausted(err)) {
      result.aborted = 'RESOURCE_EXHAUSTED';
      result.truncated = true;
      // Deliberately NO retry here: the scheduler's next tick resumes from the persisted cursor.
      if (useCursor && lastSeen) {
        await db.doc(AT_RISK_CURSOR_DOC).set({ ...(lastSeen as AtRiskCursor), updatedAt: now }).catch(() => undefined);
      }
    } else {
      throw err;
    }
  }

  if (result.journeysMarked || result.bookingsMarked || result.truncated || result.failed || result.aborted) {
    console.log('[EliteRidesAtRisk] sweep', JSON.stringify(result));
  }
  return result;
}

/** Periodic maintenance: release expired holds + mark T-2 at-risk journeys. */
export async function runEliteRidesMaintenance(): Promise<{ releasedHolds: number } & AtRiskSweepResult> {
  const releasedHolds = await releaseExpiredSeatHolds(40);
  const risk = await markUnconfirmedJourneysAtRisk(40);
  return { releasedHolds, ...risk };
}

async function attachOwnDriverPay(
  driverUid: string,
  rows: Array<{ id: string; view: Record<string, unknown>; raw: FirebaseFirestore.DocumentData }>
) {
  if (rows.length === 0) return [];
  const snaps = await db.getAll(
    ...rows.map((row) => db.collection('company_trip_financials').doc(`elite-rides-${row.id}`))
  );
  return rows.map((row, index) => {
    const company = snaps[index]?.data();
    const owned = company?.driverUid === driverUid;
    const commissionZar =
      owned && typeof company?.commissionAmountCents === 'number'
        ? company.commissionAmountCents / 100
        : typeof row.raw.platformCommissionZar === 'number'
          ? row.raw.platformCommissionZar
          : null;
    const netZar =
      owned && typeof company?.driverNetCents === 'number'
        ? company.driverNetCents / 100
        : typeof row.raw.driverNetZar === 'number'
          ? row.raw.driverNetZar
          : null;
    return { ...row.view, platformCommissionZar: commissionZar, driverNetZar: netZar };
  });
}

export async function listJourneyBookingsForDriver(driverUid: string, journeyId?: string) {
  let q: FirebaseFirestore.Query = db.collection('journey_bookings').where('driverUid', '==', driverUid);
  if (journeyId) q = q.where('journeyId', '==', journeyId);
  const snap = await q.limit(80).get();
  return attachOwnDriverPay(
    driverUid,
    snap.docs.map((d) => ({
      id: d.id,
      view: publicBooking(d.id, d.data(), { includeCodes: false }),
      raw: d.data(),
    }))
  );
}

export async function listMySeatBookings(passengerUid: string) {
  const snap = await db.collection('journey_bookings').where('passengerUid', '==', passengerUid).limit(50).get();
  return snap.docs.map((d) => {
    const data = d.data();
    const includeCodes = ['CONFIRMED', 'BOARDED'].includes(data.status);
    return publicBooking(d.id, data, { includeCodes });
  });
}

export async function getSeatBooking(uid: string, bookingId: string, role: 'PASSENGER' | 'DRIVER') {
  const snap = await db.collection('journey_bookings').doc(bookingId).get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.data()!;
  if (role === 'PASSENGER' && data.passengerUid !== uid) {
    throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  }
  if (role === 'DRIVER' && data.driverUid !== uid) {
    throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  }
  const includeCodes =
    role === 'PASSENGER'
      ? ['CONFIRMED', 'BOARDED'].includes(data.status)
      : ['CONFIRMED', 'BOARDED', 'ACCEPTED'].includes(data.status);
  const view = publicBooking(bookingId, data, { includeCodes });
  if (role !== 'DRIVER') return view;
  const [withPay] = await attachOwnDriverPay(uid, [{ id: bookingId, view, raw: data }]);
  return withPay;
}

export async function adminListJourneys(limit = 50) {
  const snap = await db.collection('driver_journeys').orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => publicJourney(d.id, d.data()));
}

export async function adminListBookings(limit = 50) {
  const snap = await db.collection('journey_bookings').orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => publicBooking(d.id, d.data()));
}

/**
 * Waitlist does not reserve a seat. When a seat is released, the oldest WAITING
 * entry is marked OFFERED (passenger must still call requestSeatBooking).
 */
export async function joinJourneyWaitlist(passengerUid: string, journeyId: string, seatsRequested = 1) {
  const seats = Math.max(1, Math.min(6, Number(seatsRequested) || 1));
  const journey = await db.collection('driver_journeys').doc(journeyId).get();
  if (!journey.exists) throw Object.assign(new Error('NOT_FOUND: Journey'), { status: 404 });
  const j = journey.data()!;
  if (Number(j.availableSeats) >= seats && ['BOOKING_OPEN', 'CONFIRMED'].includes(j.status)) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Seats are available — book directly.'), { status: 409 });
  }
  const existing = await db
    .collection('journey_waitlist')
    .where('journeyId', '==', journeyId)
    .where('passengerUid', '==', passengerUid)
    .where('status', '==', 'WAITING')
    .limit(1)
    .get();
  if (!existing.empty) {
    return { waitlistId: existing.docs[0].id, ...existing.docs[0].data(), alreadyWaiting: true };
  }
  const ref = db.collection('journey_waitlist').doc();
  const record = {
    waitlistId: ref.id,
    journeyId,
    passengerUid,
    seatsRequested: seats,
    status: 'WAITING',
    createdAt: Date.now(),
    offeredAt: null as number | null,
    offerExpiresAt: null as number | null,
  };
  await ref.set(record);
  return record;
}

export async function promoteJourneyWaitlist(journeyId: string): Promise<string | null> {
  const journey = await db.collection('driver_journeys').doc(journeyId).get();
  if (!journey.exists) return null;
  const available = Number(journey.data()?.availableSeats || 0);
  if (available < 1) return null;
  const waiting = {
    docs: await collectAll(
      db.collection('journey_waitlist').where('journeyId', '==', journeyId).where('status', '==', 'WAITING'),
      { label: 'journey-waitlist', ceiling: 5000 }
    ),
  };
  const next = waiting.docs
    .map((d) => ({ id: d.id, ...d.data() } as any))
    .filter((w) => Number(w.seatsRequested) <= available)
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))[0];
  if (!next) return null;
  const now = Date.now();
  await db.collection('journey_waitlist').doc(next.id).set(
    {
      status: 'OFFERED',
      offeredAt: now,
      offerExpiresAt: now + 10 * 60 * 1000,
      note: 'Seat may be available. This offer does not reserve inventory until you book.',
    },
    { merge: true }
  );
  return next.id;
}
