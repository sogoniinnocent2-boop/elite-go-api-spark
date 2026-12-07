import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import type { CommissionRateType } from './commissionService';
import type { TripFinancials } from './pricing/tripFinancials';

/** Founder-only. Drivers do not read this collection; their own ledger remains on driverTransactions. */
export const COMPANY_TRIP_FINANCIALS = 'company_trip_financials';

/** Fields that must not remain on a trip document staff, passengers, or other drivers can read. */
export const TRIP_COMPANY_LEAK_FIELDS = [
  'commissionRateType',
  'commissionRatePercent',
  'commissionRuleId',
  'commissionEstimateCents',
  'driverNetEstimateCents',
  'commissionAmountCents',
  'driverNetCents',
] as const;

export function tripCompanyFieldDeletes(): Record<string, FirebaseFirestore.FieldValue> {
  const patch: Record<string, FirebaseFirestore.FieldValue> = {};
  for (const key of TRIP_COMPANY_LEAK_FIELDS) patch[key] = FieldValue.delete();
  return patch;
}

export function readFinalCommissionCents(data: FirebaseFirestore.DocumentData | undefined): number | null {
  if (!data) return null;
  if (typeof data.commissionAmountCents === 'number') return data.commissionAmountCents;
  const receipt = data.receipt;
  if (receipt && typeof receipt === 'object' && typeof receipt.commissionAmountCents === 'number') {
    return receipt.commissionAmountCents;
  }
  return null;
}

export function sumFinalCommission(
  rows: Array<{ commissionAmountCents?: number | null }>
): number {
  return rows.reduce((sum, row) => {
    const cents = row.commissionAmountCents;
    return sum + (typeof cents === 'number' ? cents : 0);
  }, 0);
}

/** Copy company figures off a trip. Returns null when the trip has no company figure to preserve. */
export function companyRecordFromTrip(
  tripId: string,
  data: FirebaseFirestore.DocumentData
): Record<string, unknown> | null {
  const receipt = data.receipt && typeof data.receipt === 'object' ? data.receipt : {};
  const finalCommission = readFinalCommissionCents(data);
  const estimate = typeof data.commissionEstimateCents === 'number' ? data.commissionEstimateCents : null;
  const rate =
    typeof data.commissionRatePercent === 'number'
      ? data.commissionRatePercent
      : typeof receipt.commissionRatePercent === 'number'
        ? receipt.commissionRatePercent
        : null;
  const platformZar = typeof data.platformCommissionZar === 'number' ? data.platformCommissionZar : null;
  const driverNetZar = typeof data.driverNetZar === 'number' ? data.driverNetZar : null;
  if (
    finalCommission == null &&
    estimate == null &&
    rate == null &&
    platformZar == null &&
    driverNetZar == null
  ) {
    return null;
  }

  const commissionAmountCents =
    finalCommission != null
      ? finalCommission
      : platformZar != null
        ? Math.round(platformZar * 100)
        : null;
  const settled = data.electronicSettlementStatus === 'CONFIRMED';
  const gross =
    typeof data.finalFareCents === 'number'
      ? data.finalFareCents
      : typeof receipt.finalFareCents === 'number'
        ? receipt.finalFareCents
        : typeof data.fareEstimateCents === 'number'
          ? data.fareEstimateCents
          : null;

  return {
    tripId,
    driverUid: typeof data.driverUid === 'string' ? data.driverUid : null,
    phase: commissionAmountCents != null && (data.status === 'COMPLETED' || platformZar != null) ? 'FINAL' : 'QUOTED',
    commissionRateType: data.commissionRateType || receipt.commissionRateType || 'STANDARD',
    commissionRatePercent: rate ?? 0,
    commissionRuleId: data.commissionRuleId ?? null,
    commissionEstimateCents: estimate,
    driverNetEstimateCents: typeof data.driverNetEstimateCents === 'number' ? data.driverNetEstimateCents : null,
    grossFareCents: gross,
    commissionAmountCents,
    driverNetCents:
      typeof data.driverNetCents === 'number'
        ? data.driverNetCents
        : typeof receipt.driverNetCents === 'number'
          ? receipt.driverNetCents
          : typeof data.driverNetZar === 'number'
            ? Math.round(data.driverNetZar * 100)
            : null,
    tipsCents: typeof data.tipsCents === 'number' ? data.tipsCents : typeof data.tipCents === 'number' ? data.tipCents : 0,
    paymentMethod: data.paymentMethod ?? null,
    paymentStatus: data.paymentStatus ?? null,
    revenueStatus: settled && commissionAmountCents != null ? 'RECONCILED' : 'NOT_RECONCILED',
    reconciledRevenueCents: settled && commissionAmountCents != null ? commissionAmountCents : 0,
    completedAt: typeof data.completedAt === 'number' ? data.completedAt : null,
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
    updatedAt: Date.now(),
    source: 'MIGRATION',
  };
}

export function receiptWithoutCompanyFields(receipt: unknown): Record<string, unknown> | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const next = { ...(receipt as Record<string, unknown>) };
  delete next.commissionAmountCents;
  delete next.driverNetCents;
  delete next.commissionRatePercent;
  delete next.commissionRateType;
  return next;
}

export async function saveTripQuote(input: {
  tripId: string;
  rateType: CommissionRateType | string;
  ratePercent: number;
  ruleId: string | null;
  estimateCents: number;
  driverNetEstimateCents: number;
  fareEstimateCents: number;
  paymentMethod: string;
  paymentStatus: string;
  now: number;
}): Promise<void> {
  await db.collection(COMPANY_TRIP_FINANCIALS).doc(input.tripId).set(
    {
      tripId: input.tripId,
      driverUid: null,
      phase: 'QUOTED',
      commissionRateType: input.rateType,
      commissionRatePercent: input.ratePercent,
      commissionRuleId: input.ruleId,
      commissionEstimateCents: input.estimateCents,
      driverNetEstimateCents: input.driverNetEstimateCents,
      grossFareCents: input.fareEstimateCents,
      commissionAmountCents: null,
      driverNetCents: null,
      tipsCents: 0,
      paymentMethod: input.paymentMethod,
      paymentStatus: input.paymentStatus,
      revenueStatus: 'NOT_RECONCILED',
      reconciledRevenueCents: 0,
      completedAt: null,
      createdAt: input.now,
      updatedAt: input.now,
      source: 'TRIP_CREATE',
    },
    { merge: true }
  );
}

export async function getLockedCommissionRate(
  tripId: string
): Promise<{ rateType: CommissionRateType; ratePercent: number } | null> {
  const snap = await db.collection(COMPANY_TRIP_FINANCIALS).doc(tripId).get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  if (typeof data.commissionRatePercent !== 'number') return null;
  const rateType = data.commissionRateType === 'HIGH_DEMAND' ? 'HIGH_DEMAND' : 'STANDARD';
  return { rateType, ratePercent: data.commissionRatePercent };
}

/** Founder-only, append-only money lines per trip (fare, payment, promotion funding, commission, driver net, refunds). */
export const PLATFORM_FINANCIAL_LEDGER = 'platform_financial_ledger';

export function finalCompanyFinancialPayload(input: {
  tripId: string;
  driverUid: string;
  grossFareCents: number;
  commissionAmountCents: number;
  driverNetCents: number;
  rateType: string;
  ratePercent: number;
  paymentMethod: string;
  tipsCents: number;
  now: number;
  settlement?: TripFinancials;
}): Record<string, unknown> {
  const s = input.settlement;
  return {
    ...(s
      ? {
          settlement: s,
          agreedFareCents: s.agreedFareCents,
          waitingChargesCents: s.waitingChargesCents,
          passengerPayableCents: s.passengerPayableCents,
          promoDiscountCents: s.promoDiscountCents,
          promoFunder: s.promoFunder,
          promoFundingSource: s.promoFundingSource,
          promoSponsorId: s.promoSponsorId,
          sponsorLiabilityCents: s.sponsorLiabilityCents,
          platformPromoCostCents: s.platformPromoCostCents,
          tokenPaymentFeeCents: s.tokenPaymentFeeCents,
          platformNetRevenueCents: s.platformNetRevenueCents,
        }
      : {}),
    tripId: input.tripId,
    driverUid: input.driverUid,
    phase: 'FINAL',
    commissionRateType: input.rateType,
    commissionRatePercent: input.ratePercent,
    grossFareCents: input.grossFareCents,
    commissionAmountCents: input.commissionAmountCents,
    driverNetCents: input.driverNetCents,
    tipsCents: input.tipsCents,
    paymentMethod: input.paymentMethod,
    paymentStatus: 'UNPAID',
    revenueStatus: 'NOT_RECONCILED',
    reconciledRevenueCents: 0,
    completedAt: input.now,
    updatedAt: input.now,
    source: 'TRIP_COMPLETE',
  };
}

/** Company revenue is commission only after a provider settlement. Cash stays unreconciled. */
export async function markCompanyRevenueReconciled(tripId: string): Promise<void> {
  const ref = db.collection(COMPANY_TRIP_FINANCIALS).doc(tripId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (typeof data.commissionAmountCents !== 'number') return;
  if (data.revenueStatus === 'RECONCILED') return;
  await ref.set(
    {
      revenueStatus: 'RECONCILED',
      reconciledRevenueCents: data.commissionAmountCents,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
}

export async function saveEliteRideCompanyFinancial(input: {
  bookingId: string;
  driverUid: string;
  grossFareCents: number;
  commissionAmountCents: number;
  driverNetCents: number;
  paymentMethod: string;
  paymentStatus: string;
  now: number;
}): Promise<void> {
  const tripId = `elite-rides-${input.bookingId}`;
  await db.collection(COMPANY_TRIP_FINANCIALS).doc(tripId).set(
    {
      tripId,
      driverUid: input.driverUid,
      phase: 'FINAL',
      commissionRateType: 'ELITE_RIDES_15PCT',
      commissionRatePercent: 15,
      grossFareCents: input.grossFareCents,
      commissionAmountCents: input.commissionAmountCents,
      driverNetCents: input.driverNetCents,
      tipsCents: 0,
      paymentMethod: input.paymentMethod,
      paymentStatus: input.paymentStatus,
      revenueStatus: 'NOT_RECONCILED',
      reconciledRevenueCents: 0,
      completedAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
      source: 'ELITE_RIDES',
    },
    { merge: true }
  );
}

export async function hydrateOfferCommission(
  offers: Array<{ tripId: string; commissionRatePercent: number | null }>
): Promise<void> {
  if (offers.length === 0) return;
  const refs = offers.map((offer) => db.collection(COMPANY_TRIP_FINANCIALS).doc(offer.tripId));
  const snaps = await db.getAll(...refs);
  const byId = new Map(snaps.map((snap) => [snap.id, snap.data()]));
  for (const offer of offers) {
    const row = byId.get(offer.tripId);
    if (row && typeof row.commissionRatePercent === 'number') {
      offer.commissionRatePercent = row.commissionRatePercent;
    }
  }
}

export async function driverFiguresForTrips(
  driverUid: string,
  tripIds: string[]
): Promise<Map<string, { commissionAmountCents: number | null; driverNetCents: number | null }>> {
  const out = new Map<string, { commissionAmountCents: number | null; driverNetCents: number | null }>();
  if (tripIds.length === 0) return out;
  const refs = tripIds.map((id) => db.collection(COMPANY_TRIP_FINANCIALS).doc(id));
  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    const data = snap.data();
    if (!data || data.driverUid !== driverUid) continue;
    out.set(snap.id, {
      commissionAmountCents: typeof data.commissionAmountCents === 'number' ? data.commissionAmountCents : null,
      driverNetCents: typeof data.driverNetCents === 'number' ? data.driverNetCents : null,
    });
  }
  return out;
}
