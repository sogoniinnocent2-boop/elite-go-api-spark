/**
 * Server-authoritative Card Payment Eligibility & Zero-Balance Prevention Service.
 *
 * Honesty note (§4.5):
 * Most card networks / South African issuers / Paystack do NOT expose a universal live
 * bank-account balance read API for arbitrary consumer cards. Therefore Elite Go uses:
 *   1. Server-side payment-method validation (ownership, active state, expiry, known balance if
 *      explicitly recorded on a provider/wallet method, and prior insufficient-funds state), AND
 *   2. Provider-side authorization / pre-authorization checks via Paystack when configured.
 *
 * Raw PANs, CVVs, PINs, or private card credentials are NEVER accepted or stored in Firestore.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import {
  assertPaystackCallable,
  authorizeSavedPaystackCard,
  classifyPaystackFailure,
  newPaystackReference,
  paystackReadinessSummary,
} from '../platform/paystackProvider';

export type CardEligibilityCode =
  | 'ELIGIBLE'
  | 'INSUFFICIENT_FUNDS'
  | 'CARD_AUTHORIZATION_FAILED'
  | 'CARD_EXPIRED'
  | 'INVALID_PAYMENT_METHOD'
  | 'CARD_PAYMENT_UNAVAILABLE'
  | 'RAW_CARD_DATA_FORBIDDEN';

export interface CardEligibilityResult {
  eligible: boolean;
  code: CardEligibilityCode;
  status: number;
  message: string;
  balanceCheckMode: 'PROVIDER_AUTHORIZATION';
  canReadLiveBankBalance: false;
  paymentMethodId?: string | null;
  authorizationReference?: string | null;
  paymentStatus: string;
}

export interface SafePaymentMethodSummary {
  methodId: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  reusable: boolean;
  status: 'ACTIVE' | 'EXPIRED' | 'INSUFFICIENT_FUNDS' | 'DECLINED' | 'DISABLED';
  eligibleForCheckout: boolean;
  ineligibleReason: string | null;
}

export const CARD_MESSAGES = {
  INSUFFICIENT_FUNDS:
    'Your selected card does not have sufficient available funds for this trip. Please use another card or choose another available payment method.',
  CARD_AUTHORIZATION_FAILED:
    'We could not authorize your selected card. Please check your payment method or try another card.',
  CARD_EXPIRED:
    'Your selected card has expired. Please check your payment method or try another card.',
  INVALID_PAYMENT_METHOD:
    'The selected payment method is invalid or unavailable. Please choose another available payment method.',
  CARD_PAYMENT_UNAVAILABLE:
    'Card payment is temporarily unavailable. Please choose another available payment method.',
  RAW_CARD_DATA_FORBIDDEN:
    'Raw card numbers and CVV values must never be sent to or stored on Elite Go servers. Use the tokenized Paystack checkout flow.',
} as const;

const RAW_CARD_FIELD_PATTERNS = [
  'cardnumber',
  'card_number',
  'pan',
  'cvv',
  'cvc',
  'cvv2',
  'securitycode',
  'security_code',
  'cardpin',
  'card_pin',
];

/**
 * Reject any request body (at any reasonable nesting depth) containing raw card numbers or CVV.
 */
export function assertNoRawCardCredentials(payload: unknown): void {
  const inspect = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 4) return;
    if (Array.isArray(value)) {
      for (const item of value) inspect(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalized = k.replace(/[\s-]/g, '').toLowerCase();
      if (RAW_CARD_FIELD_PATTERNS.includes(normalized)) {
        throw Object.assign(new Error(CARD_MESSAGES.RAW_CARD_DATA_FORBIDDEN), {
          status: 400,
          code: 'RAW_CARD_DATA_FORBIDDEN',
        });
      }
      if (v && typeof v === 'object') inspect(v, depth + 1);
    }
  };
  inspect(payload, 0);
}

export function isCardExpired(expMonth: number, expYear: number, nowMs = Date.now()): boolean {
  if (!Number.isInteger(expMonth) || !Number.isInteger(expYear) || expMonth < 1 || expMonth > 12) {
    return true;
  }
  const normalizedYear = expYear < 100 ? 2000 + expYear : expYear;
  // South Africa UTC+2 calendar check so month boundaries align with local billing date.
  const zaDate = new Date(nowMs + 2 * 3600 * 1000);
  const currentYear = zaDate.getUTCFullYear();
  const currentMonth = zaDate.getUTCMonth() + 1;
  if (normalizedYear < currentYear) return true;
  if (normalizedYear === currentYear && expMonth < currentMonth) return true;
  return false;
}

function methodEligibilityStatus(
  data: FirebaseFirestore.DocumentData,
  fareCents: number,
  nowMs: number
): {
  status: SafePaymentMethodSummary['status'];
  eligible: boolean;
  code: CardEligibilityCode;
  message: string;
  httpStatus: number;
} {
  const expMonth = Number(data.expMonth || 0);
  const expYear = Number(data.expYear || 0);
  const rawStatus = String(data.status || 'ACTIVE').toUpperCase();
  const lastAuthStatus = String(data.lastAuthStatus || '').toUpperCase();
  const knownBalanceCents =
    typeof data.knownBalanceCents === 'number' && Number.isFinite(data.knownBalanceCents)
      ? Math.trunc(data.knownBalanceCents)
      : null;

  if (rawStatus === 'DISABLED' || rawStatus === 'REVOKED' || rawStatus === 'DELETED') {
    return {
      status: 'DISABLED',
      eligible: false,
      code: 'INVALID_PAYMENT_METHOD',
      message: CARD_MESSAGES.INVALID_PAYMENT_METHOD,
      httpStatus: 400,
    };
  }
  if (isCardExpired(expMonth, expYear, nowMs) || rawStatus === 'EXPIRED') {
    return {
      status: 'EXPIRED',
      eligible: false,
      code: 'CARD_EXPIRED',
      message: CARD_MESSAGES.CARD_EXPIRED,
      httpStatus: 400,
    };
  }
  if (
    knownBalanceCents === 0 ||
    (knownBalanceCents !== null && knownBalanceCents < Math.max(0, fareCents)) ||
    lastAuthStatus === 'INSUFFICIENT_FUNDS' ||
    rawStatus === 'INSUFFICIENT_FUNDS'
  ) {
    return {
      status: 'INSUFFICIENT_FUNDS',
      eligible: false,
      code: 'INSUFFICIENT_FUNDS',
      message: CARD_MESSAGES.INSUFFICIENT_FUNDS,
      httpStatus: 402,
    };
  }
  if (lastAuthStatus === 'DECLINED' || lastAuthStatus === 'FAILED' || rawStatus === 'DECLINED') {
    return {
      status: 'DECLINED',
      eligible: false,
      code: 'CARD_AUTHORIZATION_FAILED',
      message: CARD_MESSAGES.CARD_AUTHORIZATION_FAILED,
      httpStatus: 402,
    };
  }
  return {
    status: 'ACTIVE',
    eligible: true,
    code: 'ELIGIBLE',
    message: 'Payment method passed server validation.',
    httpStatus: 200,
  };
}

/**
 * List safe tokenized payment method summaries for a passenger.
 * Never returns raw PAN, CVV, authorizationCode, or internal fraud flags.
 */
export async function listPassengerPaymentMethods(
  passengerUid: string,
  fareCents = 0,
  nowMs = Date.now()
): Promise<SafePaymentMethodSummary[]> {
  const snap = await db
    .collection('users')
    .doc(passengerUid)
    .collection('paymentMethods')
    .limit(20)
    .get();

  return snap.docs.map((doc) => {
    const d = doc.data();
    const evalState = methodEligibilityStatus(d, fareCents, nowMs);
    return {
      methodId: doc.id,
      brand: String(d.brand || 'Card').slice(0, 32),
      last4: String(d.last4 || '****').replace(/\D/g, '').slice(-4).padStart(4, '*'),
      expMonth: Number(d.expMonth || 0),
      expYear: Number(d.expYear || 0),
      reusable: d.reusable !== false,
      status: evalState.status,
      eligibleForCheckout: evalState.eligible,
      ineligibleReason: evalState.eligible ? null : evalState.message,
    };
  });
}

function makeEligibilityError(result: CardEligibilityResult): Error & { status: number; code: string } {
  return Object.assign(new Error(result.message), {
    status: result.status,
    code: result.code,
    details: {
      balanceCheckMode: result.balanceCheckMode,
      canReadLiveBankBalance: result.canReadLiveBankBalance,
    },
  });
}

/**
 * Authoritative server-side card eligibility & pre-authorization check before confirming
 * a card-paid trip. Throws a structured API error on failure when `throwOnIneligible` is true.
 */
export async function validateCardEligibilityForTrip(input: {
  passengerUid: string;
  fareCents: number;
  paymentMethodId?: string | null;
  paymentAuthorizationReference?: string | null;
  idempotencyKey?: string | null;
  nowMs?: number;
  throwOnIneligible?: boolean;
}): Promise<CardEligibilityResult> {
  const nowMs = input.nowMs ?? Date.now();
  const fareCents = Math.max(0, Math.round(Number(input.fareCents) || 0));
  const methodId = input.paymentMethodId ? String(input.paymentMethodId).trim() : '';
  const authRef = input.paymentAuthorizationReference
    ? String(input.paymentAuthorizationReference).trim()
    : '';
  const summary = paystackReadinessSummary();

  const reject = (
    code: Exclude<CardEligibilityCode, 'ELIGIBLE'>,
    httpStatus: number,
    message: string
  ): CardEligibilityResult => {
    const res: CardEligibilityResult = {
      eligible: false,
      code,
      status: httpStatus,
      message,
      balanceCheckMode: 'PROVIDER_AUTHORIZATION',
      canReadLiveBankBalance: false,
      paymentMethodId: methodId || null,
      authorizationReference: authRef || null,
      paymentStatus: 'ELIGIBILITY_REJECTED',
    };
    if (input.throwOnIneligible !== false) {
      throw makeEligibilityError(res);
    }
    return res;
  };

  // 1. If passenger provided an already-authorized Paystack transaction reference, verify ownership & status.
  if (authRef) {
    const txSnap = await db.collection('paystack_transactions').doc(authRef).get();
    if (!txSnap.exists) {
      return reject('INVALID_PAYMENT_METHOD', 400, CARD_MESSAGES.INVALID_PAYMENT_METHOD);
    }
    const tx = txSnap.data()!;
    if (tx.uid && tx.uid !== input.passengerUid) {
      return reject('INVALID_PAYMENT_METHOD', 403, CARD_MESSAGES.INVALID_PAYMENT_METHOD);
    }
    const txStatus = String(tx.status || '').toUpperCase();
    const gwClass = classifyPaystackFailure(
      typeof tx.gatewayResponse === 'string' ? tx.gatewayResponse : null,
      typeof tx.providerStatus === 'string' ? tx.providerStatus : txStatus
    );
    if (gwClass.code === 'INSUFFICIENT_FUNDS') {
      return reject('INSUFFICIENT_FUNDS', 402, CARD_MESSAGES.INSUFFICIENT_FUNDS);
    }
    if (gwClass.code === 'CARD_EXPIRED') {
      return reject('CARD_EXPIRED', 400, CARD_MESSAGES.CARD_EXPIRED);
    }
    if (txStatus === 'FAILED' || txStatus === 'ABANDONED' || txStatus === 'REVERSED') {
      return reject('CARD_AUTHORIZATION_FAILED', 402, CARD_MESSAGES.CARD_AUTHORIZATION_FAILED);
    }
    if (txStatus !== 'SUCCESS' && txStatus !== 'AUTHORIZED') {
      return reject('CARD_AUTHORIZATION_FAILED', 402, CARD_MESSAGES.CARD_AUTHORIZATION_FAILED);
    }
    if (Number(tx.amountCents || 0) > 0 && Number(tx.amountCents) < fareCents) {
      return reject('INSUFFICIENT_FUNDS', 402, CARD_MESSAGES.INSUFFICIENT_FUNDS);
    }
    return {
      eligible: true,
      code: 'ELIGIBLE',
      status: 200,
      message: 'Pre-authorized card transaction verified.',
      balanceCheckMode: 'PROVIDER_AUTHORIZATION',
      canReadLiveBankBalance: false,
      paymentMethodId: methodId || null,
      authorizationReference: authRef,
      paymentStatus: 'PAYSTACK_AUTHORIZED',
    };
  }

  // 2. If passenger selected a saved tokenized payment method, validate ownership, expiry, balance/auth history,
  //    and execute provider-side authorization when Paystack is callable and card carries a reusable token.
  if (methodId) {
    const methodRef = db
      .collection('users')
      .doc(input.passengerUid)
      .collection('paymentMethods')
      .doc(methodId);
    const methodSnap = await methodRef.get();
    if (!methodSnap.exists) {
      return reject('INVALID_PAYMENT_METHOD', 400, CARD_MESSAGES.INVALID_PAYMENT_METHOD);
    }
    const methodData = methodSnap.data()!;
    if (methodData.uid && methodData.uid !== input.passengerUid) {
      return reject('INVALID_PAYMENT_METHOD', 403, CARD_MESSAGES.INVALID_PAYMENT_METHOD);
    }

    const evalState = methodEligibilityStatus(methodData, fareCents, nowMs);
    if (!evalState.eligible) {
      return reject(
        evalState.code as Exclude<CardEligibilityCode, 'ELIGIBLE'>,
        evalState.httpStatus,
        evalState.message
      );
    }

    const authCode =
      typeof methodData.authorizationCode === 'string' ? methodData.authorizationCode.trim() : '';
    if (authCode && (summary.mode === 'TEST' || summary.mode === 'LIVE')) {
      const userSnap = await db.collection('users').doc(input.passengerUid).get();
      const email = String(methodData.email || userSnap.data()?.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        return reject('CARD_AUTHORIZATION_FAILED', 402, CARD_MESSAGES.CARD_AUTHORIZATION_FAILED);
      }
      assertPaystackCallable();
      const reference = input.idempotencyKey
        ? `EGAUTH_${String(input.idempotencyKey).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36)}`
        : newPaystackReference('EGAUTH');

      // Idempotent lookup: do not double-charge on retry of same idempotency reference.
      const existingAuth = await db.collection('paystack_transactions').doc(reference).get();
      if (existingAuth.exists && existingAuth.data()?.uid === input.passengerUid) {
        const prev = existingAuth.data()!;
        const prevStatus = String(prev.status || '').toUpperCase();
        if (prevStatus === 'SUCCESS' || prevStatus === 'AUTHORIZED') {
          return {
            eligible: true,
            code: 'ELIGIBLE',
            status: 200,
            message: 'Card authorization verified (idempotent replay).',
            balanceCheckMode: 'PROVIDER_AUTHORIZATION',
            canReadLiveBankBalance: false,
            paymentMethodId: methodId,
            authorizationReference: reference,
            paymentStatus: 'PAYSTACK_AUTHORIZED',
          };
        }
        const prevFailure = classifyPaystackFailure(prev.gatewayResponse ?? null, prevStatus);
        return reject(
          prevFailure.code,
          prevFailure.code === 'CARD_EXPIRED' ? 400 : 402,
          prevFailure.userMessage
        );
      }

      const authAttempt = await authorizeSavedPaystackCard({
        email,
        amountCents: Math.max(100, fareCents),
        authorizationCode: authCode,
        reference,
        metadata: {
          passengerUid: input.passengerUid,
          paymentMethodId: methodId,
          purpose: 'TRIP_PREAUTH',
        },
      });

      await db.collection('paystack_transactions').doc(reference).set({
        reference,
        uid: input.passengerUid,
        email,
        amountCents: Math.max(100, fareCents),
        currency: 'ZAR',
        mode: authAttempt.mode,
        purpose: 'TRIP_PREAUTH',
        paymentMethodId: methodId,
        status: authAttempt.authorized ? 'AUTHORIZED' : 'FAILED',
        provider: 'PAYSTACK',
        providerStatus: authAttempt.status,
        gatewayResponse: authAttempt.gatewayResponse,
        collectedLive: false,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (!authAttempt.authorized) {
        const failure = classifyPaystackFailure(authAttempt.gatewayResponse, authAttempt.status);
        await methodRef.set(
          {
            lastAuthStatus: failure.code === 'INSUFFICIENT_FUNDS' ? 'INSUFFICIENT_FUNDS' : 'DECLINED',
            lastAuthAt: nowMs,
            updatedAt: nowMs,
          },
          { merge: true }
        );
        return reject(
          failure.code,
          failure.code === 'CARD_EXPIRED' ? 400 : 402,
          failure.userMessage
        );
      }

      return {
        eligible: true,
        code: 'ELIGIBLE',
        status: 200,
        message: 'Card authorization succeeded.',
        balanceCheckMode: 'PROVIDER_AUTHORIZATION',
        canReadLiveBankBalance: false,
        paymentMethodId: methodId,
        authorizationReference: reference,
        paymentStatus: 'PAYSTACK_AUTHORIZED',
      };
    }

    // If method passed validity/balance checks and Paystack is not configured:
    // require active provider before accepting live card checkout.
    if (summary.mode !== 'TEST' && summary.mode !== 'LIVE') {
      return reject('CARD_PAYMENT_UNAVAILABLE', 503, CARD_MESSAGES.CARD_PAYMENT_UNAVAILABLE);
    }

    return {
      eligible: true,
      code: 'ELIGIBLE',
      status: 200,
      message: 'Payment method eligible for card checkout authorization.',
      balanceCheckMode: 'PROVIDER_AUTHORIZATION',
      canReadLiveBankBalance: false,
      paymentMethodId: methodId,
      authorizationReference: null,
      paymentStatus: 'PENDING_AUTHORIZATION',
    };
  }

  // 3. Neither saved paymentMethodId nor pre-verified paymentAuthorizationReference supplied:
  // If Paystack is disabled/live-blocked, fail closed so passenger cannot create an unbacked CARD trip!
  if (summary.mode !== 'TEST' && summary.mode !== 'LIVE') {
    return reject('CARD_PAYMENT_UNAVAILABLE', 503, CARD_MESSAGES.CARD_PAYMENT_UNAVAILABLE);
  }

  // Even in TEST/LIVE mode, a card trip must have either a validated saved card OR an authorized Paystack reference.
  return reject('CARD_AUTHORIZATION_FAILED', 402, CARD_MESSAGES.CARD_AUTHORIZATION_FAILED);
}

export function releaseAuthorizationFieldsOnCancel(
  tripData: Record<string, unknown>,
  nowMs = Date.now()
): Record<string, unknown> {
  const status = String(tripData.paymentStatus || '').toUpperCase();
  if (status === 'AUTHORIZED' || status === 'PAYSTACK_AUTHORIZED' || status === 'PENDING_AUTHORIZATION') {
    return {
      paymentStatus: 'AUTHORIZATION_RELEASED',
      paymentReleasedAt: nowMs,
      paymentReleaseReason: 'Trip cancelled before completion',
    };
  }
  return {};
}
