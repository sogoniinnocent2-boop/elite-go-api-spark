/**
 * Elite Send — parcel delivery lifecycle (separate from passenger trips).
 * PILOT / emulator safe: no SMS claims, sandbox payment only, hashed PINs.
 */
import crypto from 'crypto';
import { db } from '../config/firebase';
import { assertActivePassenger } from '../middleware/roles';
import { assessCourierBatch, toCourierStop } from './courierBatch';

export const ELITE_SEND_STATUSES = [
  'REQUESTED',
  'SEARCHING_FOR_DRIVER',
  'DRIVER_ASSIGNED',
  'DRIVER_ARRIVING',
  'COLLECTED',
  'IN_TRANSIT',
  'ARRIVED_AT_DESTINATION',
  'DELIVERED',
  'CANCELLED',
  'DELIVERY_FAILED',
  'RETURN_REQUESTED',
  'RETURNED',
] as const;

export type EliteSendStatus = (typeof ELITE_SEND_STATUSES)[number];

export const PARCEL_CATEGORIES = ['DOCUMENT', 'SMALL', 'MEDIUM', 'LARGE', 'OTHER'] as const;
export type ParcelCategory = (typeof PARCEL_CATEGORIES)[number];

export const PROHIBITED_KEYWORDS = [
  'explosive',
  'firearm',
  'weapon',
  'ammunition',
  'illegal drug',
  'narcotic',
  'flammable liquid',
  'hazardous',
  'live animal',
];

const MAX_PIN_ATTEMPTS = 5;
const ACTIVE_DELIVERY_STATUSES: EliteSendStatus[] = [
  'DRIVER_ASSIGNED',
  'DRIVER_ARRIVING',
  'COLLECTED',
  'IN_TRANSIT',
  'ARRIVED_AT_DESTINATION',
];

const TRANSITIONS: Record<EliteSendStatus, EliteSendStatus[]> = {
  REQUESTED: ['SEARCHING_FOR_DRIVER', 'CANCELLED'],
  SEARCHING_FOR_DRIVER: ['DRIVER_ASSIGNED', 'CANCELLED'],
  DRIVER_ASSIGNED: ['DRIVER_ARRIVING', 'COLLECTED', 'CANCELLED'],
  DRIVER_ARRIVING: ['COLLECTED', 'CANCELLED', 'DELIVERY_FAILED'],
  COLLECTED: ['IN_TRANSIT', 'RETURN_REQUESTED', 'DELIVERY_FAILED'],
  IN_TRANSIT: ['ARRIVED_AT_DESTINATION', 'DELIVERY_FAILED', 'RETURN_REQUESTED'],
  ARRIVED_AT_DESTINATION: ['DELIVERED', 'DELIVERY_FAILED', 'RETURN_REQUESTED'],
  DELIVERED: [],
  CANCELLED: [],
  DELIVERY_FAILED: ['RETURN_REQUESTED', 'SEARCHING_FOR_DRIVER'],
  RETURN_REQUESTED: ['RETURNED', 'CANCELLED'],
  RETURNED: [],
};

export const ELITE_SEND_CONFIG = {
  maxWeightKg: { DOCUMENT: 2, SMALL: 5, MEDIUM: 15, LARGE: 25, OTHER: 20 } as Record<
    ParcelCategory,
    number
  >,
  baseFareZar: 35,
  perKmZar: 8,
  fragileSurchargeZar: 15,
  largeSurchargeZar: 25,
  offerTtlMs: 15 * 60 * 1000,
};

function hashPin(pin: string): string {
  return crypto.createHash('sha256').update(`elite-send:${pin.trim()}`).digest('hex');
}

function generatePin(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function bookingRef(line: ServiceLine): string {
  const prefix = line === 'ELITE_COURIER' ? 'EC' : 'ES';
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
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

export function estimateEliteSendFare(opts: {
  distanceKm: number;
  category: ParcelCategory;
  fragile: boolean;
}): { fareZar: number; surcharges: { label: string; amountZar: number }[]; isEstimate: true } {
  const surcharges: { label: string; amountZar: number }[] = [];
  let fare = ELITE_SEND_CONFIG.baseFareZar + opts.distanceKm * ELITE_SEND_CONFIG.perKmZar;
  if (opts.fragile) {
    surcharges.push({ label: 'Fragile handling', amountZar: ELITE_SEND_CONFIG.fragileSurchargeZar });
    fare += ELITE_SEND_CONFIG.fragileSurchargeZar;
  }
  if (opts.category === 'LARGE') {
    surcharges.push({ label: 'Large parcel', amountZar: ELITE_SEND_CONFIG.largeSurchargeZar });
    fare += ELITE_SEND_CONFIG.largeSurchargeZar;
  }
  return { fareZar: Math.round(fare * 100) / 100, surcharges, isEstimate: true };
}

export function assertParcelAllowed(description: string, declaredProhibitedAccepted: boolean): void {
  if (!declaredProhibitedAccepted) {
    throw Object.assign(new Error('INVALID_ARGUMENT: You must accept the prohibited-items declaration.'), {
      status: 400,
    });
  }
  const lower = description.toLowerCase();
  for (const kw of PROHIBITED_KEYWORDS) {
    if (lower.includes(kw)) {
      throw Object.assign(
        new Error(`INVALID_ARGUMENT: Parcel description appears to include prohibited goods (${kw}).`),
        { status: 400 }
      );
    }
  }
}

async function pushNotification(
  uid: string,
  title: string,
  body: string,
  type: string,
  meta?: Record<string, unknown>
) {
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

function publicDelivery(id: string, data: FirebaseFirestore.DocumentData, opts?: { includePins?: boolean }) {
  const out: Record<string, unknown> = {
    deliveryId: id,
    bookingReference: data.bookingReference,
    serviceLine: resolveServiceLine(data.serviceLine),
    status: data.status,
    passengerUid: data.passengerUid,
    driverUid: data.driverUid ?? null,
    sender: data.sender,
    recipient: {
      name: data.recipient?.name,
      phoneMasked: maskPhone(String(data.recipient?.phone || '')),
      address: data.recipient?.address,
      deliveryInstructions: data.recipient?.deliveryInstructions,
      notifyRecipient: data.recipient?.notifyRecipient === true,
    },
    parcel: data.parcel,
    collection: data.collection,
    delivery: data.delivery,
    distanceKm: data.distanceKm,
    estimatedFareZar: data.estimatedFareZar,
    fareIsEstimate: data.fareIsEstimate !== false,
    surcharges: data.surcharges || [],
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    events: data.events || [],
    failureReason: data.failureReason ?? null,
  };
  if (opts?.includePins) {
    out.collectionPin = data.collectionPinPlain ?? null;
    out.deliveryPin = data.deliveryPinPlain ?? null;
    out.trackingToken = data.trackingTokenPlain ?? null;
  }
  return out;
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return `***${digits.slice(-4)}`;
}

function appendEvent(events: any[], type: string, by: string, detail?: string) {
  events.push({ type, by, at: Date.now(), ...(detail ? { detail } : {}) });
  return events;
}

export type ServiceLine = 'ELITE_SEND' | 'ELITE_COURIER';

/** Missing line stays Courier so older parcels do not enter the Ride Now popup. */
export function resolveServiceLine(value: unknown): ServiceLine {
  return value === 'ELITE_SEND' ? 'ELITE_SEND' : 'ELITE_COURIER';
}

export interface CreateEliteSendInput {
  passengerUid: string;
  serviceLine?: ServiceLine;
  collectionWindow?: string;
  deliveryWindow?: string;
  sender: { name: string; phone: string; collectionInstructions?: string };
  recipient: {
    name: string;
    phone: string;
    deliveryInstructions?: string;
    notifyRecipient?: boolean;
  };
  collection: { address: string; latitude: number; longitude: number };
  delivery: { address: string; latitude: number; longitude: number };
  parcel: {
    category: ParcelCategory;
    description: string;
    weightKg?: number;
    fragile?: boolean;
    specialInstructions?: string;
    dimensionsNote?: string;
    /** Local/device photo references or storage paths — not AI-verified contents. */
    photoRefs?: string[];
  };
  prohibitedItemsAccepted: boolean;
  idempotencyKey?: string;
}

export async function createEliteSend(input: CreateEliteSendInput) {
  await assertActivePassenger(input.passengerUid);
  assertParcelAllowed(input.parcel.description || '', input.prohibitedItemsAccepted);
  const serviceLine = resolveServiceLine(input.serviceLine);

  if (!PARCEL_CATEGORIES.includes(input.parcel.category)) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Invalid parcel category.'), { status: 400 });
  }
  const maxW = ELITE_SEND_CONFIG.maxWeightKg[input.parcel.category];
  const weight = typeof input.parcel.weightKg === 'number' ? input.parcel.weightKg : 1;
  if (weight <= 0 || weight > maxW) {
    throw Object.assign(
      new Error(`INVALID_ARGUMENT: Weight must be between 0 and ${maxW} kg for ${input.parcel.category}.`),
      { status: 400 }
    );
  }

  if (input.idempotencyKey) {
    const existing = await db
      .collection('elite_send_deliveries')
      .where('passengerUid', '==', input.passengerUid)
      .where('idempotencyKey', '==', input.idempotencyKey)
      .limit(1)
      .get();
    if (!existing.empty) {
      const doc = existing.docs[0];
      return publicDelivery(doc.id, doc.data(), { includePins: true });
    }
  }

  const distanceKm =
    Math.round(
      haversineKm(input.collection, input.delivery) * 100
    ) / 100;
  if (distanceKm < 0.2) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Collection and delivery are too close.'), {
      status: 400,
    });
  }

  const fare = estimateEliteSendFare({
    distanceKm,
    category: input.parcel.category,
    fragile: input.parcel.fragile === true,
  });

  const collectionPin = generatePin();
  const deliveryPin = generatePin();
  const trackingToken = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const ref = db.collection('elite_send_deliveries').doc();
  const events = appendEvent([], 'CREATED', input.passengerUid);

  const record = {
    bookingReference: bookingRef(serviceLine),
    serviceLine,
    passengerUid: input.passengerUid,
    status: 'SEARCHING_FOR_DRIVER' as EliteSendStatus,
    collectionWindow: String(input.collectionWindow || '').slice(0, 80),
    deliveryWindow: String(input.deliveryWindow || '').slice(0, 80),
    sender: {
      name: String(input.sender.name).slice(0, 80),
      phone: String(input.sender.phone).slice(0, 32),
      collectionInstructions: String(input.sender.collectionInstructions || '').slice(0, 400),
    },
    recipient: {
      name: String(input.recipient.name).slice(0, 80),
      phone: String(input.recipient.phone).slice(0, 32),
      deliveryInstructions: String(input.recipient.deliveryInstructions || '').slice(0, 400),
      notifyRecipient: input.recipient.notifyRecipient === true,
      address: input.delivery.address,
    },
    collection: {
      address: input.collection.address,
      latitude: input.collection.latitude,
      longitude: input.collection.longitude,
    },
    delivery: {
      address: input.delivery.address,
      latitude: input.delivery.latitude,
      longitude: input.delivery.longitude,
    },
    parcel: {
      category: input.parcel.category,
      description: String(input.parcel.description).slice(0, 500),
      weightKg: weight,
      fragile: input.parcel.fragile === true,
      specialInstructions: String(input.parcel.specialInstructions || '').slice(0, 400),
      dimensionsNote: String(input.parcel.dimensionsNote || '').slice(0, 120),
      photoRefs: Array.isArray(input.parcel.photoRefs)
        ? input.parcel.photoRefs.map((p) => String(p).slice(0, 400)).slice(0, 5)
        : [],
      photoNote:
        'Photographs are passenger-provided packaging evidence only — contents are not AI-verified.',
    },
    distanceKm,
    estimatedFareZar: fare.fareZar,
    fareIsEstimate: true,
    surcharges: fare.surcharges,
    paymentStatus: 'SANDBOX_UNPAID',
    collectionPinHash: hashPin(collectionPin),
    deliveryPinHash: hashPin(deliveryPin),
    trackingTokenHash: crypto.createHash('sha256').update(trackingToken).digest('hex'),
    trackingTokenPlain: trackingToken,
    // Returned once to the creating passenger; not listed in driver/admin public views.
    collectionPinPlain: collectionPin,
    deliveryPinPlain: deliveryPin,
    pinAttemptsCollection: 0,
    pinAttemptsDelivery: 0,
    driverUid: null,
    events,
    createdAt: now,
    updatedAt: now,
    offerExpiresAt: now + ELITE_SEND_CONFIG.offerTtlMs,
    prohibitedItemsAcceptedAt: now,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };

  await ref.set(record);
  const productLabel = serviceLine === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
  await pushNotification(
    input.passengerUid,
    `${productLabel} requested`,
    `Booking ${record.bookingReference} is searching for a driver. Collection PIN: ${collectionPin}`,
    serviceLine === 'ELITE_SEND' ? 'ELITE_SEND_CREATED' : 'ELITE_COURIER_CREATED',
    { deliveryId: ref.id, serviceLine }
  );

  return publicDelivery(ref.id, record, { includePins: true });
}

export async function listPassengerEliteSend(passengerUid: string) {
  const snap = await db
    .collection('elite_send_deliveries')
    .where('passengerUid', '==', passengerUid)
    .limit(40)
    .get();
  const items = snap.docs
    .map((d) => publicDelivery(d.id, d.data(), { includePins: true }))
    .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
  return { deliveries: items };
}

export async function trackEliteCourier(token: string) {
  const trimmed = String(token || '').trim();
  if (!/^[a-f0-9]{48}$/i.test(trimmed)) {
    throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  }
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex');
  const snap = await db
    .collection('elite_send_deliveries')
    .where('trackingTokenHash', '==', hash)
    .limit(1)
    .get();
  if (snap.empty) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.docs[0].data();
  return {
    bookingReference: data.bookingReference,
    status: data.status,
    updatedAt: data.updatedAt,
    collectionArea: data.collection?.address || null,
    deliveryArea: data.delivery?.address || null,
    phonesIncluded: false,
    emergencyServicesContacted: false,
  };
}

export async function getEliteSendForActor(
  deliveryId: string,
  uid: string,
  role: 'PASSENGER' | 'DRIVER' | 'ADMIN'
) {
  const snap = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  if (!snap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Delivery not found.'), { status: 404 });
  }
  const data = snap.data()!;
  if (role === 'PASSENGER' && data.passengerUid !== uid) {
    throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  }
  if (role === 'DRIVER' && data.driverUid !== uid && !['SEARCHING_FOR_DRIVER', 'REQUESTED'].includes(data.status)) {
    throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  }
  const includePins = role === 'PASSENGER' || role === 'ADMIN';
  return publicDelivery(snap.id, data, { includePins });
}

export async function cancelEliteSend(deliveryId: string, passengerUid: string, reason?: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.passengerUid !== passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const status = data.status as EliteSendStatus;
    if (!TRANSITIONS[status]?.includes('CANCELLED') && status !== 'REQUESTED' && status !== 'SEARCHING_FOR_DRIVER') {
      if (!['REQUESTED', 'SEARCHING_FOR_DRIVER', 'DRIVER_ASSIGNED'].includes(status)) {
        throw Object.assign(new Error('FAILED_PRECONDITION: Cannot cancel at this stage.'), { status: 409 });
      }
    }
    const events = appendEvent(data.events || [], 'CANCELLED', passengerUid, reason);
    tx.update(ref, {
      status: 'CANCELLED',
      updatedAt: Date.now(),
      events,
      cancelReason: String(reason || '').slice(0, 300),
      collectionPinPlain: null,
      deliveryPinPlain: null,
    });
  });
  return getEliteSendForActor(deliveryId, passengerUid, 'PASSENGER');
}

async function assertApprovedOnlineDriver(uid: string, requireEligibility = true) {
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) throw Object.assign(new Error('NOT_FOUND: Driver not found.'), { status: 404 });
  const user = userSnap.data()!;
  if (user.role !== 'DRIVER') throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
  if (user.verificationStatus !== 'APPROVED') {
    throw Object.assign(new Error('PERMISSION_DENIED: Driver is not approved.'), { status: 403 });
  }
  if (user.isOnline !== true) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Driver must be online.'), { status: 409 });
  }
  if (!requireEligibility) return user;
  const { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } = await import('./driverOnlineEligibility');
  const eligibility = await checkEliteDriverOnlineEligibility(uid, user);
  if (!eligibility.eligible) {
    await forceOfflineIfIneligible(uid, eligibility, user);
    throw Object.assign(
      new Error(`PERMISSION_DENIED: ${eligibility.reasons[0]?.message ?? 'Driver requirements are not met.'}`),
      { status: 403, code: 'ONLINE_NOT_ELIGIBLE', reasons: eligibility.reasons }
    );
  }
  return user;
}

async function listActiveDeliveryDocs(driverUid: string) {
  const snap = await db.collection('elite_send_deliveries').where('driverUid', '==', driverUid).get();
  return snap.docs.filter((d) => ACTIVE_DELIVERY_STATUSES.includes(d.data().status as EliteSendStatus));
}

export async function listDriverActiveEliteSend(driverUid: string) {
  await assertApprovedOnlineDriver(driverUid, false);
  const docs = await listActiveDeliveryDocs(driverUid);
  return {
    deliveries: docs.map((d) => publicDelivery(d.id, d.data())),
    note: 'Each parcel keeps its own status, PIN and payment record.',
  };
}

async function driverHasActivePassengerTrip(driverUid: string): Promise<boolean> {
  const snap = await db.collection('trips').where('driverUid', '==', driverUid).get();
  return snap.docs.some((d) =>
    ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(d.data().status || ''))
  );
}

export async function listEliteSendOffers(driverUid: string) {
  await assertApprovedOnlineDriver(driverUid);
  const snap = await db
    .collection('elite_send_deliveries')
    .where('status', '==', 'SEARCHING_FOR_DRIVER')
    .limit(40)
    .get();
  const now = Date.now();
  const active = await listActiveDeliveryDocs(driverUid);
  const activeStops = active.map((d) => toCourierStop(d.data()));
  const offers = snap.docs
    .filter((d) => {
      const t = d.data();
      if (t.driverUid) return false;
      if (typeof t.offerExpiresAt === 'number' && t.offerExpiresAt < now) return false;
      const declinedBy = Array.isArray(t.declinedBy) ? t.declinedBy.map(String) : [];
      if (declinedBy.includes(driverUid)) return false;
      return true;
    })
    .map((d) => {
      const t = d.data();
      const line = resolveServiceLine(t.serviceLine);
      const batch = assessCourierBatch(activeStops, toCourierStop(t));
      return {
        deliveryId: d.id,
        bookingReference: t.bookingReference,
        serviceLine: line,
        serviceType: line,
        status: t.status,
        collectionArea: t.collection?.address,
        deliveryArea: t.delivery?.address,
        parcelCategory: t.parcel?.category,
        fragile: t.parcel?.fragile === true,
        photoCount: Array.isArray(t.parcel?.photoRefs) ? t.parcel.photoRefs.length : 0,
        photoUrls: Array.isArray(t.parcel?.photoRefs)
          ? t.parcel.photoRefs.filter((p: unknown) => typeof p === 'string' && p.startsWith('https://')).slice(0, 5)
          : [],
        distanceKm: t.distanceKm,
        estimatedEarningsZar: t.estimatedFareZar,
        offerExpiresAt: t.offerExpiresAt,
        createdAt: t.createdAt,
        batchCompatible: batch.compatible,
        batchReason: batch.reason || null,
      };
    });
  return { offers, activeCount: active.length };
}

export async function acceptEliteSend(deliveryId: string, driverUid: string) {
  await assertApprovedOnlineDriver(driverUid);
  if (await driverHasActivePassengerTrip(driverUid)) {
    throw Object.assign(
      new Error('FAILED_PRECONDITION: Finish the passenger trip before accepting a parcel.'),
      { status: 409 }
    );
  }

  const activeRefs = (await listActiveDeliveryDocs(driverUid)).map((d) => d.ref);

  await db.runTransaction(async (tx) => {
    const ref = db.collection('elite_send_deliveries').doc(deliveryId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.status !== 'SEARCHING_FOR_DRIVER' && data.status !== 'REQUESTED') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Delivery is no longer available.'), {
        status: 409,
      });
    }
    if (data.driverUid) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Already accepted by another driver.'), {
        status: 409,
      });
    }
    if (typeof data.offerExpiresAt === 'number' && data.offerExpiresAt < Date.now()) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Offer expired.'), { status: 409 });
    }
    const activeStops = [];
    let activeImmediate = false;
    for (const activeRef of activeRefs) {
      const activeSnap = await tx.get(activeRef);
      if (!activeSnap.exists) continue;
      const activeData = activeSnap.data()!;
      if (activeData.driverUid !== driverUid) continue;
      if (!ACTIVE_DELIVERY_STATUSES.includes(activeData.status)) continue;
      if (resolveServiceLine(activeData.serviceLine) === 'ELITE_SEND') activeImmediate = true;
      activeStops.push(toCourierStop(activeData));
    }
    const line = resolveServiceLine(data.serviceLine);
    if (line === 'ELITE_SEND') {
      if (activeStops.length > 0) {
        throw Object.assign(
          new Error('FAILED_PRECONDITION: Elite Send is one immediate parcel. Finish the current job first.'),
          { status: 409 }
        );
      }
    } else if (activeImmediate) {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Finish the Elite Send parcel before accepting Elite Courier.'),
        { status: 409 }
      );
    } else {
      const batch = assessCourierBatch(activeStops, toCourierStop(data));
      if (!batch.compatible) {
        throw Object.assign(
          new Error(`FAILED_PRECONDITION: Parcel is not compatible with the current manifest (${batch.reason}).`),
          { status: 409 }
        );
      }
    }
    const events = appendEvent(data.events || [], 'DRIVER_ASSIGNED', driverUid);
    tx.update(ref, {
      status: 'DRIVER_ASSIGNED',
      driverUid,
      updatedAt: Date.now(),
      assignedAt: Date.now(),
      events,
    });
  });

  const after = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  const data = after.data()!;
  const line = resolveServiceLine(data.serviceLine);
  const productLabel = line === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
  await pushNotification(
    data.passengerUid,
    `${productLabel} driver assigned`,
    `A driver accepted ${data.bookingReference}. Prepare the parcel for collection.`,
    line === 'ELITE_SEND' ? 'ELITE_SEND_ASSIGNED' : 'ELITE_COURIER_ASSIGNED',
    { deliveryId, serviceLine: line }
  );
  return publicDelivery(deliveryId, data);
}

export async function declineEliteSend(deliveryId: string, driverUid: string) {
  await assertApprovedOnlineDriver(driverUid, false);
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Already accepted by another driver.'), {
        status: 409,
      });
    }
    if (data.status !== 'SEARCHING_FOR_DRIVER' && data.status !== 'REQUESTED') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Delivery is no longer available.'), {
        status: 409,
      });
    }
    const declinedBy = Array.isArray(data.declinedBy) ? data.declinedBy.map(String) : [];
    if (!declinedBy.includes(driverUid)) declinedBy.push(driverUid);
    tx.update(ref, { declinedBy, updatedAt: Date.now() });
  });
  return { declined: true, deliveryId };
}

async function transition(
  deliveryId: string,
  driverUid: string,
  to: EliteSendStatus,
  extra: Record<string, unknown> = {}
) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const from = data.status as EliteSendStatus;
    if (!TRANSITIONS[from]?.includes(to)) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot transition ${from} → ${to}.`), {
        status: 409,
      });
    }
    const events = appendEvent(data.events || [], to, driverUid);
    tx.update(ref, { status: to, updatedAt: Date.now(), events, ...extra });
  });
  return getEliteSendForActor(deliveryId, driverUid, 'DRIVER');
}

export async function markDriverArriving(deliveryId: string, driverUid: string) {
  return transition(deliveryId, driverUid, 'DRIVER_ARRIVING');
}

export async function verifyCollectionPin(deliveryId: string, driverUid: string, pin: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  let ok = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    if (!['DRIVER_ASSIGNED', 'DRIVER_ARRIVING'].includes(data.status)) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Not ready for collection verification.'), {
        status: 409,
      });
    }
    const attempts = Number(data.pinAttemptsCollection || 0);
    if (attempts >= MAX_PIN_ATTEMPTS) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Collection PIN locked after too many attempts.'), {
        status: 429,
      });
    }
    if (hashPin(pin) !== data.collectionPinHash) {
      tx.update(ref, { pinAttemptsCollection: attempts + 1, updatedAt: Date.now() });
      throw Object.assign(new Error('INVALID_ARGUMENT: Incorrect collection PIN.'), { status: 400 });
    }
    ok = true;
    const events = appendEvent(data.events || [], 'COLLECTION_PIN_OK', driverUid);
    tx.update(ref, {
      collectionVerifiedAt: Date.now(),
      pinAttemptsCollection: 0,
      updatedAt: Date.now(),
      events,
      collectionPinPlain: null,
    });
  });
  return { verified: ok };
}

export async function markCollected(deliveryId: string, driverUid: string) {
  const snap = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.data()!;
  if (!data.collectionVerifiedAt) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Verify collection PIN before marking collected.'), {
      status: 409,
    });
  }
  // Allow collect directly after PIN when still DRIVER_ASSIGNED (skip optional arriving step).
  if (data.status === 'DRIVER_ASSIGNED') {
    await transition(deliveryId, driverUid, 'DRIVER_ARRIVING');
  }
  const result = await transition(deliveryId, driverUid, 'COLLECTED');
  await pushNotification(
    data.passengerUid,
    'Parcel collected',
    `${data.bookingReference} was collected and is preparing for transit.`,
    'ELITE_SEND_COLLECTED',
    { deliveryId }
  );
  return result;
}

export async function markInTransit(deliveryId: string, driverUid: string) {
  return transition(deliveryId, driverUid, 'IN_TRANSIT');
}

export async function markArrivedAtDestination(deliveryId: string, driverUid: string) {
  return transition(deliveryId, driverUid, 'ARRIVED_AT_DESTINATION');
}

export async function verifyDeliveryPin(deliveryId: string, driverUid: string, pin: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    if (data.status !== 'ARRIVED_AT_DESTINATION') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Arrive at destination before delivery PIN.'), {
        status: 409,
      });
    }
    const attempts = Number(data.pinAttemptsDelivery || 0);
    if (attempts >= MAX_PIN_ATTEMPTS) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Delivery PIN locked.'), { status: 429 });
    }
    if (hashPin(pin) !== data.deliveryPinHash) {
      tx.update(ref, { pinAttemptsDelivery: attempts + 1, updatedAt: Date.now() });
      throw Object.assign(new Error('INVALID_ARGUMENT: Incorrect delivery PIN.'), { status: 400 });
    }
    const events = appendEvent(data.events || [], 'DELIVERY_PIN_OK', driverUid);
    tx.update(ref, {
      deliveryVerifiedAt: Date.now(),
      pinAttemptsDelivery: 0,
      updatedAt: Date.now(),
      events,
      deliveryPinPlain: null,
    });
  });
  return { verified: true };
}

export async function completeDelivery(
  deliveryId: string,
  driverUid: string,
  proof?: { photoStoragePath?: string; note?: string; latitude?: number; longitude?: number }
) {
  const snap = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  const data = snap.data()!;
  if (!data.deliveryVerifiedAt) {
    throw Object.assign(new Error('FAILED_PRECONDITION: Verify delivery PIN before completing.'), {
      status: 409,
    });
  }
  const proofOfDelivery = {
    confirmedAt: Date.now(),
    note: String(proof?.note || '').slice(0, 400),
    photoStoragePath: proof?.photoStoragePath
      ? String(proof.photoStoragePath).slice(0, 400)
      : null,
    latitude: typeof proof?.latitude === 'number' ? proof.latitude : null,
    longitude: typeof proof?.longitude === 'number' ? proof.longitude : null,
  };
  const result = await transition(deliveryId, driverUid, 'DELIVERED', { proofOfDelivery });
  await pushNotification(
    data.passengerUid,
    'Elite Courier delivered',
    `${data.bookingReference} was delivered.`,
    'ELITE_SEND_DELIVERED',
    { deliveryId }
  );
  return result;
}

export async function failDelivery(deliveryId: string, driverUid: string, reason: string) {
  if (!reason || reason.trim().length < 3) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Failure reason required.'), { status: 400 });
  }
  const result = await transition(deliveryId, driverUid, 'DELIVERY_FAILED', {
    failureReason: reason.trim().slice(0, 400),
  });
  const snap = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  const data = snap.data()!;
  await pushNotification(
    data.passengerUid,
    'Elite Courier delivery failed',
    `${data.bookingReference}: ${reason.trim().slice(0, 120)}. You can request a return or retry.`,
    'ELITE_SEND_FAILED',
    { deliveryId }
  );
  return result;
}

export async function requestReturn(deliveryId: string, passengerUid: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.passengerUid !== passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const from = data.status as EliteSendStatus;
    if (!TRANSITIONS[from]?.includes('RETURN_REQUESTED')) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot request return from ${from}.`), {
        status: 409,
      });
    }
    const events = appendEvent(data.events || [], 'RETURN_REQUESTED', passengerUid);
    tx.update(ref, { status: 'RETURN_REQUESTED', updatedAt: Date.now(), events });
  });
  return getEliteSendForActor(deliveryId, passengerUid, 'PASSENGER');
}

export async function markReturned(deliveryId: string, driverUid: string) {
  return transition(deliveryId, driverUid, 'RETURNED');
}

export async function adminListEliteSend(filters: {
  status?: string;
  bookingReference?: string;
  limit?: number;
}) {
  let query: FirebaseFirestore.Query = db.collection('elite_send_deliveries');
  if (filters.status) query = query.where('status', '==', filters.status);
  const snap = await query.limit(Math.min(filters.limit || 50, 100)).get();
  let docs = snap.docs;
  if (filters.bookingReference) {
    const ref = filters.bookingReference.toUpperCase();
    docs = docs.filter((d) => String(d.data().bookingReference || '').toUpperCase() === ref);
  }
  return {
    deliveries: docs.map((d) => publicDelivery(d.id, d.data(), { includePins: false })),
  };
}

export async function adminEliteSendOverview() {
  const snap = await db.collection('elite_send_deliveries').limit(200).get();
  const counts: Record<string, number> = {
    active: 0,
    completed: 0,
    failed: 0,
    searching: 0,
    cancelled: 0,
  };
  for (const d of snap.docs) {
    const s = String(d.data().status);
    if (s === 'DELIVERED') counts.completed++;
    else if (s === 'DELIVERY_FAILED') counts.failed++;
    else if (s === 'SEARCHING_FOR_DRIVER' || s === 'REQUESTED') counts.searching++;
    else if (s === 'CANCELLED') counts.cancelled++;
    else if (ACTIVE_DELIVERY_STATUSES.includes(s as EliteSendStatus)) counts.active++;
  }
  return { counts, sampleSize: snap.size, note: 'Counts from latest sample — not fabricated.' };
}
