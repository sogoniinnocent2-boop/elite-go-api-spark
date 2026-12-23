/**
 * One place that turns stored trip payment fields into what passengers, drivers and admins are shown.
 * It never calculates money — amounts come from the trip financial snapshot. It only decides the
 * payment rail and whether the payment is confirmed by an authoritative record.
 */
import { LIVE_CHARGING_ENABLED } from '../../platform/liveGates';
import { ridePaymentMethodOf } from '../pricing/tripFinancials';

export type PaymentRail = 'CASH' | 'CARD' | 'PAYSHAP' | 'ELITE_PAY';

export type PaymentConfirmationState =
  | 'CASH_COLLECTED'
  | 'CASH_DUE'
  | 'CONFIRMED'
  | 'PENDING'
  | 'FAILED'
  | 'SHORTFALL'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED';

export interface PaymentConfirmation {
  state: PaymentConfirmationState;
  /** True when the money behind the confirmation is test/sandbox value, not live settlement. */
  sandbox: boolean;
  label: string;
}

const RAIL_LABEL: Record<PaymentRail, string> = {
  CASH: 'Cash',
  CARD: 'Card',
  PAYSHAP: 'PayShap',
  ELITE_PAY: 'Elite Pay',
};

/** Statuses written only after a provider verification, a wallet capture or a refund. */
const PROVIDER_PAID = new Set(['PAID', 'CAPTURED', 'SANDBOX_CAPTURED', 'PAYSTACK_TEST_SUCCESS']);
const REFUNDED = new Set(['REFUNDED', 'SANDBOX_REFUNDED']);
const PARTIALLY_REFUNDED = new Set(['PARTIALLY_REFUNDED', 'SANDBOX_PARTIALLY_REFUNDED']);
const FAILED = new Set(['FAILED', 'PAYMENT_FAILED', 'ABANDONED']);

export function paymentRailOf(trip: { paymentMethod?: unknown; paymentProvider?: unknown }): PaymentRail {
  const m = ridePaymentMethodOf(trip);
  return m === 'TOKENS' ? 'ELITE_PAY' : m;
}

export function paymentRailLabel(rail: PaymentRail): string {
  return RAIL_LABEL[rail];
}

export function paymentConfirmationOf(trip: Record<string, any>): PaymentConfirmation {
  const rail = paymentRailOf(trip);
  const status = String(trip.paymentStatus ?? '').toUpperCase();
  const completed = trip.status === 'COMPLETED';

  if (REFUNDED.has(status)) return { state: 'REFUNDED', sandbox: !LIVE_CHARGING_ENABLED, label: 'Refunded' };
  if (PARTIALLY_REFUNDED.has(status)) {
    return { state: 'PARTIALLY_REFUNDED', sandbox: !LIVE_CHARGING_ENABLED, label: 'Partially refunded' };
  }

  if (rail === 'CASH') {
    // COMPLETED alone is not cash collection — driver must confirm CASH_COLLECTED.
    if (status === 'CASH_COLLECTED' || trip.cashCollectedAt != null) {
      return { state: 'CASH_COLLECTED', sandbox: false, label: 'Cash collected by the driver' };
    }
    return {
      state: 'CASH_DUE',
      sandbox: false,
      label: completed
        ? 'Trip completed — cash collection not yet confirmed by the driver'
        : 'Pay the driver in cash at drop-off',
    };
  }

  if (rail === 'ELITE_PAY') {
    if (status === 'TOKEN_SHORTFALL') {
      return { state: 'SHORTFALL', sandbox: !LIVE_CHARGING_ENABLED, label: 'Elite Pay balance did not cover the full fare' };
    }
    if (status === 'PAID') {
      return { state: 'CONFIRMED', sandbox: !LIVE_CHARGING_ENABLED, label: 'Paid with Elite Pay' };
    }
    return { state: 'PENDING', sandbox: !LIVE_CHARGING_ENABLED, label: 'Elite Pay tokens reserved for this ride' };
  }

  const sandbox = status.includes('SANDBOX') || status === 'PAYSTACK_TEST_SUCCESS' || trip.paymentSandbox === true || !LIVE_CHARGING_ENABLED;
  if (PROVIDER_PAID.has(status)) {
    return { state: 'CONFIRMED', sandbox, label: sandbox ? `${RAIL_LABEL[rail]} payment verified (test mode)` : `${RAIL_LABEL[rail]} payment verified` };
  }
  if (FAILED.has(status)) return { state: 'FAILED', sandbox, label: `${RAIL_LABEL[rail]} payment failed` };
  return { state: 'PENDING', sandbox, label: `Awaiting verified ${RAIL_LABEL[rail]} payment` };
}

export type ReceiptKind = 'UNPAID' | 'SANDBOX_PAID' | 'PAID';

/**
 * Whether a trip receipt may be presented as paid. Cash needs the driver's collection confirmation
 * (COMPLETED alone never counts); every other rail needs a provider, wallet or refund status.
 */
export function receiptKindOf(trip: Record<string, any>): ReceiptKind {
  const status = String(trip.paymentStatus ?? '').toUpperCase();
  const cashCollected = paymentConfirmationOf(trip).state === 'CASH_COLLECTED';
  const statusConfirmed = PROVIDER_PAID.has(status) || REFUNDED.has(status) || PARTIALLY_REFUNDED.has(status);
  if (!cashCollected && !statusConfirmed) return 'UNPAID';
  const sandbox =
    status.includes('SANDBOX') ||
    status === 'PAYSTACK_TEST_SUCCESS' ||
    trip.paymentSandbox === true ||
    // Elite Pay tokens are bought with Paystack test cards until live charging is authorised.
    (paymentRailOf(trip) === 'ELITE_PAY' && !LIVE_CHARGING_ENABLED);
  return sandbox ? 'SANDBOX_PAID' : 'PAID';
}

export function isPaymentConfirmed(c: PaymentConfirmation): boolean {
  return c.state === 'CONFIRMED' || c.state === 'CASH_COLLECTED' || c.state === 'REFUNDED' || c.state === 'PARTIALLY_REFUNDED';
}
