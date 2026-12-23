/**
 * Elite Send — parcel delivery lifecycle (separate from passenger trips).
 * PILOT / emulator safe: no SMS claims, sandbox payment only, hashed PINs.
 */
import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll, scanAll } from './firestoreScan';
import { assertActivePassenger } from '../middleware/roles';
import { resolveQuoteRoute } from './pricing/pricingRuntime';
import { assessCourierBatch, toCourierStop } from './courierBatch';
import {
  assertCourierEvidencePath,
  captureOnDeliverPatch,
  courierFinancials,
  financialAuditSnapshot,
  newSandboxAuthId,
  parseFailCode,
  resolveCourierCommissionRatePercent,
  sandboxRefundPatch,
  validatePhotoRefsForCourier,
  voidAuthorisedPaymentPatch,
  type CourierFailCode,
  type CourierPaymentStatus,
  type CourierPayoutStatus,
  type CourierRefundStatus,
  COURIER_FAIL_CODES,
} from './courierPayments';

export {
  COURIER_FAIL_CODES,
  resolveCourierCommissionRatePercent,
  type CourierFailCode,
  type CourierPaymentStatus,
  type CourierPayoutStatus,
  type CourierRefundStatus,
};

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
  DRIVER_ASSIGNED: ['DRIVER_ARRIVING', 'COLLECTED', 'CANCELLED', 'DELIVERY_FAILED'],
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
  /**
   * Default commission when env unset. Prefer `COURIER_COMMISSION_RATE_PERCENT`.
   * Rate is locked onto each Courier booking at create — not recomputed from live env on capture.
   */
  get courierCommissionRatePercent() {
    return resolveCourierCommissionRatePercent();
  },
};

function hashPin(pin: string): string {
  return crypto.createHash('sha256').update(`elite-send:${pin.trim()}`).digest('hex');
}

/**
 * PINs and the tracking token live only in this passenger-readable subdocument.
 * The delivery document is readable by the assigned driver, so it must hold no PIN
 * material (a 4-digit hash is brute-forced instantly).
 */
function deliverySecretsRef(deliveryId: string) {
  return db.collection('elite_send_deliveries').doc(deliveryId).collection('secure').doc('pins');
}

const LEGACY_DELIVERY_SECRET_SCRUB = {
  collectionPinHash: FieldValue.delete(),
  deliveryPinHash: FieldValue.delete(),
  collectionPinPlain: FieldValue.delete(),
  deliveryPinPlain: FieldValue.delete(),
  trackingTokenPlain: FieldValue.delete(),
};

/**
 * Bookings created before the secure subdocument kept PIN material on the delivery
 * document. Move it before the driver gains read access; returns the scrub patch.
 */
function legacyDeliverySecretMigration(
  tx: FirebaseFirestore.Transaction,
  deliveryId: string,
  data: FirebaseFirestore.DocumentData
): Record<string, FieldValue> {
  const moved: Record<string, string> = {};
  if (typeof data.collectionPinPlain === 'string') moved.collectionPin = data.collectionPinPlain;
  if (typeof data.deliveryPinPlain === 'string') moved.deliveryPin = data.deliveryPinPlain;
  if (typeof data.trackingTokenPlain === 'string') moved.trackingToken = data.trackingTokenPlain;
  if (Object.keys(moved).length === 0) return {};
  tx.set(deliverySecretsRef(deliveryId), moved, { merge: true });
  return {
    collectionPinPlain: FieldValue.delete(),
    deliveryPinPlain: FieldValue.delete(),
    trackingTokenPlain: FieldValue.delete(),
    ...(moved.collectionPin ? { collectionPinHash: FieldValue.delete() } : {}),
    ...(moved.deliveryPin ? { deliveryPinHash: FieldValue.delete() } : {}),
  };
}

/** Merges secure-subdocument values into the shape `publicDelivery` expects. */
async function withDeliverySecrets(
  deliveryId: string,
  data: FirebaseFirestore.DocumentData
): Promise<FirebaseFirestore.DocumentData> {
  const snap = await deliverySecretsRef(deliveryId).get();
  if (!snap.exists) return data;
  const s = snap.data()!;
  return {
    ...data,
    collectionPinPlain: s.collectionPin ?? null,
    deliveryPinPlain: s.deliveryPin ?? null,
    trackingTokenPlain: s.trackingToken ?? null,
  };
}

export function deliveryPinMatches(
  candidate: string,
  securePin: unknown,
  legacyHash: unknown
): boolean {
  const pin = candidate.trim();
  const equal = (a: string, b: string) =>
    a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  if (typeof securePin === 'string' && securePin.length > 0) return equal(securePin, pin);
  if (typeof legacyHash === 'string') return equal(legacyHash, hashPin(pin));
  return false;
}

function generatePin(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function bookingRef(line: ServiceLine): string {
  const prefix = line === 'ELITE_COURIER' ? 'EC' : 'ES';
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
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

/**
 * Parcel lifecycle alert: inbox + FCM via notificationService.
 * Never claims SENT here — notificationService logs honest status (EMULATOR_SKIP / NO_TOKENS / etc).
 * Do not put PINs or full addresses in title/body.
 */
async function pushNotification(
  uid: string,
  title: string,
  body: string,
  type:
    | 'ELITE_SEND_CREATED'
    | 'ELITE_SEND_ASSIGNED'
    | 'ELITE_SEND_DRIVER_ARRIVING'
    | 'ELITE_SEND_COLLECTED'
    | 'ELITE_SEND_IN_TRANSIT'
    | 'ELITE_SEND_ARRIVED_DEST'
    | 'ELITE_SEND_DELIVERED'
    | 'ELITE_SEND_FAILED'
    | 'ELITE_SEND_CANCELLED'
    | 'ELITE_COURIER_CREATED'
    | 'ELITE_COURIER_ASSIGNED'
    | 'ELITE_COURIER_DRIVER_ARRIVING'
    | 'ELITE_COURIER_COLLECTED'
    | 'ELITE_COURIER_IN_TRANSIT'
    | 'ELITE_COURIER_ARRIVED_DEST'
    | 'ELITE_COURIER_DELIVERED'
    | 'ELITE_COURIER_FAILED'
    | 'ELITE_COURIER_CANCELLED',
  meta?: Record<string, unknown>,
  recipientRole: 'PASSENGER' | 'DRIVER' = 'PASSENGER'
) {
  const deliveryId = meta?.deliveryId != null ? String(meta.deliveryId) : undefined;
  try {
    const { sendNotificationToUser } = await import('./notificationService');
    await sendNotificationToUser(
      uid,
      recipientRole,
      {
        title,
        body,
        data: {
          screen: recipientRole === 'DRIVER' ? 'DriverHome' : 'PassengerHome',
          ...(deliveryId ? { deliveryId } : {}),
          ...(meta?.serviceLine ? { serviceLine: String(meta.serviceLine) } : {}),
        },
      },
      {
        eventType: type,
        subjectId: deliveryId ?? type,
        idempotencyKey: deliveryId
          ? `${type}-${deliveryId}-${recipientRole}`
          : `${type}-${uid}-${recipientRole}`,
      }
    );
  } catch {
    // Fallback inbox only — never invent FCM success.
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
        note: 'Inbox fallback — push path failed; delivery not claimed.',
      });
  }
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
    lockedFareZar: data.lockedFareZar ?? null,
    fareLockedAt: data.fareLockedAt ?? null,
    // Explicit false = locked Courier fare; missing/true = estimate (Elite Send / legacy).
    fareIsEstimate: data.fareIsEstimate !== false,
    fareBreakdown: data.fareBreakdown || null,
    surcharges: data.surcharges || [],
    paymentMethod: data.paymentMethod ?? null,
    paymentProvider: data.paymentProvider ?? null,
    paymentStatus: data.paymentStatus ?? null,
    paymentSandbox: data.paymentSandbox === true,
    paymentSandboxNote: data.paymentSandboxNote ?? null,
    sandboxPaymentId: data.sandboxPaymentId ?? null,
    sandboxCaptureId: data.sandboxCaptureId ?? null,
    sandboxRefundId: data.sandboxRefundId ?? null,
    commissionRatePercent: data.commissionRatePercent ?? null,
    // Only expose settled figures — do not invent driver net for passengers before complete.
    commissionAmountZar: data.commissionAmountZar ?? null,
    driverNetZar: data.driverNetZar ?? null,
    driverEarningsZar: data.driverEarningsZar ?? null,
    driverPayableBalanceZar: data.driverPayableBalanceZar ?? null,
    payoutStatus: data.payoutStatus ?? null,
    payoutCompletedAt: data.payoutCompletedAt ?? null,
    refundStatus: data.refundStatus ?? null,
    refundEligibilityNote: data.refundEligibilityNote ?? null,
    passengerPriceZar: data.lockedFareZar ?? data.estimatedFareZar ?? null,
    financialAudit: financialAuditSnapshot({
      passengerPriceZar: Number(data.lockedFareZar ?? data.estimatedFareZar ?? 0),
      commissionAmountZar: data.commissionAmountZar ?? null,
      driverNetZar: data.driverNetZar ?? null,
      paymentStatus: data.paymentStatus ?? null,
      payoutStatus: data.payoutStatus ?? null,
      refundStatus: data.refundStatus ?? null,
      sandboxPaymentId: data.sandboxPaymentId ?? null,
      sandboxCaptureId: data.sandboxCaptureId ?? null,
      sandboxRefundId: data.sandboxRefundId ?? null,
    }),
    receipt: data.receipt ?? null,
    collectionCondition: data.collectionCondition ?? null,
    deliveryCondition: data.deliveryCondition ?? null,
    custodyEvidence: data.custodyEvidence ?? [],
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    events: data.events || [],
    failureReason: data.failureReason ?? null,
    failureCode: data.failureCode ?? null,
    cancelReason: data.cancelReason ?? null,
    cancelStage: data.cancelStage ?? null,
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
  /** Courier is CARD only. Elite Send may omit (legacy sandbox unpaid). */
  paymentMethod?: string;
}

export async function createEliteSend(input: CreateEliteSendInput) {
  await assertActivePassenger(input.passengerUid);
  assertParcelAllowed(input.parcel.description || '', input.prohibitedItemsAccepted);
  const serviceLine = resolveServiceLine(input.serviceLine);
  const rawPay = String(input.paymentMethod || '').trim().toUpperCase();
  if (serviceLine === 'ELITE_COURIER') {
    if (rawPay === 'CASH' || rawPay === 'PAYSHAP') {
      throw Object.assign(
        new Error('INVALID_ARGUMENT: Elite Courier accepts CARD only (sandbox until a live gateway is approved).'),
        { status: 400, code: 'COURIER_CARD_ONLY' }
      );
    }
    if (rawPay && rawPay !== 'CARD') {
      throw Object.assign(
        new Error('INVALID_ARGUMENT: Elite Courier paymentMethod must be CARD.'),
        { status: 400, code: 'COURIER_CARD_ONLY' }
      );
    }
  }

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
      return publicDelivery(doc.id, await withDeliverySecrets(doc.id, doc.data()), { includePins: true });
    }
  }

  const route = await resolveQuoteRoute({
    uid: input.passengerUid,
    pickup: input.collection,
    destination: input.delivery,
    stops: [],
  });
  if (!route.verifiedRoadRoute || route.distanceMeters <= 0) {
    throw Object.assign(
      new Error('UNAVAILABLE: A verified road route is required before Elite Send can be priced. Straight-line distance cannot set the fare.'),
      { status: 503, code: 'ROUTING_UNAVAILABLE' }
    );
  }
  const distanceKm = Math.round((route.distanceMeters / 1000) * 100) / 100;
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
  const basePortion =
    Math.round((ELITE_SEND_CONFIG.baseFareZar + distanceKm * ELITE_SEND_CONFIG.perKmZar) * 100) / 100;
  const fareBreakdown = {
    currency: 'ZAR',
    baseAndDistanceZar: basePortion,
    perKmZar: ELITE_SEND_CONFIG.perKmZar,
    distanceKm,
    surcharges: fare.surcharges,
    totalZar: fare.fareZar,
    verifiedRoadRoute: true,
    routeIsEstimated: false,
    routeSource: route.source,
  };
  const isCourier = serviceLine === 'ELITE_COURIER';
  const lockedRate = resolveCourierCommissionRatePercent();
  const fin = courierFinancials(fare.fareZar, lockedRate);
  const photoRefs = isCourier
    ? validatePhotoRefsForCourier(
        Array.isArray(input.parcel.photoRefs) ? input.parcel.photoRefs.map(String) : []
      )
    : Array.isArray(input.parcel.photoRefs)
      ? input.parcel.photoRefs.map((p) => String(p).slice(0, 400)).slice(0, 5)
      : [];
  const sandboxPaymentId = isCourier ? newSandboxAuthId() : null;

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
      photoRefs,
      photoNote:
        'Photographs are passenger-provided packaging evidence only — contents are not AI-verified.',
    },
    distanceKm,
    estimatedFareZar: fare.fareZar,
    fareBreakdown,
    // Courier: lock fare at sandbox card authorisation. Send: legacy unpaid estimate.
    lockedFareZar: isCourier ? fare.fareZar : null,
    fareLockedAt: isCourier ? now : null,
    fareIsEstimate: !isCourier,
    surcharges: fare.surcharges,
    paymentMethod: isCourier ? 'CARD' : rawPay || null,
    paymentProvider: isCourier ? 'SANDBOX_CARD' : null,
    paymentStatus: (isCourier ? 'SANDBOX_AUTHORIZED' : 'SANDBOX_UNPAID') as CourierPaymentStatus,
    paymentSandbox: true,
    paymentSandboxNote: isCourier
      ? 'TEST/SANDBOX card authorisation only — not a real charge. Capture happens on successful delivery in pilot.'
      : 'Sandbox unpaid placeholder — Elite Send payment rails not claimed live.',
    sandboxPaymentId,
    sandboxCaptureId: null as string | null,
    sandboxRefundId: null as string | null,
    authorisedAt: isCourier ? now : null,
    // Commission rate locked at booking — capture uses this, not live env.
    commissionRatePercent: isCourier ? lockedRate : fin.commissionRatePercent,
    commissionAmountZar: null as number | null,
    driverNetZar: null as number | null,
    driverEarningsZar: null as number | null,
    driverPayableBalanceZar: null as number | null,
    payoutStatus: isCourier ? ('SANDBOX_PENDING_DELIVERY' as CourierPayoutStatus) : null,
    payoutCompletedAt: null as number | null,
    refundStatus: isCourier ? ('NONE' as CourierRefundStatus) : null,
    refundEligibilityNote: null as string | null,
    receipt: null as Record<string, unknown> | null,
    collectionCondition: null as Record<string, unknown> | null,
    deliveryCondition: null as Record<string, unknown> | null,
    custodyEvidence: [] as Array<Record<string, unknown>>,
    trackingTokenHash: crypto.createHash('sha256').update(trackingToken).digest('hex'),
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

  const createBatch = db.batch();
  createBatch.set(ref, record);
  createBatch.set(deliverySecretsRef(ref.id), {
    collectionPin,
    deliveryPin,
    trackingToken,
    createdAt: now,
  });
  await createBatch.commit();
  const productLabel = serviceLine === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
  await pushNotification(
    input.passengerUid,
    `${productLabel} requested`,
    `Booking ${record.bookingReference} is searching for a driver. Open Elite Go for your collection PIN.`,
    serviceLine === 'ELITE_SEND' ? 'ELITE_SEND_CREATED' : 'ELITE_COURIER_CREATED',
    { deliveryId: ref.id, serviceLine }
  );

  return publicDelivery(
    ref.id,
    { ...record, collectionPinPlain: collectionPin, deliveryPinPlain: deliveryPin, trackingTokenPlain: trackingToken },
    { includePins: true }
  );
}

export async function listPassengerEliteSend(passengerUid: string) {
  const snap = await db
    .collection('elite_send_deliveries')
    .where('passengerUid', '==', passengerUid)
    .limit(40)
    .get();
  const withSecrets = await Promise.all(
    snap.docs.map(async (d) => publicDelivery(d.id, await withDeliverySecrets(d.id, d.data()), { includePins: true }))
  );
  const items = withSecrets.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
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
  return publicDelivery(snap.id, includePins ? await withDeliverySecrets(snap.id, data) : data, { includePins });
}

export async function cancelEliteSend(deliveryId: string, passengerUid: string, reason?: string) {
  const { evaluateCancelPolicy, resolveBookingProduct } = await import('./bookingProductPolicy');
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    const line = resolveServiceLine(data.serviceLine);
    const product = resolveBookingProduct({ serviceLine: line });
    const decision = evaluateCancelPolicy({
      product,
      status: String(data.status || ''),
      actorRole: 'PASSENGER',
      actorUid: passengerUid,
      ownerUid: data.passengerUid,
      driverUid: data.driverUid ?? null,
      paymentStatus: data.paymentStatus ?? null,
    });
    if (!decision.allowed) {
      const statusCode = decision.code === 'CANCEL_OWNERSHIP' ? 403 : 409;
      const prefix = decision.code === 'CANCEL_OWNERSHIP' ? 'PERMISSION_DENIED' : 'FAILED_PRECONDITION';
      throw Object.assign(new Error(`${prefix}: ${decision.message}`), {
        status: statusCode,
        code: decision.code,
      });
    }
    const status = data.status as EliteSendStatus;
    const events = appendEvent(data.events || [], 'CANCELLED', passengerUid, reason);
    const pay = String(data.paymentStatus || '');
    const paymentPatch =
      decision.feePolicy?.refundRepresentation === 'SANDBOX_VOID_ELIGIBLE'
        ? voidAuthorisedPaymentPatch(reason || 'PASSENGER_CANCELLED')
        : decision.feePolicy?.refundRepresentation === 'SANDBOX_REFUND_ELIGIBLE' ||
            (line === 'ELITE_COURIER' && pay === 'SANDBOX_CAPTURED')
          ? {
              refundStatus: 'ELIGIBLE' as CourierRefundStatus,
              refundEligibilityNote:
                'Captured before cancel path — refund requires server confirmCourierRefund; UI success is not enough.',
            }
          : {};
    tx.update(ref, {
      status: 'CANCELLED',
      updatedAt: Date.now(),
      events,
      cancelReason: String(reason || '').slice(0, 300),
      cancelStage: status,
      cancelPolicyCode: decision.feePolicy ? 'PARCEL_CANCEL_V1_NO_AUTO_FEE' : null,
      cancelDisclosure: decision.feePolicy?.disclosure ?? null,
      ...LEGACY_DELIVERY_SECRET_SCRUB,
      ...paymentPatch,
    });
    tx.set(deliverySecretsRef(deliveryId), { collectionPin: null, deliveryPin: null }, { merge: true });
  });
  const after = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  const cancelled = after.data();
  if (cancelled) {
    const line = resolveServiceLine(cancelled.serviceLine);
    const productLabel = line === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
    const cancelType = line === 'ELITE_SEND' ? 'ELITE_SEND_CANCELLED' : 'ELITE_COURIER_CANCELLED';
    const bookingReference = String(cancelled.bookingReference || '');
    // Passenger ack (self-cancel confirmation via push when backgrounded).
    await pushNotification(
      passengerUid,
      `${productLabel} cancelled`,
      `${bookingReference} was cancelled.`,
      cancelType,
      { deliveryId, serviceLine: line }
    );
    if (cancelled.driverUid) {
      await pushNotification(
        String(cancelled.driverUid),
        `${productLabel} cancelled`,
        `Passenger cancelled ${bookingReference}.`,
        cancelType,
        { deliveryId, serviceLine: line },
        'DRIVER'
      );
    }
  }
  return getEliteSendForActor(deliveryId, passengerUid, 'PASSENGER');
}

export type EliteSendEditInput = {
  collection?: { address: string; latitude: number; longitude: number; notes?: string };
  delivery?: { address: string; latitude: number; longitude: number; notes?: string };
  parcelNotes?: string;
  recipientName?: string;
  recipientPhone?: string;
  reason?: string;
};

/** Passenger edit for Elite Send / Elite Courier before collection. */
export async function requestEliteSendEdit(
  deliveryId: string,
  passengerUid: string,
  input: EliteSendEditInput
) {
  const { evaluateEditPolicy, resolveBookingProduct } = await import('./bookingProductPolicy');
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('NOT_FOUND: Delivery not found.'), { status: 404 });
  const data = snap.data()!;
  const line = resolveServiceLine(data.serviceLine);
  const product = resolveBookingProduct({ serviceLine: line });
  const requestedFields: string[] = [];
  if (input.collection) requestedFields.push('collectionAddress');
  if (input.delivery) requestedFields.push('deliveryAddress');
  if (typeof input.parcelNotes === 'string') requestedFields.push('parcelNotes');
  if (typeof input.recipientName === 'string') requestedFields.push('recipientName');
  if (typeof input.recipientPhone === 'string') requestedFields.push('recipientPhone');

  const decision = evaluateEditPolicy({
    product,
    status: String(data.status || ''),
    actorRole: 'PASSENGER',
    actorUid: passengerUid,
    ownerUid: data.passengerUid,
    driverUid: data.driverUid ?? null,
    requestedFields,
    hasPendingEdit: data.pendingEdit?.status === 'PENDING_DRIVER_APPROVAL',
  });
  if (!decision.allowed) {
    const status =
      decision.code === 'EDIT_OWNERSHIP' ? 403 : decision.code === 'EDIT_EMPTY' ? 400 : 409;
    throw Object.assign(new Error(`${decision.message}`), { status, code: decision.code });
  }

  const now = Date.now();
  const patch: Record<string, any> = {};
  if (input.collection) {
    patch.collection = {
      ...(data.collection || {}),
      address: input.collection.address,
      latitude: input.collection.latitude,
      longitude: input.collection.longitude,
      notes: input.collection.notes ?? data.collection?.notes ?? null,
    };
  }
  if (input.delivery) {
    patch.delivery = {
      ...(data.delivery || {}),
      address: input.delivery.address,
      latitude: input.delivery.latitude,
      longitude: input.delivery.longitude,
      notes: input.delivery.notes ?? data.delivery?.notes ?? null,
    };
  }
  if (typeof input.parcelNotes === 'string') {
    patch.parcel = { ...(data.parcel || {}), notes: String(input.parcelNotes).slice(0, 400) };
  }
  if (typeof input.recipientName === 'string') {
    patch.recipient = { ...(data.recipient || {}), name: String(input.recipientName).slice(0, 120) };
  }
  if (typeof input.recipientPhone === 'string') {
    patch.recipient = {
      ...(patch.recipient || data.recipient || {}),
      phone: String(input.recipientPhone).slice(0, 32),
    };
  }

  if (decision.requiresDriverApproval) {
    const editId = crypto.randomBytes(8).toString('hex');
    await ref.set(
      {
        pendingEdit: {
          editId,
          status: 'PENDING_DRIVER_APPROVAL',
          requestedAt: now,
          requestedBy: passengerUid,
          reason: String(input.reason || '').slice(0, 240) || null,
          patch,
        },
        updatedAt: now,
      },
      { merge: true }
    );
    try {
      if (data.driverUid) {
        const { sendNotificationToUser } = await import('./notificationService');
        await sendNotificationToUser(
          String(data.driverUid),
          'DRIVER',
          {
            title: 'Delivery change requested',
            body: 'Passenger requested a parcel change. Open the job to approve or reject.',
            data: { screen: 'DriverHome', deliveryId },
          },
          {
            tripId: deliveryId,
            eventType: 'PICKUP_CHANGED',
            idempotencyKey: `PARCEL_EDIT_REQUESTED-${deliveryId}-${editId}`,
          }
        );
      }
    } catch {
      /* non-blocking */
    }
    return {
      success: true,
      deliveryId,
      editStatus: 'PENDING_DRIVER_APPROVAL',
      requiresDriverApproval: true,
      editId,
      product,
    };
  }

  await ref.set(
    {
      ...patch,
      updatedAt: now,
      lastEdit: {
        at: now,
        by: 'PASSENGER',
        actorUid: passengerUid,
        status: 'APPLIED',
        reason: String(input.reason || '').slice(0, 240) || null,
      },
      pendingEdit: null,
    },
    { merge: true }
  );
  return {
    success: true,
    deliveryId,
    editStatus: 'APPLIED',
    requiresDriverApproval: false,
    product,
  };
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
  const {
    ELITE_SEND_ACTIVE_DOCS_MAX,
    ELITE_SEND_ACTIVE_STATUSES,
  } = await import('./firestoreReadBounds');
  // Status-filtered + limited — never the driver's full Elite Send history.
  try {
    const snap = await db
      .collection('elite_send_deliveries')
      .where('driverUid', '==', driverUid)
      .where('status', 'in', [...ELITE_SEND_ACTIVE_STATUSES])
      .limit(ELITE_SEND_ACTIVE_DOCS_MAX)
      .get();
    return snap.docs;
  } catch {
    // Index-missing fallback: the driver's FULL list, filtered by status (was: any 120 parcels, which could hide an active one).
    const snap = { docs: await collectAll(db.collection('elite_send_deliveries').where('driverUid', '==', driverUid), { label: 'elite-send-active-fallback', ceiling: 50_000 }) };
    return snap.docs
      .filter((d) => ACTIVE_DELIVERY_STATUSES.includes(d.data().status as EliteSendStatus))
      .slice(0, ELITE_SEND_ACTIVE_DOCS_MAX);
  }
}

export async function listDriverActiveEliteSend(driverUid: string) {
  await assertApprovedOnlineDriver(driverUid, false);
  const docs = await listActiveDeliveryDocs(driverUid);
  return {
    deliveries: docs.map((d) => publicDelivery(d.id, d.data())),
    note: 'Each parcel keeps its own status, PIN and payment record.',
    page: { limit: docs.length, scope: 'ACTIVE_ONLY' as const },
  };
}

async function driverHasActivePassengerTrip(driverUid: string): Promise<boolean> {
  const {
    DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES,
    DRIVER_ACTIVE_PASSENGER_TRIP_QUERY_LIMIT,
    hasActivePassengerTripStatus,
  } = await import('./firestoreReadBounds');
  // Live statuses only — never full trip history for a boolean gate.
  try {
    const snap = await db
      .collection('trips')
      .where('driverUid', '==', driverUid)
      .where('status', 'in', [...DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES])
      .limit(DRIVER_ACTIVE_PASSENGER_TRIP_QUERY_LIMIT)
      .get();
    return !snap.empty;
  } catch {
    // Index-missing fallback: every trip of the driver (was: any 50, which could miss the live one).
    const snap = { docs: await collectAll(db.collection('trips').where('driverUid', '==', driverUid), { label: 'elite-send-active-trip-fallback', ceiling: 50_000 }) };
    return hasActivePassengerTripStatus(snap.docs.map((d) => d.data().status));
  }
}

export async function listEliteSendOffers(driverUid: string) {
  await assertApprovedOnlineDriver(driverUid);
  // Every parcel still searching for a courier is considered (was: an arbitrary 40 platform-wide).
  const snap = { docs: await collectAll(db.collection('elite_send_deliveries').where('status', '==', 'SEARCHING_FOR_DRIVER'), { label: 'elite-send-offers', ceiling: 10_000 }) };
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
      const passengerFareZar = Number(t.lockedFareZar ?? t.estimatedFareZar ?? 0);
      const rate =
        typeof t.commissionRatePercent === 'number'
          ? t.commissionRatePercent
          : resolveCourierCommissionRatePercent();
      const net = courierFinancials(passengerFareZar, rate);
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
        passengerFareZar,
        /** Estimated courier net after platform commission — not the customer price. */
        estimatedEarningsZar: net.driverNetZar,
        estimatedCommissionZar: net.commissionAmountZar,
        paymentMethod: t.paymentMethod ?? null,
        paymentStatus: t.paymentStatus ?? null,
        paymentSandbox: t.paymentSandbox === true,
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
      ...legacyDeliverySecretMigration(tx, deliveryId, data),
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
  const result = await transition(deliveryId, driverUid, 'DRIVER_ARRIVING');
  const line = resolveServiceLine((result as any).serviceLine);
  const productLabel = line === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
  const passengerUid = String((result as any).passengerUid || '');
  const bookingReference = String((result as any).bookingReference || '');
  if (passengerUid) {
    await pushNotification(
      passengerUid,
      `${productLabel}: driver arriving`,
      `Driver is heading to collect ${bookingReference}.`,
      line === 'ELITE_SEND' ? 'ELITE_SEND_DRIVER_ARRIVING' : 'ELITE_COURIER_DRIVER_ARRIVING',
      { deliveryId, serviceLine: line }
    );
  }
  return result;
}

export async function verifyCollectionPin(deliveryId: string, driverUid: string, pin: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  const outcome = await db.runTransaction(async (tx) => {
    const [snap, secretsSnap] = await Promise.all([tx.get(ref), tx.get(deliverySecretsRef(deliveryId))]);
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
    if (!deliveryPinMatches(pin, secretsSnap.data()?.collectionPin, data.collectionPinHash)) {
      // Returned, not thrown: a throw would roll back the attempt counter.
      tx.update(ref, { pinAttemptsCollection: attempts + 1, updatedAt: Date.now() });
      return { wrongPin: true, attemptsRemaining: Math.max(0, MAX_PIN_ATTEMPTS - attempts - 1) };
    }
    const events = appendEvent(data.events || [], 'COLLECTION_PIN_OK', driverUid);
    tx.update(ref, {
      collectionVerifiedAt: Date.now(),
      pinAttemptsCollection: 0,
      updatedAt: Date.now(),
      events,
      collectionPinHash: FieldValue.delete(),
      collectionPinPlain: FieldValue.delete(),
    });
    tx.set(deliverySecretsRef(deliveryId), { collectionPin: null }, { merge: true });
    return { wrongPin: false, attemptsRemaining: MAX_PIN_ATTEMPTS };
  });
  if (outcome.wrongPin) throw wrongParcelPinError('collection', outcome.attemptsRemaining);
  return { verified: true };
}

function wrongParcelPinError(kind: 'collection' | 'delivery', attemptsRemaining: number) {
  return attemptsRemaining > 0
    ? Object.assign(new Error(`INVALID_ARGUMENT: Incorrect ${kind} PIN. ${attemptsRemaining} attempt(s) left.`), {
        status: 400,
      })
    : Object.assign(new Error(`FAILED_PRECONDITION: ${kind === 'collection' ? 'Collection' : 'Delivery'} PIN locked after too many attempts.`), {
        status: 429,
      });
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
  const line = resolveServiceLine(data.serviceLine);
  await pushNotification(
    data.passengerUid,
    'Parcel collected',
    `${data.bookingReference} was collected and is preparing for transit.`,
    line === 'ELITE_SEND' ? 'ELITE_SEND_COLLECTED' : 'ELITE_COURIER_COLLECTED',
    { deliveryId, serviceLine: line }
  );
  return result;
}

export async function markInTransit(deliveryId: string, driverUid: string) {
  const result = await transition(deliveryId, driverUid, 'IN_TRANSIT');
  const line = resolveServiceLine((result as any).serviceLine);
  const passengerUid = String((result as any).passengerUid || '');
  const bookingReference = String((result as any).bookingReference || '');
  if (passengerUid) {
    await pushNotification(
      passengerUid,
      'Parcel in transit',
      `${bookingReference} is on the way to the destination.`,
      line === 'ELITE_SEND' ? 'ELITE_SEND_IN_TRANSIT' : 'ELITE_COURIER_IN_TRANSIT',
      { deliveryId, serviceLine: line }
    );
  }
  return result;
}

export async function markArrivedAtDestination(deliveryId: string, driverUid: string) {
  const result = await transition(deliveryId, driverUid, 'ARRIVED_AT_DESTINATION');
  const line = resolveServiceLine((result as any).serviceLine);
  const passengerUid = String((result as any).passengerUid || '');
  const bookingReference = String((result as any).bookingReference || '');
  if (passengerUid) {
    await pushNotification(
      passengerUid,
      'Driver at destination',
      `${bookingReference}: driver has arrived for delivery.`,
      line === 'ELITE_SEND' ? 'ELITE_SEND_ARRIVED_DEST' : 'ELITE_COURIER_ARRIVED_DEST',
      { deliveryId, serviceLine: line }
    );
  }
  return result;
}

export async function verifyDeliveryPin(deliveryId: string, driverUid: string, pin: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  const outcome = await db.runTransaction(async (tx) => {
    const [snap, secretsSnap] = await Promise.all([tx.get(ref), tx.get(deliverySecretsRef(deliveryId))]);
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
    if (!deliveryPinMatches(pin, secretsSnap.data()?.deliveryPin, data.deliveryPinHash)) {
      tx.update(ref, { pinAttemptsDelivery: attempts + 1, updatedAt: Date.now() });
      return { wrongPin: true, attemptsRemaining: Math.max(0, MAX_PIN_ATTEMPTS - attempts - 1) };
    }
    const events = appendEvent(data.events || [], 'DELIVERY_PIN_OK', driverUid);
    tx.update(ref, {
      deliveryVerifiedAt: Date.now(),
      pinAttemptsDelivery: 0,
      updatedAt: Date.now(),
      events,
      deliveryPinHash: FieldValue.delete(),
      deliveryPinPlain: FieldValue.delete(),
    });
    tx.set(deliverySecretsRef(deliveryId), { deliveryPin: null }, { merge: true });
    return { wrongPin: false, attemptsRemaining: MAX_PIN_ATTEMPTS };
  });
  if (outcome.wrongPin) throw wrongParcelPinError('delivery', outcome.attemptsRemaining);
  return { verified: true };
}

export async function completeDelivery(
  deliveryId: string,
  driverUid: string,
  proof?: { photoStoragePath?: string; note?: string; latitude?: number; longitude?: number }
) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  let alreadyDone = false;
  let notifyLine: ServiceLine = 'ELITE_COURIER';
  let passengerUid = '';
  let bookingReference = '';

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const line = resolveServiceLine(data.serviceLine);
    notifyLine = line;
    passengerUid = String(data.passengerUid || '');
    bookingReference = String(data.bookingReference || '');

    // Idempotent complete: already delivered + captured → return without second capture.
    if (data.status === 'DELIVERED') {
      if (line === 'ELITE_COURIER' && data.paymentStatus === 'SANDBOX_CAPTURED' && data.sandboxCaptureId) {
        alreadyDone = true;
        return;
      }
      alreadyDone = true;
      return;
    }

    if (!data.deliveryVerifiedAt) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Verify delivery PIN before completing.'), {
        status: 409,
      });
    }
    const from = data.status as EliteSendStatus;
    if (!TRANSITIONS[from]?.includes('DELIVERED')) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot transition ${from} → DELIVERED.`), {
        status: 409,
      });
    }

    if (line === 'ELITE_COURIER' && data.paymentStatus === 'SANDBOX_CAPTURED' && data.sandboxCaptureId) {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Payment already captured — refusing duplicate capture.'),
        { status: 409, code: 'DUPLICATE_CAPTURE' }
      );
    }
    if (line === 'ELITE_COURIER' && data.paymentStatus !== 'SANDBOX_AUTHORIZED') {
      throw Object.assign(
        new Error(
          `FAILED_PRECONDITION: Cannot capture from paymentStatus=${data.paymentStatus || 'missing'}.`
        ),
        { status: 409, code: 'CAPTURE_INVALID_STATE' }
      );
    }

    let proofPath: string | null = null;
    if (proof?.photoStoragePath) {
      proofPath = assertCourierEvidencePath(String(proof.photoStoragePath), driverUid, deliveryId);
    }
    const proofOfDelivery = {
      confirmedAt: Date.now(),
      note: String(proof?.note || '').slice(0, 400),
      photoStoragePath: proofPath,
      latitude: typeof proof?.latitude === 'number' ? proof.latitude : null,
      longitude: typeof proof?.longitude === 'number' ? proof.longitude : null,
    };

    const fareZar = Number(data.lockedFareZar ?? data.estimatedFareZar ?? 0);
    const rate =
      typeof data.commissionRatePercent === 'number'
        ? data.commissionRatePercent
        : resolveCourierCommissionRatePercent();
    const paymentPatch = line === 'ELITE_COURIER' ? captureOnDeliverPatch(fareZar, rate) : {};
    const fin = courierFinancials(fareZar, rate);
    const receipt =
      line === 'ELITE_COURIER'
        ? {
            bookingReference: data.bookingReference,
            currency: 'ZAR',
            passengerPriceZar: fareZar,
            paymentMethod: 'CARD',
            paymentStatus: 'SANDBOX_CAPTURED',
            sandboxPaymentId: data.sandboxPaymentId,
            sandboxCaptureId: (paymentPatch as any).sandboxCaptureId,
            commissionAmountZar: fin.commissionAmountZar,
            driverNetZar: fin.driverNetZar,
            issuedAt: Date.now(),
            note: 'TEST/SANDBOX receipt — not a live card statement.',
          }
        : null;

    const events = appendEvent(data.events || [], 'DELIVERED', driverUid);
    tx.update(ref, {
      status: 'DELIVERED',
      updatedAt: Date.now(),
      events,
      proofOfDelivery,
      receipt,
      ...paymentPatch,
    });
  });

  if (!alreadyDone) {
    const isSend = String(notifyLine) === 'ELITE_SEND';
    await pushNotification(
      passengerUid,
      isSend ? 'Elite Send delivered' : 'Elite Courier delivered',
      `${bookingReference} was delivered.`,
      isSend ? 'ELITE_SEND_DELIVERED' : 'ELITE_COURIER_DELIVERED',
      { deliveryId, serviceLine: notifyLine }
    );
  }
  return getEliteSendForActor(deliveryId, driverUid, 'DRIVER');
}

export async function failDelivery(
  deliveryId: string,
  driverUid: string,
  reason: string,
  failCode?: string
) {
  if (!reason || reason.trim().length < 3) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Failure reason required.'), { status: 400 });
  }
  const code = parseFailCode(failCode || reason);
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    if (data.status === 'DELIVERED') {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Delivered parcels cannot become failed.'),
        { status: 409, code: 'ALREADY_DELIVERED' }
      );
    }
    const from = data.status as EliteSendStatus;
    if (!TRANSITIONS[from]?.includes('DELIVERY_FAILED')) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot transition ${from} → DELIVERY_FAILED.`), {
        status: 409,
      });
    }
    const line = resolveServiceLine(data.serviceLine);
    const pay = String(data.paymentStatus || '');
    let paymentPatch: Record<string, unknown> = {};
    if (line === 'ELITE_COURIER') {
      if (pay === 'SANDBOX_AUTHORIZED') {
        paymentPatch = voidAuthorisedPaymentPatch(`FAIL:${code}`);
      } else if (pay === 'SANDBOX_CAPTURED') {
        paymentPatch = {
          refundStatus: 'ELIGIBLE' as CourierRefundStatus,
          refundEligibilityNote:
            'Failed after capture — refund requires confirmCourierRefund. Do not treat UI as refunded.',
        };
      }
    }
    const events = appendEvent(data.events || [], 'DELIVERY_FAILED', driverUid, `${code}: ${reason}`);
    tx.update(ref, {
      status: 'DELIVERY_FAILED',
      updatedAt: Date.now(),
      events,
      failureReason: reason.trim().slice(0, 400),
      failureCode: code,
      ...paymentPatch,
    });
  });
  const snap = await db.collection('elite_send_deliveries').doc(deliveryId).get();
  const data = snap.data()!;
  const line = resolveServiceLine(data.serviceLine);
  const productLabel = line === 'ELITE_SEND' ? 'Elite Send' : 'Elite Courier';
  await pushNotification(
    data.passengerUid,
    `${productLabel} delivery failed`,
    `${data.bookingReference}: ${reason.trim().slice(0, 120)}. You can request a return or redelivery.`,
    line === 'ELITE_SEND' ? 'ELITE_SEND_FAILED' : 'ELITE_COURIER_FAILED',
    { deliveryId, serviceLine: line, failureCode: code }
  );
  return getEliteSendForActor(deliveryId, driverUid, 'DRIVER');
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
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const from = data.status as EliteSendStatus;
    if (!TRANSITIONS[from]?.includes('RETURNED')) {
      throw Object.assign(new Error(`FAILED_PRECONDITION: Cannot transition ${from} → RETURNED.`), {
        status: 409,
      });
    }
    const line = resolveServiceLine(data.serviceLine);
    const pay = String(data.paymentStatus || '');
    const paymentPatch =
      line === 'ELITE_COURIER' && pay === 'SANDBOX_CAPTURED'
        ? {
            refundStatus: 'ELIGIBLE' as CourierRefundStatus,
            refundEligibilityNote:
              'Returned after capture — passenger may request refund; status stays ELIGIBLE until confirmCourierRefund.',
          }
        : line === 'ELITE_COURIER' && pay === 'SANDBOX_AUTHORIZED'
          ? voidAuthorisedPaymentPatch('RETURNED_BEFORE_CAPTURE')
          : {};
    const events = appendEvent(data.events || [], 'RETURNED', driverUid);
    tx.update(ref, { status: 'RETURNED', updatedAt: Date.now(), events, ...paymentPatch });
  });
  return getEliteSendForActor(deliveryId, driverUid, 'DRIVER');
}

/** Re-open a failed delivery for another courier attempt (same booking / auth if still open). */
export async function requestRedelivery(deliveryId: string, passengerUid: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.passengerUid !== passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    if (data.status !== 'DELIVERY_FAILED') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Redelivery only from DELIVERY_FAILED.'), {
        status: 409,
      });
    }
    if (data.status === 'DELIVERED') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Already delivered.'), { status: 409 });
    }
    const pay = String(data.paymentStatus || '');
    // Need a live authorisation for redelivery; voided/refunded bookings cannot silently re-open.
    if (resolveServiceLine(data.serviceLine) === 'ELITE_COURIER' && pay !== 'SANDBOX_AUTHORIZED') {
      // Re-authorise sandbox for redelivery when prior auth was voided on fail.
      if (pay === 'SANDBOX_CANCELLED' || pay === 'SANDBOX_UNPAID') {
        const events = appendEvent(data.events || [], 'REDELIVERY_REAUTH', passengerUid);
        tx.update(ref, {
          status: 'SEARCHING_FOR_DRIVER',
          driverUid: null,
          updatedAt: Date.now(),
          events,
          offerExpiresAt: Date.now() + ELITE_SEND_CONFIG.offerTtlMs,
          paymentStatus: 'SANDBOX_AUTHORIZED' as CourierPaymentStatus,
          sandboxPaymentId: newSandboxAuthId(),
          authorisedAt: Date.now(),
          payoutStatus: 'SANDBOX_PENDING_DELIVERY' as CourierPayoutStatus,
          refundStatus: 'NONE' as CourierRefundStatus,
          paymentSandboxNote:
            'TEST/SANDBOX re-authorisation for redelivery — not a real charge. Prior voided auth was not captured.',
          failureReason: null,
          failureCode: null,
          collectionVerifiedAt: null,
          deliveryVerifiedAt: null,
        });
        return;
      }
      throw Object.assign(
        new Error(`FAILED_PRECONDITION: Cannot redeliver with paymentStatus=${pay}.`),
        { status: 409, code: 'REDELIVERY_PAYMENT_BLOCKED' }
      );
    }
    const events = appendEvent(data.events || [], 'REDELIVERY_REQUESTED', passengerUid);
    tx.update(ref, {
      status: 'SEARCHING_FOR_DRIVER',
      driverUid: null,
      updatedAt: Date.now(),
      events,
      offerExpiresAt: Date.now() + ELITE_SEND_CONFIG.offerTtlMs,
      failureReason: null,
      failureCode: null,
      collectionVerifiedAt: null,
      deliveryVerifiedAt: null,
    });
  });
  return getEliteSendForActor(deliveryId, passengerUid, 'PASSENGER');
}

/** Passenger requests refund after capture — does NOT mark refunded. */
export async function requestCourierRefund(deliveryId: string, passengerUid: string, reason?: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.passengerUid !== passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    if (data.paymentStatus === 'SANDBOX_REFUNDED') {
      throw Object.assign(new Error('FAILED_PRECONDITION: Already refunded (sandbox).'), {
        status: 409,
        code: 'ALREADY_REFUNDED',
      });
    }
    if (data.paymentStatus !== 'SANDBOX_CAPTURED') {
      throw Object.assign(
        new Error(
          'FAILED_PRECONDITION: Refund only after SANDBOX_CAPTURED. Authorised-only voids use cancel/fail.'
        ),
        { status: 409, code: 'REFUND_NOT_CAPTURED' }
      );
    }
    if (!['ELIGIBLE', 'NONE', 'REQUESTED'].includes(String(data.refundStatus || 'NONE'))) {
      throw Object.assign(new Error('FAILED_PRECONDITION: Refund not eligible.'), { status: 409 });
    }
    const events = appendEvent(data.events || [], 'REFUND_REQUESTED', passengerUid, reason);
    tx.update(ref, {
      refundStatus: 'REQUESTED' as CourierRefundStatus,
      refundRequestedAt: Date.now(),
      refundRequestReason: String(reason || '').slice(0, 300),
      updatedAt: Date.now(),
      events,
    });
  });
  return getEliteSendForActor(deliveryId, passengerUid, 'PASSENGER');
}

/** Admin/server confirm sandbox refund — only path that sets SANDBOX_REFUNDED. */
export async function confirmCourierRefund(deliveryId: string, adminUid: string, reason?: string) {
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.paymentStatus === 'SANDBOX_REFUNDED' && data.sandboxRefundId) {
      return; // idempotent
    }
    if (data.paymentStatus !== 'SANDBOX_CAPTURED') {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: confirmCourierRefund requires SANDBOX_CAPTURED.'),
        { status: 409, code: 'REFUND_CONFIRM_INVALID' }
      );
    }
    if (!['REQUESTED', 'ELIGIBLE'].includes(String(data.refundStatus || ''))) {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Refund must be ELIGIBLE or REQUESTED before confirm.'),
        { status: 409 }
      );
    }
    const events = appendEvent(data.events || [], 'SANDBOX_REFUNDED', adminUid, reason);
    tx.update(ref, {
      ...sandboxRefundPatch(reason || 'ADMIN_CONFIRMED'),
      updatedAt: Date.now(),
      events,
      refundConfirmedBy: adminUid,
    });
  });
  return getEliteSendForActor(deliveryId, adminUid, 'ADMIN');
}

export async function recordParcelCondition(
  deliveryId: string,
  driverUid: string,
  phase: 'COLLECTION' | 'DELIVERY',
  input: {
    condition: string;
    note?: string;
    photoStoragePath?: string;
    damageReported?: boolean;
  }
) {
  const condition = String(input.condition || '').trim().toUpperCase();
  if (!['GOOD', 'DAMAGED', 'SUSPECT', 'OTHER'].includes(condition)) {
    throw Object.assign(new Error('INVALID_ARGUMENT: condition must be GOOD|DAMAGED|SUSPECT|OTHER.'), {
      status: 400,
    });
  }
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (data.driverUid !== driverUid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const photo = input.photoStoragePath
      ? assertCourierEvidencePath(String(input.photoStoragePath), driverUid, deliveryId)
      : null;
    const record = {
      phase,
      condition,
      note: String(input.note || '').slice(0, 400),
      photoStoragePath: photo,
      damageReported: input.damageReported === true,
      recordedAt: Date.now(),
      recordedBy: driverUid,
    };
    const evidence = Array.isArray(data.custodyEvidence) ? [...data.custodyEvidence] : [];
    if (photo) {
      evidence.push({
        type: phase === 'COLLECTION' ? 'COLLECTION_CONDITION' : 'DELIVERY_CONDITION',
        storagePath: photo,
        at: Date.now(),
        by: driverUid,
      });
    }
    const events = appendEvent(data.events || [], `${phase}_CONDITION`, driverUid, condition);
    const patch: Record<string, unknown> =
      phase === 'COLLECTION'
        ? { collectionCondition: record, custodyEvidence: evidence, events, updatedAt: Date.now() }
        : { deliveryCondition: record, custodyEvidence: evidence, events, updatedAt: Date.now() };
    tx.update(ref, patch);
  });
  return getEliteSendForActor(deliveryId, driverUid, 'DRIVER');
}

export async function attachCourierEvidence(
  deliveryId: string,
  uid: string,
  role: 'PASSENGER' | 'DRIVER',
  input: { type: string; storagePath: string; mimeType?: string; byteSize?: number }
) {
  const type = String(input.type || 'OTHER').toUpperCase().slice(0, 40);
  const allowed = [
    'PACKAGING',
    'COLLECTION_CONDITION',
    'DELIVERY_CONDITION',
    'DAMAGE',
    'PROOF_OF_DELIVERY',
    'OTHER',
  ];
  if (!allowed.includes(type)) {
    throw Object.assign(new Error(`INVALID_ARGUMENT: Evidence type must be one of ${allowed.join(',')}.`), {
      status: 400,
    });
  }
  const mime = String(input.mimeType || 'image/jpeg').toLowerCase();
  if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Only jpeg/png/webp evidence accepted.'), {
      status: 400,
      code: 'EVIDENCE_TYPE_INVALID',
    });
  }
  const size = Number(input.byteSize || 0);
  if (size <= 0 || size > 5 * 1024 * 1024) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Evidence must be 1 byte–5MB.'), {
      status: 400,
      code: 'EVIDENCE_SIZE_INVALID',
    });
  }
  const path = assertCourierEvidencePath(String(input.storagePath), uid, deliveryId);
  const ref = db.collection('elite_send_deliveries').doc(deliveryId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const data = snap.data()!;
    if (role === 'PASSENGER' && data.passengerUid !== uid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    if (role === 'DRIVER' && data.driverUid !== uid) {
      throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    }
    const evidence = Array.isArray(data.custodyEvidence) ? [...data.custodyEvidence] : [];
    evidence.push({
      type,
      storagePath: path,
      mimeType: mime,
      byteSize: size,
      at: Date.now(),
      by: uid,
      role,
    });
    const parcel = { ...(data.parcel || {}) };
    const refs = Array.isArray(parcel.photoRefs) ? [...parcel.photoRefs] : [];
    if (type === 'PACKAGING' && !refs.includes(path)) refs.push(path);
    parcel.photoRefs = refs.slice(0, 5);
    const events = appendEvent(data.events || [], 'EVIDENCE_ATTACHED', uid, type);
    tx.update(ref, {
      custodyEvidence: evidence,
      parcel,
      updatedAt: Date.now(),
      events,
    });
  });
  return getEliteSendForActor(deliveryId, uid, role);
}

export async function adminListEliteSend(filters: {
  status?: string;
  bookingReference?: string;
  /** When set, only that service line. Legacy blanks count as ELITE_COURIER. */
  serviceLine?: ServiceLine | 'ALL';
  limit?: number;
}) {
  const want = Math.min(Math.max(filters.limit || 50, 1), 200);
  // Newest-first so busy emulators still surface the delivery under test.
  const fetchLimit = Math.min(want * 5, 500);
  let query: FirebaseFirestore.Query = db.collection('elite_send_deliveries');
  if (filters.status) {
    query = query.where('status', '==', filters.status).orderBy('createdAt', 'desc');
  } else {
    query = query.orderBy('createdAt', 'desc');
  }
  const snap = await query.limit(fetchLimit).get();
  let docs = snap.docs;
  if (filters.bookingReference) {
    const ref = filters.bookingReference.toUpperCase();
    docs = docs.filter((d) => String(d.data().bookingReference || '').toUpperCase() === ref);
  }
  if (filters.serviceLine && filters.serviceLine !== 'ALL') {
    docs = docs.filter((d) => resolveServiceLine(d.data().serviceLine) === filters.serviceLine);
  }
  docs = docs.slice(0, want);
  return {
    deliveries: docs.map((d) => publicDelivery(d.id, d.data(), { includePins: false })),
  };
}

export async function adminEliteSendOverview(opts?: { serviceLine?: ServiceLine | 'ALL' }) {
  const lineFilter = opts?.serviceLine && opts.serviceLine !== 'ALL' ? opts.serviceLine : null;
  const counts: Record<string, number> = {
    active: 0,
    completed: 0,
    failed: 0,
    searching: 0,
    cancelled: 0,
  };
  // Every delivery, streamed in pages (the old overview counted only the first 200 documents).
  let included = 0;
  await scanAll(
    db.collection('elite_send_deliveries'),
    (d) => {
      const data = d.data();
      if (lineFilter && resolveServiceLine(data.serviceLine) !== lineFilter) return;
      included += 1;
      const s = String(data.status);
      if (s === 'DELIVERED') counts.completed++;
      else if (s === 'DELIVERY_FAILED') counts.failed++;
      else if (s === 'SEARCHING_FOR_DRIVER' || s === 'REQUESTED') counts.searching++;
      else if (s === 'CANCELLED') counts.cancelled++;
      else if (ACTIVE_DELIVERY_STATUSES.includes(s as EliteSendStatus)) counts.active++;
    },
    { label: 'elite-send-overview', ceiling: 200_000 }
  );
  return {
    counts,
    sampleSize: included,
    complete: true,
    serviceLine: lineFilter || 'ALL',
    note: 'Counts over every delivery record. Filter serviceLine to separate Courier from Elite Send.',
  };
}
