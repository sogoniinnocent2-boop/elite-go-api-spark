/**
 * Promo code redemption lifecycle (definitions in `passengerPromotions`).
 *
 *   HELD      reserved at booking — counts against usage and per-account limits
 *   CONSUMED  trip completed — discount applied, funder liability recorded
 *   RELEASED  booking failed / cancelled / fare fell below the minimum — usage returned
 *   REVERSED  completed trip refunded — accounting reversed; usage is not returned (anti-abuse)
 *
 * Reservation, release and consumption are Firestore transactions over the promotion document,
 * so two simultaneous bookings can never both take the last redemption.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import {
  evaluatePromoCode,
  promoDiscountCents,
  type PromoCodeDefinition,
  type PromoCodeEvaluation,
} from './pricing/promoCodePolicy';

export const PROMO_DEFINITIONS_COL = 'passengerPromotions';
export const PROMO_REDEMPTIONS_COL = 'promoCodeRedemptions';
export const PROMO_ACCOUNT_USAGE_COL = 'promoCodeAccountUsage';

export type PromoRedemptionStatus = 'HELD' | 'CONSUMED' | 'RELEASED' | 'REVERSED';

export interface PromoBookingContext {
  passengerUid: string;
  code: string;
  fareCents: number;
  categoryId?: string | null;
  rideProduct?: string | null;
  pickup?: { latitude: number; longitude: number } | null;
  nowMs?: number;
}

export function normalizePromoCode(code: unknown): string {
  return String(code ?? '').trim().toUpperCase();
}

function notFound(code: string, fareCents: number): PromoCodeEvaluation {
  return {
    eligible: false,
    code,
    promotionId: '',
    promoName: code,
    reasonCode: 'NOT_FOUND',
    reason: 'Promo code not found.',
    originalFareCents: fareCents,
    discountCents: 0,
    payableCents: fareCents,
    fundingSource: 'ELITE_GO',
    sponsorId: null,
    sponsorName: null,
  };
}

async function findPromoRef(code: string): Promise<FirebaseFirestore.DocumentReference | null> {
  const snap = await db.collection(PROMO_DEFINITIONS_COL).where('code', '==', code).limit(1).get();
  return snap.empty ? null : snap.docs[0].ref;
}

async function passengerCompletedTrips(passengerUid: string): Promise<number> {
  const snap = await db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .where('status', '==', 'COMPLETED')
    .limit(1)
    .get();
  return snap.size;
}

const usageRefFor = (promotionId: string, passengerUid: string) =>
  db.collection(PROMO_ACCOUNT_USAGE_COL).doc(`${promotionId}_${passengerUid}`);

function usesOf(data: FirebaseFirestore.DocumentData | undefined): number {
  return Math.max(0, Number(data?.held || 0)) + Math.max(0, Number(data?.consumed || 0));
}

function definitionOf(snap: FirebaseFirestore.DocumentSnapshot): PromoCodeDefinition {
  return { id: snap.id, ...(snap.data() as Omit<PromoCodeDefinition, 'id'>) };
}

/** Read-only preview for quotes and the booking sheet. Never reserves anything. */
export async function previewPromoCode(ctx: PromoBookingContext): Promise<PromoCodeEvaluation> {
  const code = normalizePromoCode(ctx.code);
  const fare = Math.max(0, Math.floor(ctx.fareCents));
  const ref = code ? await findPromoRef(code) : null;
  if (!ref) return notFound(code, fare);
  const [promoSnap, usageSnap, completed] = await Promise.all([
    ref.get(),
    usageRefFor(ref.id, ctx.passengerUid).get(),
    passengerCompletedTrips(ctx.passengerUid),
  ]);
  return evaluatePromoCode(definitionOf(promoSnap), {
    fareCents: fare,
    nowMs: ctx.nowMs ?? Date.now(),
    categoryId: ctx.categoryId,
    rideProduct: ctx.rideProduct,
    pickup: ctx.pickup,
    passengerCompletedTrips: completed,
    passengerUses: usesOf(usageSnap.data()),
  });
}

/** Atomically reserves one redemption for a trip. Throws with the passenger-facing reason when ineligible. */
export async function reservePromoCodeForTrip(ctx: PromoBookingContext & { tripId: string }): Promise<PromoCodeEvaluation> {
  const code = normalizePromoCode(ctx.code);
  const fare = Math.max(0, Math.floor(ctx.fareCents));
  const ref = code ? await findPromoRef(code) : null;
  if (!ref) throw new Error('INVALID_ARGUMENT: PROMO_NOT_FOUND: Promo code not found.');
  const completed = await passengerCompletedTrips(ctx.passengerUid);
  const usageRef = usageRefFor(ref.id, ctx.passengerUid);
  const redemptionRef = db.collection(PROMO_REDEMPTIONS_COL).doc(ctx.tripId);
  const nowMs = ctx.nowMs ?? Date.now();

  return db.runTransaction(async (tx) => {
    const [promoSnap, usageSnap, redemptionSnap] = await Promise.all([tx.get(ref), tx.get(usageRef), tx.get(redemptionRef)]);
    if (redemptionSnap.exists && redemptionSnap.data()!.status === 'HELD') {
      return redemptionSnap.data()!.evaluation as PromoCodeEvaluation;
    }
    const def = definitionOf(promoSnap);
    const evaluation = evaluatePromoCode(def, {
      fareCents: fare,
      nowMs,
      categoryId: ctx.categoryId,
      rideProduct: ctx.rideProduct,
      pickup: ctx.pickup,
      passengerCompletedTrips: completed,
      passengerUses: usesOf(usageSnap.data()),
    });
    if (!evaluation.eligible) {
      throw new Error(`INVALID_ARGUMENT: PROMO_${evaluation.reasonCode}: ${evaluation.reason}`);
    }
    const usage = usageSnap.data() || {};
    tx.set(ref, { reservedCount: Math.max(0, Number(def.reservedCount || 0)) + 1, updatedAt: nowMs }, { merge: true });
    tx.set(
      usageRef,
      {
        promotionId: ref.id,
        passengerUid: ctx.passengerUid,
        held: Math.max(0, Number(usage.held || 0)) + 1,
        consumed: Math.max(0, Number(usage.consumed || 0)),
        updatedAt: nowMs,
      },
      { merge: true }
    );
    tx.set(redemptionRef, {
      tripId: ctx.tripId,
      promotionId: ref.id,
      code,
      passengerUid: ctx.passengerUid,
      status: 'HELD' as PromoRedemptionStatus,
      evaluation,
      discountCents: evaluation.discountCents,
      fundingSource: evaluation.fundingSource,
      sponsorId: evaluation.sponsorId,
      sponsorName: evaluation.sponsorName,
      history: [{ at: nowMs, action: 'RESERVED', fareCents: fare, discountCents: evaluation.discountCents }],
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return evaluation;
  });
}

export interface HeldPromoRead {
  redemptionRef: FirebaseFirestore.DocumentReference;
  redemption: FirebaseFirestore.DocumentData | null;
  promoRef: FirebaseFirestore.DocumentReference | null;
  promo: PromoCodeDefinition | null;
  usageRef: FirebaseFirestore.DocumentReference | null;
  usage: FirebaseFirestore.DocumentData | null;
}

/** Transaction read phase for re-pricing a held code (Firestore requires all reads before writes). */
export async function readHeldPromoInTx(tx: FirebaseFirestore.Transaction, tripId: string): Promise<HeldPromoRead> {
  const redemptionRef = db.collection(PROMO_REDEMPTIONS_COL).doc(tripId);
  const snap = await tx.get(redemptionRef);
  const redemption = snap.exists && snap.data()!.status === 'HELD' ? snap.data()! : null;
  if (!redemption) return { redemptionRef, redemption: null, promoRef: null, promo: null, usageRef: null, usage: null };
  const promoRef = db.collection(PROMO_DEFINITIONS_COL).doc(String(redemption.promotionId));
  const usageRef = usageRefFor(String(redemption.promotionId), String(redemption.passengerUid));
  const [promoSnap, usageSnap] = await Promise.all([tx.get(promoRef), tx.get(usageRef)]);
  return {
    redemptionRef,
    redemption,
    promoRef,
    promo: promoSnap.exists ? definitionOf(promoSnap) : null,
    usageRef,
    usage: usageSnap.data() ?? null,
  };
}

/**
 * Transaction write phase: recompute a held code's discount for a new agreed fare.
 * Below the promotion's minimum fare the reservation is released (discount 0).
 */
export function applyHeldPromoRepriceInTx(
  tx: FirebaseFirestore.Transaction,
  read: HeldPromoRead,
  newFareCents: number,
  reason: string,
  nowMs = Date.now()
): { discountCents: number; released: boolean } | null {
  if (!read.redemption || !read.promo) return null;
  const minFare = Number(read.promo.minFareCents || 0);
  if (minFare > 0 && newFareCents < minFare) {
    releaseHeldInTx(tx, read, `FARE_BELOW_MINIMUM: ${reason}`, nowMs);
    return { discountCents: 0, released: true };
  }
  const discountCents = promoDiscountCents(read.promo, newFareCents);
  const evaluation = {
    ...(read.redemption.evaluation as PromoCodeEvaluation),
    originalFareCents: newFareCents,
    discountCents,
    payableCents: newFareCents - discountCents,
  };
  tx.set(
    read.redemptionRef,
    {
      evaluation,
      discountCents,
      history: [...(read.redemption.history || []), { at: nowMs, action: 'REPRICED', reason, fareCents: newFareCents, discountCents }],
      updatedAt: nowMs,
    },
    { merge: true }
  );
  return { discountCents, released: false };
}

function releaseHeldInTx(tx: FirebaseFirestore.Transaction, read: HeldPromoRead, reason: string, nowMs: number): void {
  if (!read.redemption) return;
  if (read.promoRef && read.promo) {
    tx.set(read.promoRef, { reservedCount: Math.max(0, Number(read.promo.reservedCount || 0) - 1), updatedAt: nowMs }, { merge: true });
  }
  if (read.usageRef) {
    tx.set(read.usageRef, { held: Math.max(0, Number(read.usage?.held || 0) - 1), updatedAt: nowMs }, { merge: true });
  }
  tx.set(
    read.redemptionRef,
    {
      status: 'RELEASED' as PromoRedemptionStatus,
      releasedAt: nowMs,
      releaseReason: reason,
      history: [...(read.redemption.history || []), { at: nowMs, action: 'RELEASED', reason }],
      updatedAt: nowMs,
    },
    { merge: true }
  );
}

/** Booking failed or cancelled before completion: the redemption goes back to the pool. Idempotent. */
export async function releasePromoCodeReservation(tripId: string, reason: string): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const read = await readHeldPromoInTx(tx, tripId);
    if (!read.redemption) return false;
    releaseHeldInTx(tx, read, reason, Date.now());
    return true;
  });
}

/** Trip completed: the redemption is used and the funder's liability recorded. Idempotent. */
export async function consumePromoCodeReservation(tripId: string, appliedDiscountCents: number): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const read = await readHeldPromoInTx(tx, tripId);
    if (!read.redemption || !read.promoRef || !read.promo) return false;
    const nowMs = Date.now();
    const sponsor = read.redemption.fundingSource === 'SPONSOR';
    tx.set(
      read.promoRef,
      {
        reservedCount: Math.max(0, Number(read.promo.reservedCount || 0) - 1),
        redeemedCount: Math.max(0, Number(read.promo.redeemedCount || 0)) + 1,
        totalDiscountCents: Math.max(0, Number((read.promo as any).totalDiscountCents || 0)) + appliedDiscountCents,
        ...(sponsor
          ? { sponsorLiabilityCents: Math.max(0, Number((read.promo as any).sponsorLiabilityCents || 0)) + appliedDiscountCents }
          : {}),
        updatedAt: nowMs,
      },
      { merge: true }
    );
    if (read.usageRef) {
      tx.set(
        read.usageRef,
        {
          held: Math.max(0, Number(read.usage?.held || 0) - 1),
          consumed: Math.max(0, Number(read.usage?.consumed || 0)) + 1,
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }
    tx.set(
      read.redemptionRef,
      {
        status: 'CONSUMED' as PromoRedemptionStatus,
        consumedAt: nowMs,
        appliedDiscountCents,
        history: [...(read.redemption.history || []), { at: nowMs, action: 'CONSUMED', discountCents: appliedDiscountCents }],
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return true;
  });
}

/** Completed trip refunded: records the reversed discount. Usage is not returned. */
export async function reversePromoCodeRedemption(tripId: string, refundId: string, promoReversalCents: number): Promise<boolean> {
  const ref = db.collection(PROMO_REDEMPTIONS_COL).doc(tripId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const r = snap.data()!;
    if (r.status !== 'CONSUMED' && r.status !== 'REVERSED') return false;
    const reversals: Array<{ refundId: string }> = Array.isArray(r.reversals) ? r.reversals : [];
    if (reversals.some((x) => x.refundId === refundId)) return false;
    const nowMs = Date.now();
    const reversedCents = Math.max(0, Number(r.reversedDiscountCents || 0)) + promoReversalCents;
    tx.set(
      ref,
      {
        status: reversedCents >= Number(r.appliedDiscountCents || 0) ? 'REVERSED' : r.status,
        reversedDiscountCents: reversedCents,
        reversals: [...reversals, { refundId, promoReversalCents, at: nowMs }],
        history: [...(r.history || []), { at: nowMs, action: 'REVERSED', refundId, promoReversalCents }],
        updatedAt: nowMs,
      },
      { merge: true }
    );
    tx.set(
      db.collection(PROMO_DEFINITIONS_COL).doc(String(r.promotionId)),
      {
        reversedDiscountCents: FieldValue.increment(promoReversalCents),
        ...(r.fundingSource === 'SPONSOR' ? { sponsorLiabilityCents: FieldValue.increment(-promoReversalCents) } : {}),
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return true;
  });
}
