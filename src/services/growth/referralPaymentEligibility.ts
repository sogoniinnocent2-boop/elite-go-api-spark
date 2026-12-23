/**
 * Authoritative referral payment eligibility.
 * A completed trip is not proof of payment. Client labels, wallet amounts,
 * and a client-supplied Boolean are ignored.
 */
import { paymentConfirmationOf, paymentRailOf } from '../payments/paymentPresentation';

const DISPUTED = new Set(['DISPUTED', 'CASH_DISPUTED', 'COLLECTION_DISPUTED', 'DISPUTE']);
const REVERSED = new Set(['REVERSED', 'CASH_REVERSED', 'COLLECTION_REVERSED']);

export type ReferralPaymentEligibility = {
  ok: boolean;
  skipReason: string;
  reason: string;
};

function upper(value: unknown): string {
  return String(value || '').trim().toUpperCase();
}

export function referralPaymentEligibility(
  trip: Record<string, any> | null | undefined,
  tripId: string
): ReferralPaymentEligibility {
  if (!trip) {
    return { ok: false, skipReason: 'TRIP_NOT_FOUND', reason: 'trip_not_found' };
  }
  const storedId = String(trip.tripId || trip.id || '').trim();
  if (storedId && storedId !== tripId) {
    return { ok: false, skipReason: 'TRIP_MISMATCH', reason: 'trip_mismatch' };
  }
  if (trip.status !== 'COMPLETED') {
    return { ok: false, skipReason: 'TRIP_NOT_COMPLETED', reason: 'trip_not_completed' };
  }

  const status = upper(trip.paymentStatus);
  const collection = upper(trip.cashCollectionStatus || trip.receipt?.cashCollectionStatus);
  if (DISPUTED.has(status) || DISPUTED.has(collection) || trip.cashDisputedAt != null) {
    return { ok: false, skipReason: 'COLLECTION_DISPUTED', reason: 'collection_disputed' };
  }
  if (
    REVERSED.has(status) ||
    REVERSED.has(collection) ||
    trip.cashReversedAt != null ||
    status.includes('REFUND')
  ) {
    return { ok: false, skipReason: 'COLLECTION_REVERSED', reason: 'collection_reversed' };
  }

  const rail = paymentRailOf(trip);
  if (rail === 'CASH' || upper(trip.tripPaymentMethod) === 'CASH' || upper(trip.paymentMethod) === 'CASH') {
    const collected = status === 'CASH_COLLECTED';
    const collectedAt = trip.cashCollectedAt;
    const collectedBy = String(trip.cashCollectedByUid || '').trim();
    const driverUid = String(trip.driverUid || '').trim();
    if (!collected || collectedAt == null || !collectedBy || !driverUid || collectedBy !== driverUid) {
      return { ok: false, skipReason: 'AWAITING_CASH_COLLECTION', reason: 'awaiting_cash_collection' };
    }
    return { ok: true, skipReason: '', reason: 'cash_collected' };
  }

  const confirmation = paymentConfirmationOf(trip);
  if (confirmation.state === 'CONFIRMED') {
    return { ok: true, skipReason: '', reason: 'payment_confirmed' };
  }
  return { ok: false, skipReason: 'PAYMENT_UNCONFIRMED', reason: 'payment_unconfirmed' };
}
