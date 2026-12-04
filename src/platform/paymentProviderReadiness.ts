/**
 * Card / PayShap provider readiness — sandbox vs live honesty.
 * LIVE_CHARGING_ENABLED is a code constant (liveGates.ts), not an env flip.
 * Do not claim live settlement without PSP confirmation + reviewed gate change.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { LIVE_CHARGING_ENABLED } from './liveGates';
import { paystackReadinessSummary } from './paystackProvider';

export type PaymentRail = 'CARD' | 'PAYSHAP';
export type PaymentMode = 'SANDBOX_ONLY' | 'LIVE_BLOCKED' | 'LIVE_ENABLED';

function envPresent(...keys: string[]): boolean {
  return keys.every((k) => !!process.env[k] && String(process.env[k]).trim().length > 0);
}

export function cardSandboxEnvPresent(): boolean {
  // Sandbox can run without PSP keys (local confirm-sandbox). Live needs merchant keys.
  return true;
}

export function cardLiveEnvPresent(): boolean {
  return envPresent('CARD_MERCHANT_ID', 'CARD_API_KEY', 'CARD_WEBHOOK_SECRET');
}

export function payshapSandboxEnvPresent(): boolean {
  return true;
}

export function payshapLiveEnvPresent(): boolean {
  return envPresent('PAYSHAP_CLIENT_ID', 'PAYSHAP_CLIENT_SECRET', 'PAYSHAP_WEBHOOK_SECRET');
}

export function paymentModeFor(rail: PaymentRail): PaymentMode {
  if (LIVE_CHARGING_ENABLED) {
    const liveOk = rail === 'CARD' ? cardLiveEnvPresent() : payshapLiveEnvPresent();
    return liveOk ? 'LIVE_ENABLED' : 'LIVE_BLOCKED';
  }
  return 'SANDBOX_ONLY';
}

/**
 * Verify PSP webhook signature when secret is configured.
 * Missing secret → reject (never accept unsigned live webhooks).
 * Sandbox local confirm paths do not use this; they use checkout secrets.
 */
export function verifyPaymentWebhookSignature(input: {
  rail: PaymentRail;
  rawBody: string | Buffer;
  signatureHeader: string | undefined | null;
}): { ok: boolean; reason: string } {
  const secretKey = input.rail === 'CARD' ? 'CARD_WEBHOOK_SECRET' : 'PAYSHAP_WEBHOOK_SECRET';
  const secret = process.env[secretKey];
  if (!secret) {
    return {
      ok: false,
      reason: `${secretKey}_MISSING — webhook rejected. Do not process unsigned payment events.`,
    };
  }
  if (!input.signatureHeader || !String(input.signatureHeader).trim()) {
    return { ok: false, reason: 'SIGNATURE_HEADER_MISSING' };
  }
  const raw = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  const provided = String(input.signatureHeader).trim().replace(/^sha256=/i, '');
  try {
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(provided, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, reason: 'SIGNATURE_MISMATCH' };
    }
  } catch {
    return { ok: false, reason: 'SIGNATURE_PARSE_ERROR' };
  }
  if (!LIVE_CHARGING_ENABLED) {
    return {
      ok: true,
      reason: 'SIGNATURE_VALID_SANDBOX_MODE — live charging still disabled by LIVE_CHARGING_ENABLED=false',
    };
  }
  return { ok: true, reason: 'SIGNATURE_VALID' };
}

export function paymentProviderReadiness() {
  const cardMode = paymentModeFor('CARD');
  const payshapMode = paymentModeFor('PAYSHAP');
  return {
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    globalMode: LIVE_CHARGING_ENABLED ? ('REVIEWED_LIVE_GATE_ON' as const) : ('SANDBOX_ONLY' as const),
    rails: {
      CARD: {
        mode: cardMode,
        sandbox: {
          available: cardSandboxEnvPresent(),
          paths: [
            'POST /taxi/membership/payments/initiate',
            'POST /taxi/membership/payments/:id/confirm-sandbox',
            'Elite Courier SANDBOX_AUTHORIZED → SANDBOX_CAPTURED',
          ],
          note: 'Sandbox IDs are prefixed sandbox_* — never treat as bank settlement.',
        },
        live: {
          credentialsPresent: cardLiveEnvPresent(),
          env: ['CARD_MERCHANT_ID', 'CARD_API_KEY', 'CARD_WEBHOOK_SECRET'],
          enabled: cardMode === 'LIVE_ENABLED',
          blockedReason:
            cardMode === 'LIVE_ENABLED'
              ? null
              : !LIVE_CHARGING_ENABLED
                ? 'LIVE_CHARGING_ENABLED=false (code gate)'
                : 'CARD_* live credentials missing',
        },
        webhookVerification: 'HMAC-SHA256 via CARD_WEBHOOK_SECRET; reject if missing',
        idempotency: 'Client idempotencyKey min 8 chars on initiate / cash-out / safety paths',
        reconciliation: 'companyTripFinancials.markCompanyRevenueReconciled after provider settlement only',
        refunds: 'Courier: requestCourierRefund → confirmCourierRefund (sandbox). Live refunds require PSP approval.',
        audit: 'Payment status transitions written on delivery / membership docs; admin confirm required for refunds',
      },
      PAYSHAP: {
        mode: payshapMode,
        sandbox: {
          available: payshapSandboxEnvPresent(),
          paths: ['Membership / journey ELECTRONIC marked paymentSandbox — not a live PayShap rail'],
          note: 'PayShap live is not activated. Sandbox labels only until PSP credentials + gate.',
        },
        live: {
          credentialsPresent: payshapLiveEnvPresent(),
          env: ['PAYSHAP_CLIENT_ID', 'PAYSHAP_CLIENT_SECRET', 'PAYSHAP_WEBHOOK_SECRET'],
          enabled: payshapMode === 'LIVE_ENABLED',
          blockedReason:
            payshapMode === 'LIVE_ENABLED'
              ? null
              : !LIVE_CHARGING_ENABLED
                ? 'LIVE_CHARGING_ENABLED=false (code gate)'
                : 'PAYSHAP_* live credentials missing',
        },
        webhookVerification: 'HMAC-SHA256 via PAYSHAP_WEBHOOK_SECRET; reject if missing',
        idempotency: 'Same idempotency contracts as CARD where electronic checkout is used',
        reconciliation: 'Do not mark RECONCILED without PSP confirmation',
        refunds: 'Not live — do not invent PayShap refunds',
        audit: 'paymentSandbox / paymentSandboxNote required on electronic trip docs',
      },
      PAYSTACK: paystackReadinessSummary(),
    },
    failedPaymentHandling:
      'Sandbox confirm failures return honest codes (INVALID_CHECKOUT_SECRET, EXPIRED, FAILED). Live paths must not silently succeed.',
    distinction:
      'Sandbox transactions use SANDBOX_* statuses and sandbox_* ids. Live requires LIVE_CHARGING_ENABLED + provider credentials + webhook verification.',
    note:
      'Real payments must not be enabled without provider approval and credentials. This module never flips the live gate.',
  };
}
