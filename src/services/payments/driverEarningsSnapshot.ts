/**
 * Driver-facing earnings for a completed ride, in ZAR only. Read from the company_trip_financials
 * snapshot written at completion — never recalculated here and never shown in tokens.
 */
import { db } from '../../config/firebase';
import { paymentConfirmationOf, paymentRailLabel, paymentRailOf, type PaymentConfirmation, type PaymentRail } from './paymentPresentation';

const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

export interface DriverTripEarnings {
  tripId: string;
  currency: 'ZAR';
  rail: PaymentRail;
  methodLabel: string;
  confirmation: PaymentConfirmation;
  /** True only when an authoritative record (cash completion, wallet capture, verified provider) backs it. */
  earningsConfirmed: boolean;
  grossFareCents: number | null;
  commissionRatePercent: number | null;
  commissionRateType: string | null;
  commissionCents: number | null;
  tokenPaymentFeeCents: number | null;
  driverNetCents: number | null;
  promoDiscountCents: number | null;
  cash: { amountToCollectCents: number | null; collectionStatus: 'COLLECTED' | 'DUE'; platformCommissionOwedCents: number | null } | null;
  completedAt: number | null;
}

export function driverEarningsFrom(tripId: string, trip: Record<string, any>, fin: Record<string, any> | null): DriverTripEarnings {
  const rail = paymentRailOf(trip);
  const confirmation = paymentConfirmationOf(trip);
  const payable = intOrNull(fin?.passengerPayableCents) ?? intOrNull(trip.receipt?.passengerPayableCents);
  const commission = intOrNull(fin?.commissionAmountCents);
  const earningsConfirmed =
    confirmation.state === 'CASH_COLLECTED' ||
    confirmation.state === 'CONFIRMED' ||
    confirmation.state === 'PARTIALLY_REFUNDED';
  return {
    tripId,
    currency: 'ZAR',
    rail,
    methodLabel: paymentRailLabel(rail),
    confirmation,
    earningsConfirmed,
    grossFareCents: intOrNull(fin?.grossFareCents),
    commissionRatePercent: intOrNull(fin?.commissionRatePercent),
    commissionRateType: typeof fin?.commissionRateType === 'string' ? fin.commissionRateType : null,
    commissionCents: commission,
    tokenPaymentFeeCents: rail === 'ELITE_PAY' ? intOrNull(fin?.tokenPaymentFeeCents) ?? 0 : 0,
    driverNetCents: intOrNull(fin?.driverNetCents),
    promoDiscountCents: intOrNull(fin?.promoDiscountCents),
    cash:
      rail === 'CASH'
        ? {
            amountToCollectCents: payable,
            collectionStatus: confirmation.state === 'CASH_COLLECTED' ? 'COLLECTED' : 'DUE',
            platformCommissionOwedCents: commission,
          }
        : null,
    completedAt: intOrNull(trip.completedAt),
  };
}

export async function getDriverTripEarnings(driverUid: string, tripId: string): Promise<DriverTripEarnings> {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('NOT_FOUND: Trip not found.'), { status: 404, code: 'TRIP_NOT_FOUND' });
  const trip = tripSnap.data()!;
  if (trip.driverUid !== driverUid) {
    throw Object.assign(new Error('PERMISSION_DENIED: Only the assigned driver can view these earnings.'), { status: 403, code: 'FORBIDDEN' });
  }
  if (trip.status !== 'COMPLETED') {
    throw Object.assign(new Error('FAILED_PRECONDITION: Earnings are available after the trip is completed.'), { status: 409, code: 'TRIP_NOT_COMPLETED' });
  }
  const fin = await db.collection('company_trip_financials').doc(tripId).get();
  const data = fin.exists ? fin.data()! : null;
  return driverEarningsFrom(tripId, trip, data && data.driverUid === driverUid ? data : null);
}

/** Batch form for trip history: one getAll over the snapshots. */
export async function driverEarningsForTrips(
  driverUid: string,
  trips: Array<{ tripId: string; trip: Record<string, any> }>
): Promise<Map<string, DriverTripEarnings>> {
  const out = new Map<string, DriverTripEarnings>();
  const completed = trips.filter((t) => t.trip.status === 'COMPLETED');
  if (completed.length === 0) return out;
  const snaps = await db.getAll(...completed.map((t) => db.collection('company_trip_financials').doc(t.tripId)));
  snaps.forEach((snap, i) => {
    const data = snap.data();
    const t = completed[i];
    out.set(t.tripId, driverEarningsFrom(t.tripId, t.trip, data && data.driverUid === driverUid ? data : null));
  });
  return out;
}
