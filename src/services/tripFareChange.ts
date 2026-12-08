/**
 * Every change to a trip's agreed fare (offer increase, lowered offer, approved trip edit) goes through
 * here, inside the caller's Firestore transaction, so the trip, the promotion reservation and the
 * founder-only commission record always move together. History is append-only.
 */
import { db } from '../config/firebase';
import { COMPANY_TRIP_FINANCIALS } from './companyTripFinancials';
import {
  applyHeldGrowthPromoRepriceInTx,
  readHeldGrowthPromoInTx,
  type HeldGrowthPromoRead,
} from './growth/growthProgramService';
import type { GrowthProgramConfig } from './growth/growthPolicy';
import { applyHeldPromoRepriceInTx, readHeldPromoInTx, type HeldPromoRead } from './promoCodeService';
import { computeTripFinancials, ridePaymentMethodOf } from './pricing/tripFinancials';

export type FareChangeKind = 'OFFER_INCREASE' | 'OFFER_PROPOSAL' | 'TRIP_EDIT';

export interface FareChangeDeps {
  companyRef: FirebaseFirestore.DocumentReference;
  company: FirebaseFirestore.DocumentData | null;
  promoCode: HeldPromoRead;
  growth: HeldGrowthPromoRead;
}

export async function readFareChangeDepsInTx(tx: FirebaseFirestore.Transaction, tripId: string): Promise<FareChangeDeps> {
  const companyRef = db.collection(COMPANY_TRIP_FINANCIALS).doc(tripId);
  const [companySnap, promoCode, growth] = await Promise.all([
    tx.get(companyRef),
    readHeldPromoInTx(tx, tripId),
    readHeldGrowthPromoInTx(tx, tripId),
  ]);
  return { companyRef, company: companySnap.exists ? companySnap.data()! : null, promoCode, growth };
}

function lockedRate(company: FirebaseFirestore.DocumentData | null): { ratePercent: number; rateType: string } {
  return {
    ratePercent: typeof company?.commissionRatePercent === 'number' ? company.commissionRatePercent : 10,
    rateType: company?.commissionRateType === 'HIGH_DEMAND' ? 'HIGH_DEMAND' : 'STANDARD',
  };
}

/** Passenger-visible money fields for an agreed fare (no commission figures). */
export function agreedFareFields(trip: Record<string, any>, fareCents: number, discountCents: number): Record<string, unknown> {
  return {
    fareEstimate: fareCents / 100,
    fareEstimateCents: fareCents,
    originalFareCents: fareCents,
    promoDiscountCents: discountCents,
    passengerPayableCents: fareCents - discountCents,
    ...(trip.rideProduct === 'SHARE' ? { shareFareEstimateZar: fareCents / 100 } : {}),
  };
}

/**
 * Write phase. Recomputes the promotion for the new fare, the commission estimate from the rate locked
 * at booking (never chosen by a client), and returns the trip fields for the caller to merge.
 */
export function applyAgreedFareChangeInTx(
  tx: FirebaseFirestore.Transaction,
  deps: FareChangeDeps,
  args: {
    tripId: string;
    trip: Record<string, any>;
    newFareCents: number;
    kind: FareChangeKind;
    actorUid: string;
    reason: string;
    growthConfig: GrowthProgramConfig;
    offerVersion: number;
    nowMs: number;
    reference?: Record<string, unknown>;
  }
): Record<string, unknown> {
  const { trip, newFareCents, nowMs } = args;
  if (!Number.isInteger(newFareCents) || newFareCents <= 0) {
    throw new Error('INVALID_ARGUMENT: The new fare must be a positive whole number of cents.');
  }
  const previousFareCents = Number(trip.fareEstimateCents) || 0;
  const previousDiscountCents = Number(trip.promoDiscountCents) || 0;

  const code = applyHeldPromoRepriceInTx(tx, deps.promoCode, newFareCents, args.kind, nowMs);
  const growth = code ? null : applyHeldGrowthPromoRepriceInTx(tx, deps.growth, newFareCents, args.growthConfig, nowMs);
  const discountCents = code ? code.discountCents : growth ? growth.discountCents : 0;

  const { ratePercent, rateType } = lockedRate(deps.company);
  const f = computeTripFinancials({
    agreedFareCents: newFareCents,
    promoDiscountCents: discountCents,
    promoFundingSource: trip.promoFundingSource ?? null,
    promoSponsorId: trip.promoSponsorId ?? null,
    commissionRatePercent: ratePercent,
    commissionRateType: rateType,
    paymentMethod: ridePaymentMethodOf(trip),
  });

  const change = {
    kind: args.kind,
    actorUid: args.actorUid,
    reason: args.reason,
    at: nowMs,
    offerVersion: args.offerVersion,
    before: { fareCents: previousFareCents, promoDiscountCents: previousDiscountCents, passengerPayableCents: previousFareCents - previousDiscountCents },
    after: { fareCents: newFareCents, promoDiscountCents: f.promoDiscountCents, passengerPayableCents: f.passengerPayableCents },
    promoReleased: code?.released === true,
    ...(args.reference ? { reference: args.reference } : {}),
  };

  tx.set(
    deps.companyRef,
    {
      tripId: args.tripId,
      grossFareCents: f.grossFareCents,
      commissionEstimateCents: f.commissionCents,
      driverNetEstimateCents: f.driverNetCents,
      passengerPayableEstimateCents: f.passengerPayableCents,
      promoDiscountEstimateCents: f.promoDiscountCents,
      offerVersion: args.offerVersion,
      // An approved edit after acceptance is an explicit amendment of the accepted amounts.
      ...(args.kind === 'TRIP_EDIT' && trip.acceptedFinancialSnapshot
        ? {
            acceptedFareCents: newFareCents,
            acceptedCommissionEstimateCents: f.commissionCents,
            acceptedDriverNetEstimateCents: f.driverNetCents,
            acceptedAmendedAt: nowMs,
          }
        : {}),
      updatedAt: nowMs,
    },
    { merge: true }
  );
  tx.set(deps.companyRef.collection('history').doc(), {
    ...change,
    commissionRatePercent: ratePercent,
    commissionRateType: rateType,
    commissionEstimateCents: f.commissionCents,
    driverNetEstimateCents: f.driverNetCents,
  });
  tx.set(db.collection('trips').doc(args.tripId).collection('revisions').doc(), { type: args.kind, ...change });

  return {
    ...agreedFareFields(trip, newFareCents, f.promoDiscountCents),
    ...(code?.released ? { promoKind: null, promoCode: null, promoName: null, promoFundingSource: null, promoSponsorId: null } : {}),
    offerVersion: args.offerVersion,
    lastFareChange: change,
    updatedAt: nowMs,
  };
}

/**
 * At acceptance the agreed amounts are frozen: the driver accepted exactly this fare, and the commission
 * estimate is recomputed from it so it can never come from an older amount.
 */
export function lockAcceptedFinancialsInTx(
  tx: FirebaseFirestore.Transaction,
  args: { tripId: string; trip: Record<string, any>; company: FirebaseFirestore.DocumentData | null; driverUid: string; nowMs: number }
): Record<string, unknown> {
  const fareCents = Number(args.trip.fareEstimateCents) || 0;
  const discountCents = Math.min(fareCents, Number(args.trip.promoDiscountCents) || 0);
  const { ratePercent, rateType } = lockedRate(args.company);
  const f = computeTripFinancials({
    agreedFareCents: fareCents,
    promoDiscountCents: discountCents,
    promoFundingSource: args.trip.promoFundingSource ?? null,
    promoSponsorId: args.trip.promoSponsorId ?? null,
    commissionRatePercent: ratePercent,
    commissionRateType: rateType,
    paymentMethod: ridePaymentMethodOf(args.trip),
  });
  const offerVersion = typeof args.trip.offerVersion === 'number' ? args.trip.offerVersion : 1;
  tx.set(
    db.collection(COMPANY_TRIP_FINANCIALS).doc(args.tripId),
    {
      tripId: args.tripId,
      driverUid: args.driverUid,
      grossFareCents: f.grossFareCents,
      commissionEstimateCents: f.commissionCents,
      driverNetEstimateCents: f.driverNetCents,
      acceptedFareCents: fareCents,
      acceptedCommissionEstimateCents: f.commissionCents,
      acceptedDriverNetEstimateCents: f.driverNetCents,
      acceptedOfferVersion: offerVersion,
      acceptedAt: args.nowMs,
      updatedAt: args.nowMs,
    },
    { merge: true }
  );
  return {
    acceptedFinancialSnapshot: {
      agreedFareCents: fareCents,
      promoDiscountCents: f.promoDiscountCents,
      passengerPayableCents: f.passengerPayableCents,
      offerVersion,
      lockedAt: args.nowMs,
    },
  };
}
