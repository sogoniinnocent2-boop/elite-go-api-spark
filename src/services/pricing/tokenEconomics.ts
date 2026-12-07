/**
 * Elite Go — M11 token payment economics (pure, integer cents, no I/O).
 *
 * Proposed model (subject to business-owner confirmation before live use):
 *  - 1 Elite Token = R2.50, bought with a debit/credit card. No fee at purchase.
 *  - A token-paid ride carries one R0.50 token payment fee per completed ride (not per token).
 *  - Ride commission (10% normal / 15% high demand) applies to every payment method.
 *  - Token fee and ride commission are separate revenue lines and are never combined.
 *  - Drivers are always paid in ZAR; drivers never hold tokens.
 *
 * Token balances are stored as ZAR cents of token value so a fare is never rounded to a whole token.
 */

export const TOKEN_VALUE_CENTS = 250;
export const TOKEN_PAYMENT_FEE_CENTS = 50;
export const MAX_TOKENS_PER_PURCHASE = 2000;

export type RidePaymentMethod = 'CASH' | 'CARD' | 'PAYSHAP' | 'TOKENS';

export const FINANCIAL_LEDGER_CATEGORIES = [
  'TOKEN_PURCHASE',
  'TOKEN_WALLET_CREDIT',
  'TOKEN_RIDE_DEBIT',
  'TOKEN_PAYMENT_FEE',
  'RIDE_COMMISSION',
  'DRIVER_NET_EARNINGS',
  'CARD_PAYMENT',
  'CASH_COLLECTION',
  'PAYSHAP_PAYMENT',
  'REFUND',
  'DRIVER_PAYOUT',
  'TRIP_FARE',
  'PROMOTION_DISCOUNT',
  'PROMOTION_SPONSOR_LIABILITY',
  'PROMOTION_PLATFORM_COST',
] as const;
export type FinancialLedgerCategory = (typeof FINANCIAL_LEDGER_CATEGORIES)[number];

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`INVALID_ARGUMENT: ${name} must be a non-negative integer, got ${value}`);
  }
}

export interface TokenPurchaseQuote {
  tokenCount: number;
  cardChargeCents: number;
  walletCreditCents: number;
  feeCents: 0;
}

export function quoteTokenPurchase(tokenCount: number): TokenPurchaseQuote {
  if (!Number.isInteger(tokenCount) || tokenCount < 1 || tokenCount > MAX_TOKENS_PER_PURCHASE) {
    throw new Error(`INVALID_ARGUMENT: tokenCount must be an integer from 1 to ${MAX_TOKENS_PER_PURCHASE}.`);
  }
  const cents = tokenCount * TOKEN_VALUE_CENTS;
  return { tokenCount, cardChargeCents: cents, walletCreditCents: cents, feeCents: 0 };
}

/** Token amount for display only (e.g. 2050 cents → "8.20"). Never used in calculations. */
export function centsToTokenDisplay(cents: number): string {
  assertNonNegativeInt('cents', cents);
  return (cents / TOKEN_VALUE_CENTS).toFixed(2);
}

/**
 * Driver share rounded half-up; commission is the remainder.
 * A half cent therefore always goes to the driver (R19.50 at 15% → driver R16.58, commission R2.92).
 */
export function splitCommission(baseCents: number, ratePercent: number): { commissionCents: number; driverNetCents: number } {
  assertNonNegativeInt('baseCents', baseCents);
  if (!Number.isInteger(ratePercent) || ratePercent < 0 || ratePercent > 100) {
    throw new Error(`INVALID_ARGUMENT: ratePercent must be an integer 0-100, got ${ratePercent}`);
  }
  const driverNetCents = Math.floor((baseCents * (100 - ratePercent) + 50) / 100);
  return { commissionCents: baseCents - driverNetCents, driverNetCents };
}

export interface RideSettlement {
  paymentMethod: RidePaymentMethod;
  grossFareCents: number;
  tokenPaymentFeeCents: number;
  commissionBaseCents: number;
  commissionRatePercent: number;
  commissionCents: number;
  driverNetCents: number;
  /** Passenger token wallet debit (fare value in cents); 0 for non-token methods. */
  tokenDebitCents: number;
}

export function settleRide(params: {
  grossFareCents: number;
  paymentMethod: RidePaymentMethod;
  commissionRatePercent: number;
  tokenPaymentFeeCents?: number;
}): RideSettlement {
  const { grossFareCents, paymentMethod, commissionRatePercent } = params;
  assertNonNegativeInt('grossFareCents', grossFareCents);
  const isToken = paymentMethod === 'TOKENS';
  const configuredFee = params.tokenPaymentFeeCents ?? TOKEN_PAYMENT_FEE_CENTS;
  assertNonNegativeInt('tokenPaymentFeeCents', configuredFee);
  const tokenPaymentFeeCents = isToken ? Math.min(configuredFee, grossFareCents) : 0;
  const commissionBaseCents = grossFareCents - tokenPaymentFeeCents;
  const { commissionCents, driverNetCents } = splitCommission(commissionBaseCents, commissionRatePercent);
  return {
    paymentMethod,
    grossFareCents,
    tokenPaymentFeeCents,
    commissionBaseCents,
    commissionRatePercent,
    commissionCents,
    driverNetCents,
    tokenDebitCents: isToken ? grossFareCents : 0,
  };
}

export function canPayWithTokens(walletBalanceCents: number, fareCents: number): boolean {
  assertNonNegativeInt('walletBalanceCents', walletBalanceCents);
  assertNonNegativeInt('fareCents', fareCents);
  return walletBalanceCents >= fareCents;
}
