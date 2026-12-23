import crypto from 'crypto';
import { FieldPath, FieldValue, type Query } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { assertActivePassenger } from '../middleware/roles';
import { createFareQuote, FareQuoteRequest } from './fareQuoteService';
import {
  assertTripId,
  assertValidRatingValue,
  createRatingRecordOnce,
  normalizeFeedback,
  normalizeOtherFeedback,
  normalizeRatingComment,
} from './ratingFeedbackCatalogue';
import { publicSupportCase } from './publicSupportCase';

export { publicSupportCase };

/** Provider ports — real SMS/call/PSP adapters are not activated in this environment. */
export interface SmsProvider {
  readonly name: string;
  readonly available: boolean;
  sendOtp(phoneE164: string, code: string): Promise<{ accepted: boolean; providerMessageId?: string; reason?: string }>;
}

export interface CallMaskingProvider {
  readonly name: string;
  readonly available: boolean;
  createSession(input: {
    tripId: string;
    passengerUid: string;
    driverUid: string;
  }): Promise<{ accepted: boolean; proxyNumber?: string; reason?: string }>;
}

export const UnavailableSmsAdapter: SmsProvider = {
  name: 'unavailable-sms',
  available: false,
  async sendOtp() {
    return {
      accepted: false,
      reason: 'SMS provider not configured. Contact verification UI works; delivery is blocked until a gateway is connected.'
    };
  }
};

export const UnavailableCallMaskingAdapter: CallMaskingProvider = {
  name: 'unavailable-call-mask',
  available: false,
  async createSession() {
    return {
      accepted: false,
      reason: 'Masked calling provider not configured. In-app chat remains available.'
    };
  }
};

let smsProvider: SmsProvider = UnavailableSmsAdapter;
let callProvider: CallMaskingProvider = UnavailableCallMaskingAdapter;

export function setPassengerProviders(opts: { sms?: SmsProvider; call?: CallMaskingProvider }) {
  if (opts.sms) smsProvider = opts.sms;
  if (opts.call) callProvider = opts.call;
}

export function getProviderStatus() {
  return {
    sms: { name: smsProvider.name, available: smsProvider.available },
    callMasking: { name: callProvider.name, available: callProvider.available },
    payments: {
      available: false,
      mode: 'SANDBOX_ONLY',
      liveChargingEnabled: false,
      reason:
        'No live PSP is connected. Cash is an in-app record. PayShap and card stay sandbox and are not collected.',
    }
  };
}

export async function quoteFare(passengerUid: string, body: Omit<FareQuoteRequest, 'passengerUid'>) {
  await assertActivePassenger(passengerUid);
  return createFareQuote({ ...body, passengerUid });
}

export type PassengerTripSummary = {
  tripId: string;
  status: string;
  pickupAddress: string | null;
  destinationAddress: string | null;
  createdAt: number | null;
  completedAt: number | null;
  fareCents: number | null;
  bookingType: string | null;
  scheduledFor: number | null;
  assignmentStatus: string | null;
  cancelledAt: number | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  paymentStatus: string | null;
  cashCollectionStatus: string | null;
};

function tripFareCentsFromDoc(trip: Record<string, unknown>): number | null {
  if (typeof trip.passengerPayableCents === 'number' && Number.isInteger(trip.passengerPayableCents)) {
    return trip.passengerPayableCents;
  }
  if (typeof trip.fareEstimateCents === 'number' && Number.isInteger(trip.fareEstimateCents)) {
    return trip.fareEstimateCents;
  }
  if (typeof trip.fareEstimate === 'number' && Number.isFinite(trip.fareEstimate)) {
    return Math.round(trip.fareEstimate * 100);
  }
  return null;
}

/** Paginated ride-now trip history for the authenticated passenger (Activity tab). */
export async function listPassengerTrips(passengerUid: string, limit: number): Promise<PassengerTripSummary[]> {
  await assertActivePassenger(passengerUid);
  const capped = Math.min(Math.max(1, limit), 50);
  const snap = await db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .orderBy('createdAt', 'desc')
    .limit(capped)
    .get();

  return snap.docs.map((doc) => {
    const trip = doc.data();
    const pickup = trip.pickupLocation as { address?: string } | undefined;
    const dest = trip.destination as { address?: string } | undefined;
    const createdAt =
      typeof trip.createdAt === 'number'
        ? trip.createdAt
        : trip.createdAt && typeof trip.createdAt.toMillis === 'function'
          ? trip.createdAt.toMillis()
          : null;
    const completedAt = typeof trip.completedAt === 'number' ? trip.completedAt : null;
    const receipt = trip.receipt && typeof trip.receipt === 'object' ? (trip.receipt as Record<string, unknown>) : null;
    const cashCollectionStatus = trip.cashCollectionStatus
      ? String(trip.cashCollectionStatus)
      : receipt?.cashCollectionStatus
        ? String(receipt.cashCollectionStatus)
        : String(trip.paymentStatus || '').toUpperCase() === 'CASH_COLLECTED'
          ? 'COLLECTED'
          : null;
    return {
      tripId: doc.id,
      status: String(trip.status || 'UNKNOWN'),
      pickupAddress: pickup?.address ? String(pickup.address) : null,
      destinationAddress: dest?.address ? String(dest.address) : null,
      createdAt,
      completedAt,
      fareCents: tripFareCentsFromDoc(trip),
      bookingType: trip.bookingType ? String(trip.bookingType) : null,
      scheduledFor: typeof trip.scheduledFor === 'number' ? trip.scheduledFor : null,
      assignmentStatus: trip.assignmentStatus ? String(trip.assignmentStatus) : null,
      cancelledAt: typeof trip.cancelledAt === 'number' ? trip.cancelledAt : null,
      cancelledBy: trip.cancelledBy ? String(trip.cancelledBy) : trip.cancelledByRole ? String(trip.cancelledByRole) : null,
      cancelReason: trip.cancelReason ? String(trip.cancelReason) : trip.cancelReasonCode ? String(trip.cancelReasonCode) : null,
      paymentStatus: trip.paymentStatus ? String(trip.paymentStatus) : null,
      cashCollectionStatus,
    };
  });
}

export async function getPublicDriverCard(passengerUid: string, tripId: string) {
  await assertActivePassenger(passengerUid);
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  const driverUid = trip.driverUid as string | undefined;
  if (!driverUid) {
    return { tripId, status: trip.status, driver: null };
  }
  const driverSnap = await db.collection('users').doc(driverUid).get();
  const d = driverSnap.exists ? driverSnap.data()! : {};
  const vehicle = d.vehicleInfo || d.vehicle || {};
  const {
    resolveDriverSelfiePath,
    resolveVehiclePhotoPath,
    publicHttpOrNull
  } = await import('./driverPublicMedia');
  const selfiePath = resolveDriverSelfiePath(d);
  const vehiclePhotoPath = resolveVehiclePhotoPath(d);
  const photoUrl = publicHttpOrNull(selfiePath);
  const vehiclePhotoUrl = publicHttpOrNull(vehiclePhotoPath);
  return {
    tripId,
    status: trip.status,
    driver: {
      uid: driverUid,
      displayName: d.fullName || d.displayName || 'Elite Driver',
      ratingAverage: typeof d.ratingAverage === 'number' ? d.ratingAverage : null,
      ratingCount: typeof d.ratingCount === 'number' ? d.ratingCount : null,
      vehicle: {
        make: vehicle.make || null,
        model: vehicle.model || null,
        color: vehicle.color || vehicle.colour || null,
        registrationNumber: vehicle.registrationNumber || vehicle.plate || null,
        // Never expose phone/email. Media paths are private; client uses trip-scoped proxy.
        photoUrl: vehiclePhotoUrl,
        hasPhoto: !!vehiclePhotoPath
      },
      // Never expose phone/email to passenger card
      photoUrl,
      hasPhoto: !!selfiePath,
      // Authenticated binary proxy — do not expose raw storage paths to clients.
      photoMediaPath: selfiePath && !photoUrl ? `/passenger/trips/${tripId}/driver-media?kind=selfie` : null,
      vehiclePhotoMediaPath:
        vehiclePhotoPath && !vehiclePhotoUrl
          ? `/passenger/trips/${tripId}/driver-media?kind=vehicle`
          : null
    },
    driverLocation:
      trip.driverLocation && typeof trip.driverLocation.latitude === 'number'
        ? {
            latitude: trip.driverLocation.latitude,
            longitude: trip.driverLocation.longitude,
            updatedAt: trip.driverLocation.updatedAt || trip.updatedAt || null
          }
        : null
  };
}

export async function getPickupPinCentre(passengerUid: string, tripId: string) {
  await assertActivePassenger(passengerUid);
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  const active = ['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(trip.status);
  let pickupPin: string | null = null;
  if (active) {
    const pinSnap = await db.collection('trips').doc(tripId).collection('secure').doc('pin').get();
    pickupPin = pinSnap.exists ? (pinSnap.data()?.pickupPin as string) || null : null;
  }
  return {
    tripId,
    status: trip.status,
    pickupPin,
    pinVisible: pickupPin != null,
    guidance:
      trip.status === 'ARRIVED'
        ? 'Share this PIN only with the driver who matches the vehicle details.'
        : 'Your PIN unlocks when the driver is assigned. Keep it private.'
  };
}

export const CANCEL_REASON_CODES = [
  { code: 'CHANGED_PLANS', label: 'Changed my plans' },
  { code: 'WAIT_TOO_LONG', label: 'Waited too long' },
  { code: 'WRONG_PICKUP', label: 'Wrong pickup or destination' },
  { code: 'FOUND_ALTERNATIVE', label: 'Found another ride' },
  { code: 'DRIVER_ISSUE', label: 'Issue with driver or vehicle' },
  { code: 'OTHER', label: 'Other' }
];

export async function requestContactVerification(passengerUid: string, contactId: string) {
  await assertActivePassenger(passengerUid);
  const ref = db.collection('users').doc(passengerUid).collection('emergencyContacts').doc(contactId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Emergency contact not found.'), { status: 404 });
  const contact = snap.data()!;
  const phone = String(contact.phone || '');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = Date.now() + 10 * 60 * 1000;
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  await ref.set(
    {
      verification: {
        status: 'CODE_ISSUED',
        codeHash,
        expiresAt,
        attempts: 0,
        consentRequired: true,
        lastRequestedAt: Date.now()
      }
    },
    { merge: true }
  );
  const send = await smsProvider.sendOtp(phone, code);
  // Never return the code in production responses. In unavailable-provider mode we still
  // omit the code from the API body; emulator tests may read Firestore hash only.
  return {
    contactId,
    verificationStatus: send.accepted ? 'SMS_ACCEPTED' : 'SMS_UNAVAILABLE',
    provider: smsProvider.name,
    providerAvailable: smsProvider.available,
    reason: send.reason || null,
    expiresAt
  };
}

export async function confirmContactVerification(
  passengerUid: string,
  contactId: string,
  code: string,
  consentToNotify: boolean
) {
  await assertActivePassenger(passengerUid);
  if (!consentToNotify) {
    throw Object.assign(new Error('Explicit consent is required to verify this contact for trip alerts.'), {
      status: 400
    });
  }
  const ref = db.collection('users').doc(passengerUid).collection('emergencyContacts').doc(contactId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Emergency contact not found.'), { status: 404 });
  const contact = snap.data()!;
  const verification = contact.verification || {};
  if (!verification.codeHash || !verification.expiresAt) {
    throw Object.assign(new Error('No verification in progress. Request a code first.'), { status: 400 });
  }
  if (Date.now() > verification.expiresAt) {
    throw Object.assign(new Error('Verification code expired.'), { status: 400 });
  }
  const attempts = (verification.attempts || 0) + 1;
  if (attempts > 5) {
    throw Object.assign(new Error('Too many verification attempts.'), { status: 429 });
  }
  const hash = crypto.createHash('sha256').update(String(code).trim()).digest('hex');
  if (hash !== verification.codeHash) {
    await ref.set({ verification: { ...verification, attempts } }, { merge: true });
    throw Object.assign(new Error('Incorrect verification code.'), { status: 400 });
  }
  await ref.set(
    {
      verification: {
        status: 'VERIFIED',
        verifiedAt: Date.now(),
        consentToNotify: true,
        consentAt: Date.now(),
        codeHash: FieldValue.delete(),
        expiresAt: FieldValue.delete(),
        attempts
      },
      isVerified: true
    },
    { merge: true }
  );
  return { contactId, verified: true, consentToNotify: true };
}

function normalizeE164(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/[^\d+]/g, '');
  if (digits.startsWith('+') && digits.length >= 10 && digits.length <= 16) return digits;
  if (/^0\d{9}$/.test(digits)) return `+27${digits.slice(1)}`;
  if (/^27\d{9}$/.test(digits)) return `+${digits}`;
  return null;
}

function userPhoneE164(user: Record<string, any> | undefined | null): string | null {
  if (!user) return null;
  return (
    normalizeE164(user.phoneE164) ||
    normalizeE164(user.phone) ||
    normalizeE164(user.mobile) ||
    normalizeE164(
      user.phoneDialCode && user.phoneNationalNumber
        ? `${user.phoneDialCode}${user.phoneNationalNumber}`
        : null
    )
  );
}

/** Peer phone numbers are returned to the caller only; the audit record keeps presence flags. */
export function callSessionAuditRecord<T extends { dialNumber: string | null }>(
  record: T
): Omit<T, 'dialNumber'> & { dialNumberPresent: boolean } {
  const { dialNumber, ...rest } = record;
  return { ...rest, dialNumberPresent: !!dialNumber };
}

/**
 * Trip-scoped call session: prefer masked provider; otherwise return a temporary
 * direct-dial number for the other participant (never for unrelated users).
 */
export async function createMaskedCallSession(passengerUid: string, tripId: string) {
  await assertActivePassenger(passengerUid);
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  if (!trip.driverUid) {
    throw Object.assign(new Error('No driver assigned yet.'), { status: 400 });
  }
  if (!['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(trip.status)) {
    throw Object.assign(new Error('Calling is only available during an active trip.'), { status: 400 });
  }
  const session = await callProvider.createSession({
    tripId,
    passengerUid,
    driverUid: trip.driverUid
  });
  let dialMode: 'MASKED' | 'DIRECT_DIAL' | 'UNAVAILABLE' = session.accepted ? 'MASKED' : 'UNAVAILABLE';
  let dialNumber: string | null = session.proxyNumber || null;
  let reason = session.reason || null;
  if (!session.accepted) {
    const driverSnap = await db.collection('users').doc(String(trip.driverUid)).get();
    const driverPhone = userPhoneE164(driverSnap.exists ? driverSnap.data()! : null);
    if (driverPhone) {
      dialMode = 'DIRECT_DIAL';
      dialNumber = driverPhone;
      reason =
        'Masked calling provider is not configured. Opening the device dialler with the trip driver number.';
    } else {
      reason =
        reason ||
        'Masked calling unavailable and the driver has no callable phone on file. Use in-app chat.';
    }
  }
  const record = {
    tripId,
    passengerUid,
    driverUid: trip.driverUid,
    provider: callProvider.name,
    available: dialMode !== 'UNAVAILABLE',
    accepted: session.accepted,
    dialMode,
    proxyNumber: session.proxyNumber || null,
    dialNumber,
    reason,
    createdAt: Date.now()
  };
  const id = crypto.randomBytes(8).toString('hex');
  await db.collection('callMaskSessions').doc(id).set(callSessionAuditRecord(record));
  return { sessionId: id, ...record };
}

/** Driver → passenger trip-scoped call (masked preferred, else direct dial). */
export async function createDriverTripCallSession(driverUid: string, tripId: string) {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.driverUid !== driverUid) {
    throw Object.assign(new Error('Trip assignment mismatch.'), { status: 403 });
  }
  if (!trip.passengerUid) {
    throw Object.assign(new Error('No passenger on this trip.'), { status: 400 });
  }
  if (!['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(trip.status)) {
    throw Object.assign(new Error('Calling is only available during an active trip.'), { status: 400 });
  }
  const session = await callProvider.createSession({
    tripId,
    passengerUid: String(trip.passengerUid),
    driverUid
  });
  let dialMode: 'MASKED' | 'DIRECT_DIAL' | 'UNAVAILABLE' = session.accepted ? 'MASKED' : 'UNAVAILABLE';
  let dialNumber: string | null = session.proxyNumber || null;
  let reason = session.reason || null;
  if (!session.accepted) {
    const paxSnap = await db.collection('users').doc(String(trip.passengerUid)).get();
    const paxPhone = userPhoneE164(paxSnap.exists ? paxSnap.data()! : null);
    if (paxPhone) {
      dialMode = 'DIRECT_DIAL';
      dialNumber = paxPhone;
      reason =
        'Masked calling provider is not configured. Opening the device dialler with the trip passenger number.';
    } else {
      reason =
        reason ||
        'Masked calling unavailable and the passenger has no callable phone on file. Use in-app chat.';
    }
  }
  const record = {
    tripId,
    passengerUid: trip.passengerUid,
    driverUid,
    provider: callProvider.name,
    available: dialMode !== 'UNAVAILABLE',
    accepted: session.accepted,
    dialMode,
    proxyNumber: session.proxyNumber || null,
    dialNumber,
    reason,
    createdAt: Date.now(),
    initiatedBy: 'DRIVER'
  };
  const id = crypto.randomBytes(8).toString('hex');
  await db.collection('callMaskSessions').doc(id).set(callSessionAuditRecord(record));
  return { sessionId: id, ...record };
}

export async function submitSafetyCheckIn(passengerUid: string, body: {
  tripId: string;
  feelingSafe: boolean;
  note?: string;
  latitude?: number;
  longitude?: number;
}) {
  await assertActivePassenger(passengerUid);
  const tripSnap = await db.collection('trips').doc(body.tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  const id = crypto.randomBytes(8).toString('hex');
  const record = {
    checkInId: id,
    tripId: body.tripId,
    passengerUid,
    feelingSafe: body.feelingSafe === true,
    note: body.note || null,
    location:
      typeof body.latitude === 'number' && typeof body.longitude === 'number'
        ? { latitude: body.latitude, longitude: body.longitude }
        : null,
    createdAt: Date.now()
  };
  await db.collection('safetyCheckIns').doc(id).set(record);
  if (!record.feelingSafe) {
    await db.collection('safety_incidents').add({
      type: 'CHECK_IN_UNSAFE',
      source: 'PASSENGER_CHECK_IN',
      tripId: body.tripId,
      passengerUid,
      status: 'SUBMITTED',
      note: body.note || null,
      createdAt: Date.now()
    });
  }
  return record;
}

export async function getOrCreateRewardsWallet(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const ref = db.collection('passengerRewards').doc(passengerUid);
  const snap = await ref.get();
  if (!snap.exists) {
    const fresh = {
      passengerUid,
      pointsBalance: 0,
      lifetimePoints: 0,
      tier: 'MEMBER',
      currencyNote: 'Points have no cash value until a rewards redemption partner is connected.',
      updatedAt: Date.now()
    };
    await ref.set(fresh);
    return fresh;
  }
  return snap.data();
}

export async function awardTripCompletionPoints(passengerUid: string, tripId: string, fareCents: number) {
  // Called from completion path optionally — idempotent per trip
  const ledgerRef = db.collection('passengerRewardLedger').doc(`${passengerUid}_${tripId}`);
  const existing = await ledgerRef.get();
  if (existing.exists) return existing.data();
  const points = Math.max(0, Math.floor((fareCents || 0) / 100)); // 1 point per ZAR
  const walletRef = db.collection('passengerRewards').doc(passengerUid);
  await db.runTransaction(async (tx) => {
    const w = await tx.get(walletRef);
    const cur = w.exists ? w.data()! : { pointsBalance: 0, lifetimePoints: 0, tier: 'MEMBER' };
    const next = {
      passengerUid,
      pointsBalance: (cur.pointsBalance || 0) + points,
      lifetimePoints: (cur.lifetimePoints || 0) + points,
      tier: cur.tier || 'MEMBER',
      currencyNote: 'Points have no cash value until a rewards redemption partner is connected.',
      updatedAt: Date.now()
    };
    tx.set(walletRef, next, { merge: true });
    tx.set(ledgerRef, {
      passengerUid,
      tripId,
      points,
      fareCents,
      createdAt: Date.now(),
      type: 'TRIP_COMPLETION'
    });
  });
  return (await ledgerRef.get()).data();
}

export async function getMembership(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const ref = db.collection('passengerMemberships').doc(passengerUid);
  const snap = await ref.get();
  if (!snap.exists) {
    return {
      passengerUid,
      tier: 'FREE',
      status: 'INACTIVE',
      paid: false,
      paymentAvailable: false,
      message: 'Membership entitlements require a payment provider before paid activation.'
    };
  }
  return snap.data();
}

export async function listPromotions(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const snap = await db.collection('passengerPromotions').where('active', '==', true).limit(50).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/**
 * Checks a code. With a fare it returns the exact discount and payable amount for that fare;
 * nothing is reserved until the code is sent with the booking.
 */
export async function validateVoucher(
  passengerUid: string,
  code: string,
  fareCents?: number,
  rideCategory?: string,
  rideProduct?: string,
  pickup?: { latitude: number; longitude: number }
) {
  await assertActivePassenger(passengerUid);
  const normalized = code.trim().toUpperCase();
  const snap = await db
    .collection('passengerPromotions')
    .where('code', '==', normalized)
    .where('active', '==', true)
    .limit(1)
    .get();
  if (snap.empty) {
    return { valid: false, reason: 'Voucher not found or inactive.' };
  }
  const promo = snap.docs[0].data();
  const base = {
    promotionId: snap.docs[0].id,
    code: normalized,
    promoName: promo.name || promo.description || normalized,
    percentOff: promo.percentOff ?? null,
    amountOffCents: promo.amountOffCents ?? null,
    minFareCents: promo.minFareCents ?? null,
    maxDiscountCents: promo.maxDiscountCents ?? null,
    expiresAt: promo.expiresAt ?? null,
    fundingSource: promo.fundingSource === 'SPONSOR' || promo.sponsorId ? 'SPONSOR' : 'ELITE_GO',
    sponsorName: promo.sponsorName ?? null,
  };
  if (typeof fareCents === 'number' && Number.isInteger(fareCents) && fareCents > 0) {
    const { previewPromoCode } = await import('./promoCodeService');
    const ev = await previewPromoCode({
      passengerUid,
      code: normalized,
      fareCents,
      categoryId: rideCategory ?? null,
      rideProduct: rideProduct ?? null,
      pickup: pickup ?? null,
    });
    return {
      ...base,
      valid: ev.eligible,
      reason: ev.eligible ? null : ev.reason,
      reasonCode: ev.reasonCode,
      originalFareCents: ev.originalFareCents,
      discountCents: ev.discountCents,
      payableCents: ev.payableCents,
      message: ev.eligible ? ev.reason : ev.reason,
    };
  }
  // No fare yet: check the account/time/usage rules; trip-specific rules are checked on the fare.
  const { previewPromoCode } = await import('./promoCodeService');
  const general = await previewPromoCode({
    passengerUid,
    code: normalized,
    fareCents: Math.max(Number(promo.minFareCents) || 0, 10_000),
    categoryId: Array.isArray(promo.categories) && promo.categories.length ? promo.categories[0] : null,
    rideProduct: Array.isArray(promo.rideProducts) && promo.rideProducts.length ? promo.rideProducts[0] : null,
    pickup: promo.geo && Number.isFinite(promo.geo.latitude) ? { latitude: promo.geo.latitude, longitude: promo.geo.longitude } : null,
  });
  if (!general.eligible) {
    return { ...base, valid: false, reason: general.reason, reasonCode: general.reasonCode };
  }
  return {
    ...base,
    valid: true,
    message:
      (promo.description || 'Voucher accepted for eligible trips.') +
      ' Add it to your next booking — the discount is confirmed on the fare before you book.',
  };
}

export async function submitTripRating(passengerUid: string, body: {
  tripId: string;
  rating: number;
  compliments?: unknown;
  improvements?: unknown;
  comment?: unknown;
  otherFeedback?: unknown;
}) {
  await assertActivePassenger(passengerUid);
  const rating = assertValidRatingValue(body.rating);
  const tripId = assertTripId(body.tripId);
  const feedback = normalizeFeedback('PASSENGER_TO_DRIVER', body.compliments, body.improvements);
  const comment = normalizeRatingComment(body.comment);
  const otherFeedback = normalizeOtherFeedback(body.otherFeedback);
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  if (trip.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Trip ownership mismatch.'), { status: 403 });
  }
  if (trip.driverUid && trip.driverUid === passengerUid) {
    throw Object.assign(new Error('You cannot rate yourself.'), { status: 403 });
  }
  if (trip.status !== 'COMPLETED') {
    throw Object.assign(new Error('Only completed trips can be rated.'), { status: 400 });
  }
  const ratingId = `${tripId}_${passengerUid}`;
  const existing = await db.collection('tripRatings').doc(ratingId).get();
  if (existing.exists) {
    throw Object.assign(new Error('This trip has already been rated.'), { status: 409 });
  }
  if (typeof trip.passengerRating === 'number') {
    throw Object.assign(new Error('This trip has already been rated.'), { status: 409 });
  }
  const record = {
    ratingId,
    tripId,
    passengerUid,
    driverUid: trip.driverUid || null,
    rating,
    compliments: feedback.compliments,
    complimentIds: feedback.complimentIds,
    improvements: feedback.improvements,
    improvementIds: feedback.improvementIds,
    comment,
    ...(otherFeedback ? { otherFeedback } : {}),
    createdAt: Date.now()
  };
  await createRatingRecordOnce(ratingId, { ...record, raterRole: 'PASSENGER' }, 'This trip has already been rated.');
  // Mirror onto trip so Activity history can hide the Rate CTA without a second join.
  await tripSnap.ref.update({
    passengerRating: record.rating,
    ratedAt: record.createdAt,
    updatedAt: record.createdAt
  });
  // Keep driver compliments panel in sync (listCompliments reads driverCompliments).
  if (trip.driverUid && Array.isArray(record.compliments) && record.compliments.length > 0) {
    await db.collection('driverCompliments').doc(ratingId).set({
      complimentId: ratingId,
      tripId,
      driverUid: trip.driverUid,
      passengerUid,
      compliments: record.compliments,
      rating: record.rating,
      createdAt: record.createdAt
    });
  }
  if (trip.driverUid) {
    try {
      const { notifyRatingReceived } = await import('./notificationService');
      await notifyRatingReceived(tripId, String(trip.driverUid), 'DRIVER');
    } catch (err) {
      console.warn('[submitTripRating] rating notification failed:', (err as Error)?.message);
    }
  }
  return { ...record, raterRole: 'PASSENGER' };
}

export async function getJourneyInsights(
  passengerUid: string,
  options: {
    limit?: number;
    sinceCreatedAt?: number | null;
    beforeCreatedAt?: number | null;
    beforeTripId?: string | null;
  } = {}
) {
  await assertActivePassenger(passengerUid);
  const {
    clampJourneyInsightsLimit,
    aggregateJourneyInsightsFromTrips,
    filterTripsOwnedByPassenger,
  } = await import('./journeyInsights');

  const tripsLimit = clampJourneyInsightsLimit(options.limit);
  const sinceCreatedAt =
    typeof options.sinceCreatedAt === 'number' && Number.isFinite(options.sinceCreatedAt)
      ? options.sinceCreatedAt
      : null;
  const beforeCreatedAt =
    typeof options.beforeCreatedAt === 'number' && Number.isFinite(options.beforeCreatedAt)
      ? options.beforeCreatedAt
      : null;
  const beforeTripId =
    typeof options.beforeTripId === 'string' && options.beforeTripId.trim()
      ? options.beforeTripId.trim()
      : null;
  const beforeCursor =
    beforeCreatedAt != null && beforeTripId
      ? { createdAt: beforeCreatedAt, tripId: beforeTripId }
      : null;

  // Indexed: passengerUid + createdAt DESC + __name__ DESC for stable pagination.
  let query: Query = db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .orderBy('createdAt', 'desc')
    .orderBy(FieldPath.documentId(), 'desc');

  if (sinceCreatedAt != null) {
    query = query.where('createdAt', '>=', sinceCreatedAt);
  }

  if (beforeCursor) {
    // Exclusive compound cursor — safe across duplicate createdAt values.
    query = query.startAfter(beforeCursor.createdAt, beforeCursor.tripId);
  } else if (beforeCreatedAt != null) {
    // Legacy timestamp-only cursor (may skip siblings with equal createdAt).
    query = query.where('createdAt', '<', beforeCreatedAt);
  }

  const snap = await query.limit(tripsLimit).get();
  const trips = filterTripsOwnedByPassenger(
    snap.docs.map((d) => ({ id: d.id, ...d.data() })),
    passengerUid
  );
  const aggregate = aggregateJourneyInsightsFromTrips(trips, {
    tripsLimit,
    sinceCreatedAt,
    beforeCreatedAt,
    beforeCursor,
  });

  return {
    passengerUid,
    ...aggregate,
  };
}

export async function getPassengerPreferences(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const snap = await db.collection('users').doc(passengerUid).collection('private').doc('preferences').get();
  return snap.exists
    ? snap.data()
    : {
        quietRide: false,
        temperaturePreference: 'NORMAL',
        accessibilityNotes: '',
        preferredLanguage: 'en',
        tripUpdatePush: true,
        marketingPush: false
      };
}

export async function updatePassengerPreferences(passengerUid: string, prefs: Record<string, unknown>) {
  await assertActivePassenger(passengerUid);
  const allowed = [
    'quietRide',
    'temperaturePreference',
    'accessibilityNotes',
    'preferredLanguage',
    'tripUpdatePush',
    'marketingPush'
  ];
  const clean: Record<string, unknown> = { updatedAt: Date.now() };
  for (const key of allowed) {
    if (key in prefs) clean[key] = prefs[key];
  }
  await db
    .collection('users')
    .doc(passengerUid)
    .collection('private')
    .doc('preferences')
    .set(clean, { merge: true });
  return getPassengerPreferences(passengerUid);
}

export async function createSupportCase(passengerUid: string, body: {
  subject: string;
  category: string;
  message: string;
  tripId?: string;
  sourceContext?: string;
  idempotencyKey?: string;
}) {
  await assertActivePassenger(passengerUid);
  const { createSafetyLinkedSupportCase } = await import('../safety/safetyReportService');
  const created = await createSafetyLinkedSupportCase({
    reporterUid: passengerUid,
    reporterRole: 'PASSENGER',
    category: body.category,
    subject: body.subject,
    description: body.message,
    tripId: body.tripId,
    sourceContext: body.sourceContext || 'PASSENGER_SUPPORT',
    idempotencyKey: body.idempotencyKey || null,
  });
  return publicSupportCase(created);
}

export async function listSupportCases(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const snap = await db.collection('support_cases').where('passengerUid', '==', passengerUid).limit(50).get();
  return snap.docs.map((d) => publicSupportCase({ id: d.id, caseId: d.data().caseId || d.id, ...d.data() }));
}

export async function addSupportCaseFollowUp(
  passengerUid: string,
  caseId: string,
  message: string,
  idempotencyKey?: string | null
) {
  await assertActivePassenger(passengerUid);
  const id = String(caseId || '').trim();
  if (!id) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Case id is required.'), { status: 400, code: 'CASE_ID_REQUIRED' });
  }
  const text = String(message || '').trim().slice(0, 2000);
  if (text.length < 4) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Add a short follow-up (at least 4 characters).'), {
      status: 400,
      code: 'FOLLOW_UP_TOO_SHORT',
    });
  }
  const ref = db.collection('support_cases').doc(id);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Support case not found.'), { status: 404, code: 'CASE_NOT_FOUND' });
  }
  const data = snap.data()!;
  if (String(data.passengerUid || '') !== passengerUid) {
    throw Object.assign(new Error('PERMISSION_DENIED: You cannot update another person\'s support case.'), {
      status: 403,
      code: 'CASE_NOT_AUTHORISED',
    });
  }
  const status = String(data.status || 'OPEN').toUpperCase();
  if (status === 'RESOLVED' || status === 'CLOSED' || status === 'CANCELLED' || status === 'CANCELED') {
    throw Object.assign(new Error('INVALID_ARGUMENT: This case is closed. Open a new case if you still need help.'), {
      status: 400,
      code: 'CASE_CLOSED',
    });
  }
  const followUps = Array.isArray(data.followUps) ? [...data.followUps] : [];
  if (idempotencyKey) {
    const replay = followUps.find((row: any) => row?.idempotencyKey === idempotencyKey);
    if (replay) return publicSupportCase({ ...data, followUps, idempotentReplay: true });
  }
  const now = Date.now();
  followUps.push({
    at: now,
    message: text,
    byUid: passengerUid,
    byRole: 'PASSENGER',
    idempotencyKey: idempotencyKey || null,
  });
  const auditHistory = Array.isArray(data.auditHistory) ? [...data.auditHistory] : [];
  auditHistory.push({ at: now, action: 'FOLLOW_UP', byUid: passengerUid, byRole: 'PASSENGER' });
  await ref.set(
    {
      followUps,
      auditHistory,
      updatedAt: now,
      status: status === 'OPEN' || status === 'RECEIVED' ? 'IN_PROGRESS' : data.status,
    },
    { merge: true }
  );
  const updated = await ref.get();
  return publicSupportCase(updated.data() || {});
}

export async function runPersonalAssistant(passengerUid: string, prompt: string) {
  await assertActivePassenger(passengerUid);
  const q = String(prompt || '').toLowerCase();
  let reply =
    'I can help with booking tips, safety, PIN sharing, cancellations, and account settings. Ask me a specific question.';
  if (q.includes('pin')) {
    reply = 'Your pickup PIN is shown on the active trip card when a driver is assigned. Share it only with that driver.';
  } else if (q.includes('cancel')) {
    reply = 'Open the Cancellation Centre on your active trip or Activity card, choose a reason, then confirm. Policies may apply after the driver accepts.';
  } else if (q.includes('sos') || q.includes('emergency')) {
    reply =
      'Open Safety Centre and hold SOS. Verified emergency contacts can receive share links. Incident recorded for Elite Go operations. Elite Go does not contact the police or an ambulance. If you are in danger, call 10111 or 112.';
  } else if (q.includes('fare') || q.includes('price')) {
    reply = 'Fares are quoted by the server before you request. Look for the fare breakdown and protection badge on the booking sheet.';
  } else if (q.includes('reward') || q.includes('point')) {
    reply = 'Elite Rewards points accrue after completed trips. Points have no cash value until a redemption partner is connected.';
  } else if (q.includes('lost') || q.includes('left behind') || q.includes('forgot')) {
    reply =
      'Open Support Centre → choose Lost item, describe the item and trip if known. Elite Go cannot guarantee recovery; we route the case to operations.';
  } else if (q.includes('schedule')) {
    reply =
      'Open Schedule, choose Standard, City to City, or Share a Ride, set date and time, then confirm. A booking is not confirmed until the server accepts it.';
  } else if (q.includes('elite send') || q.includes('courier') || q.includes('parcel')) {
    reply =
      'Elite Send is parcel delivery, not a passenger ride. Add collection, delivery, and parcel details, then request.';
  } else if (q.includes('someone else') || q.includes('book for')) {
    reply =
      'You can book for someone else. You remain the account holder. Enter the traveller name and mobile. Elite Go does not claim an SMS was sent unless a configured provider confirms delivery.';
  } else if (q.includes('status')) {
    reply =
      'Requested means searching. Accepted means a driver is assigned. Arrived means the driver is at pickup. In progress means the trip started. Completed means the trip ended.';
  } else if (q.includes('cash') || q.includes('pay')) {
    reply = 'Passenger rides are cash. Pay the driver. Tokens or cards are not required to request a cash ride.';
  } else if (q.includes('share') || q.includes('trip link')) {
    reply =
      'On an accepted trip, open Share, pick a verified emergency contact, then generate a link. Links expire after 4 hours, when revoked, or when the trip ends.';
  } else if (q.includes('chat') || q.includes('message driver')) {
    reply =
      'Chat opens from the active trip banner after a driver accepts. Messages are only for that trip and require ACCEPTED, ARRIVED, or IN_PROGRESS status.';
  } else if (q.includes('membership') || q.includes('subscribe')) {
    reply =
      'Membership status is shown under Services. Paid plans need a payment provider — Elite Go will not simulate a successful payment.';
  } else if (q.includes('language') || q.includes('isizulu') || q.includes('afrikaans') || q.includes('zul')) {
    reply =
      'Open Profile → Settings → Language Preference to switch English, isiZulu, or Afrikaans. The choice is saved on this device.';
  } else if (q.includes('pickup') || q.includes('pin on map')) {
    reply =
      'Before confirming, tap the map or drag the pickup pin to the legal curb, then tap Confirm Pickup Location for Pickup Intelligence tips.';
  } else if (q.includes('voucher') || q.includes('promo') || q.includes('promotion') || q.includes('discount')) {
    reply =
      'Open Promotions under Services, enter a voucher code, then Validate. Invalid or expired codes are rejected by the server — Elite Go never invents a discount.';
  } else if (q.includes('check-in') || q.includes('check in') || q.includes('feel safe')) {
    reply =
      'During an active trip, open Safety Centre → Safety Check-In. Feeling unsafe creates a support incident for Elite Go operations. It does not contact the police or an ambulance. If you are in danger, call 10111 or 112.';
  } else if (q.includes('preference') || q.includes('cabin') || q.includes('quiet ride')) {
    reply =
      'Open Ride Preferences under Services to save cabin notes and driver notes. Preferences sync to your passenger profile for future trips.';
  } else if (q.includes('insight') || q.includes('journey history') || q.includes('stats')) {
    reply =
      'Journey Insights under Services summarises completed trips from your account. Counts come from the server, not estimated on-device.';
  }
  const logId = crypto.randomBytes(6).toString('hex');
  await db.collection('assistantLogs').doc(logId).set({
    passengerUid,
    prompt: String(prompt).slice(0, 500),
    reply,
    createdAt: Date.now(),
    mode: 'RULE_BASED'
  });
  return { reply, mode: 'RULE_BASED', providers: getProviderStatus() };
}

export async function getSuggestions(passengerUid: string) {
  await assertActivePassenger(passengerUid);
  const places = await db.collection('users').doc(passengerUid).collection('savedPlaces').limit(5).get();
  const history = await db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .limit(20)
    .get();
  const recentDest = history.docs
    .map((d) => d.data()?.destination)
    .filter(Boolean)
    .slice(0, 3);
  return {
    savedPlaces: places.docs.map((d) => ({ id: d.id, ...d.data() })),
    recentDestinations: recentDest,
    tips: [
      'Save Home and Work for one-tap booking.',
      'Confirm your pickup pin on the map before requesting.',
      'Add a verified emergency contact in Safety Centre.'
    ]
  };
}

/**
 * Pickup Intelligence — contextual tips for meeting the driver (no paid map-provider dependency).
 */
export async function getPickupIntelligence(
  passengerUid: string,
  input: {
    address?: string;
    latitude?: number;
    longitude?: number;
    pickupNotes?: string;
    confirmed?: boolean;
  }
) {
  await assertActivePassenger(passengerUid);
  const address = String(input.address || '').trim();
  const notes = String(input.pickupNotes || '').trim();
  const tips: string[] = [];
  const hazards: string[] = [];

  if (!input.confirmed) {
    tips.push('Confirm the map pin so the driver navigates to the exact curb, not a nearby street.');
  } else {
    tips.push('Pickup pin confirmed. Stay visible and keep your phone available for the driver.');
  }

  if (!notes) {
    tips.push('Add a landmark (gate, colour of wall, shop name) if the entrance is hard to spot.');
  } else if (notes.length < 8) {
    tips.push('Make the landmark note more specific — drivers scan notes while approaching.');
  } else {
    tips.push('Landmark note will be shared with your matched driver.');
  }

  const lower = `${address} ${notes}`.toLowerCase();
  if (/(school|clinic|hospital|mall|station|taxi)/.test(lower)) {
    tips.push('Busy venue detected — meet at a legal passenger loading bay, not in the travel lane.');
  }
  if (/(highway|freeway|n4|r24|on-ramp)/.test(lower)) {
    hazards.push('Avoid requesting pickup on highway shoulders or on-ramps.');
  }
  if (!(Number.isFinite(input.latitude) && Number.isFinite(input.longitude))) {
    hazards.push('Pickup coordinates missing — re-select the pin on the map.');
  }

  return {
    address: address || null,
    confirmed: input.confirmed === true,
    hasNotes: notes.length > 0,
    tips,
    hazards,
    meetingHint: notes
      ? `Meet at: ${notes.slice(0, 120)}`
      : address
        ? `Meet near: ${address.slice(0, 80)}`
        : 'Confirm pickup on the map before requesting.',
    safetyCertified: false,
    safetyNote: 'Elite Go does not certify that a pickup point is safe. Confirm the pin yourself before requesting.',
    autoMoved: false,
  };
}

/** Confirm a passenger profile selfie already uploaded to private Storage. */
export async function confirmPassengerProfilePhoto(
  passengerUid: string,
  body: { storagePath: string; mimeType?: string; byteSize?: number }
) {
  await assertActivePassenger(passengerUid);
  const path = String(body.storagePath || '').trim();
  const prefix = `passengers/${passengerUid}/`;
  if (!path.startsWith(prefix) || !path.includes('profile_selfie_')) {
    throw Object.assign(
      new Error('storagePath must be under passengers/{uid}/profile_selfie_*.jpg'),
      { status: 400 }
    );
  }
  try {
    const { getStorage } = await import('firebase-admin/storage');
    const [exists] = await getStorage().bucket().file(path).exists();
    if (!exists) {
      throw Object.assign(new Error('Storage object does not exist.'), { status: 400 });
    }
  } catch (e: any) {
    if (String(e.message || '').includes('does not exist')) throw e;
    // Soft-continue when Storage Admin is unavailable in local/dev — path still recorded.
  }
  const userRef = db.collection('users').doc(passengerUid);
  await userRef.set(
    {
      photoUrl: path,
      profilePhotoStoragePath: path,
      profilePhotoUpdatedAt: Date.now(),
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  return {
    photoUrl: path,
    storagePath: path,
    note: 'Profile photo updated. This is not identity verification.'
  };
}
