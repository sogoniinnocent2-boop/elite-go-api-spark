/**
 * Paystack server-side adapter (TEST MODE first).
 * Secret key never leaves the API. LIVE_CHARGING_ENABLED remains the settlement gate.
 * sk_test_ keys → mode PAYSTACK_TEST. sk_live_ refused until live gate + explicit allow.
 */
import { createHmac, timingSafeEqual, randomBytes } from 'crypto';
import { LIVE_CHARGING_ENABLED } from './liveGates';

const PAYSTACK_BASE = 'https://api.paystack.co';

export type PaystackMode = 'DISABLED' | 'TEST' | 'LIVE_BLOCKED' | 'LIVE';

export function paystackSecretKey(): string | null {
  const key = String(process.env.PAYSTACK_SECRET_KEY || '').trim();
  return key.length > 0 ? key : null;
}

export function paystackPublicKeyPresent(): boolean {
  return String(process.env.PAYSTACK_PUBLIC_KEY || '').trim().length > 0;
}

export function resolvePaystackMode(secret = paystackSecretKey()): PaystackMode {
  if (!secret) return 'DISABLED';
  if (secret.startsWith('sk_test_')) return 'TEST';
  if (secret.startsWith('sk_live_')) {
    return LIVE_CHARGING_ENABLED ? 'LIVE' : 'LIVE_BLOCKED';
  }
  // Unknown prefix — treat as blocked until reviewed.
  return 'LIVE_BLOCKED';
}

export function assertPaystackCallable(): { secret: string; mode: 'TEST' | 'LIVE' } {
  const secret = paystackSecretKey();
  if (!secret) {
    throw Object.assign(new Error('PAYSTACK_SECRET_KEY missing. Configure Secret Manager / .env for TEST MODE.'), {
      status: 503,
      code: 'PAYSTACK_NOT_CONFIGURED',
    });
  }
  const mode = resolvePaystackMode(secret);
  if (mode === 'LIVE_BLOCKED') {
    throw Object.assign(
      new Error(
        'Live Paystack secret present but LIVE_CHARGING_ENABLED=false. Use sk_test_ for TEST MODE or complete live gate review.'
      ),
      { status: 503, code: 'PAYSTACK_LIVE_BLOCKED' }
    );
  }
  if (mode === 'DISABLED') {
    throw Object.assign(new Error('Paystack disabled.'), { status: 503, code: 'PAYSTACK_DISABLED' });
  }
  return { secret, mode };
}

/** Paystack signs webhooks with HMAC-SHA512 hex digest. */
export function verifyPaystackSignature(rawBody: string | Buffer, signatureHeader: string | undefined | null): {
  ok: boolean;
  reason: string;
} {
  const secret = paystackSecretKey();
  if (!secret) {
    return { ok: false, reason: 'PAYSTACK_SECRET_KEY_MISSING' };
  }
  if (!signatureHeader || !String(signatureHeader).trim()) {
    return { ok: false, reason: 'SIGNATURE_HEADER_MISSING' };
  }
  const raw = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = createHmac('sha512', secret).update(raw).digest('hex');
  const provided = String(signatureHeader).trim();
  try {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, reason: 'SIGNATURE_MISMATCH' };
    }
  } catch {
    return { ok: false, reason: 'SIGNATURE_PARSE_ERROR' };
  }
  return { ok: true, reason: 'SIGNATURE_VALID' };
}

export function newPaystackReference(prefix = 'EG'): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const rnd = randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}_${stamp}_${rnd}`;
}

async function paystackRequest(
  secret: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/**
 * Initialize a Paystack transaction. Amount is integer ZAR cents → Paystack expects kobo-like
 * minor units; for ZAR Paystack uses amount in kobo (cents).
 */
export async function initializePaystackTransaction(input: {
  email: string;
  amountCents: number;
  reference: string;
  currency?: 'ZAR';
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}): Promise<{
  mode: 'TEST' | 'LIVE';
  reference: string;
  accessCode: string;
  authorizationUrl: string;
  amountCents: number;
  currency: 'ZAR';
}> {
  const { secret, mode } = assertPaystackCallable();
  if (!Number.isInteger(input.amountCents) || input.amountCents < 100) {
    throw Object.assign(new Error('amountCents must be integer >= 100 (R1.00).'), {
      status: 400,
      code: 'INVALID_AMOUNT',
    });
  }
  const email = String(input.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw Object.assign(new Error('Valid customer email required for Paystack.'), {
      status: 400,
      code: 'INVALID_EMAIL',
    });
  }

  const { status, json } = await paystackRequest(secret, 'POST', '/transaction/initialize', {
    email,
    amount: input.amountCents,
    currency: input.currency || 'ZAR',
    reference: input.reference,
    callback_url: input.callbackUrl,
    metadata: {
      ...(input.metadata || {}),
      eliteGoMode: mode,
      liveChargingEnabled: LIVE_CHARGING_ENABLED,
      collectedLive: mode === 'LIVE' && LIVE_CHARGING_ENABLED,
    },
  });

  if (status >= 400 || !json?.status) {
    throw Object.assign(new Error(json?.message || 'Paystack initialize failed.'), {
      status: 502,
      code: 'PAYSTACK_INITIALIZE_FAILED',
      detail: json,
    });
  }

  const data = json.data || {};
  return {
    mode,
    reference: String(data.reference || input.reference),
    accessCode: String(data.access_code || ''),
    authorizationUrl: String(data.authorization_url || ''),
    amountCents: input.amountCents,
    currency: 'ZAR',
  };
}

export async function verifyPaystackTransaction(reference: string): Promise<{
  mode: 'TEST' | 'LIVE';
  reference: string;
  status: string;
  amountCents: number;
  currency: string;
  paid: boolean;
  gatewayResponse: string | null;
  raw: unknown;
}> {
  const { secret, mode } = assertPaystackCallable();
  const ref = encodeURIComponent(String(reference || '').trim());
  if (!ref) {
    throw Object.assign(new Error('reference required'), { status: 400, code: 'MISSING_REFERENCE' });
  }
  const { status, json } = await paystackRequest(secret, 'GET', `/transaction/verify/${ref}`);
  if (status >= 400 || !json?.status) {
    throw Object.assign(new Error(json?.message || 'Paystack verify failed.'), {
      status: 502,
      code: 'PAYSTACK_VERIFY_FAILED',
      detail: json,
    });
  }
  const data = json.data || {};
  const paid = String(data.status || '').toLowerCase() === 'success';
  return {
    mode,
    reference: String(data.reference || reference),
    status: String(data.status || 'unknown'),
    amountCents: Number(data.amount || 0),
    currency: String(data.currency || 'ZAR'),
    paid,
    gatewayResponse: data.gateway_response ? String(data.gateway_response) : null,
    raw: data,
  };
}

export function classifyPaystackFailure(
  gatewayResponse: string | null | undefined,
  providerStatus?: string | null
): {
  code: 'INSUFFICIENT_FUNDS' | 'CARD_EXPIRED' | 'CARD_AUTHORIZATION_FAILED';
  userMessage: string;
} {
  const text = `${String(gatewayResponse || '')} ${String(providerStatus || '')}`.toLowerCase();
  if (
    text.includes('insufficient') ||
    text.includes('not sufficient') ||
    text.includes('low funds') ||
    text.includes('exceeds withdrawal') ||
    text.includes('zero balance')
  ) {
    return {
      code: 'INSUFFICIENT_FUNDS',
      userMessage:
        'Your selected card does not have sufficient available funds for this trip. Please use another card or choose another available payment method.',
    };
  }
  if (text.includes('expired')) {
    return {
      code: 'CARD_EXPIRED',
      userMessage:
        'Your selected card has expired. Please check your payment method or try another card.',
    };
  }
  return {
    code: 'CARD_AUTHORIZATION_FAILED',
    userMessage:
      'We could not authorize your selected card. Please check your payment method or try another card.',
  };
}

/**
 * Charge/authorize an existing reusable Paystack card authorization server-side.
 * Never handles raw card numbers or CVV.
 */
export async function authorizeSavedPaystackCard(input: {
  email: string;
  amountCents: number;
  authorizationCode: string;
  reference: string;
  metadata?: Record<string, unknown>;
}): Promise<{
  mode: 'TEST' | 'LIVE';
  reference: string;
  status: string;
  authorized: boolean;
  gatewayResponse: string | null;
  amountCents: number;
}> {
  const { secret, mode } = assertPaystackCallable();
  const { status, json } = await paystackRequest(secret, 'POST', '/transaction/charge_authorization', {
    email: String(input.email || '').trim().toLowerCase(),
    amount: Math.max(100, Math.round(input.amountCents)),
    currency: 'ZAR',
    authorization_code: input.authorizationCode,
    reference: input.reference,
    metadata: {
      ...(input.metadata || {}),
      eliteGoMode: mode,
      liveChargingEnabled: LIVE_CHARGING_ENABLED,
    },
  });
  const data = json?.data || {};
  const txStatus = String(data.status || (status >= 400 ? 'failed' : 'unknown')).toLowerCase();
  const gatewayResponse = data.gateway_response
    ? String(data.gateway_response)
    : json?.message
      ? String(json.message)
      : null;
  return {
    mode,
    reference: String(data.reference || input.reference),
    status: txStatus,
    authorized: status < 400 && !!json?.status && txStatus === 'success',
    gatewayResponse,
    amountCents: Number(data.amount || input.amountCents),
  };
}

export function paystackReadinessSummary() {
  const secret = paystackSecretKey();
  const mode = resolvePaystackMode(secret);
  return {
    provider: 'PAYSTACK' as const,
    mode,
    secretConfigured: !!secret,
    publicKeyConfigured: paystackPublicKeyPresent(),
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    webhookPath: '/api/v1/payments/webhooks/paystack',
    note:
      mode === 'TEST'
        ? 'TEST MODE — charges use Paystack test cards; collectedLive stays false until LIVE gate.'
        : mode === 'LIVE'
          ? 'LIVE secret + LIVE_CHARGING_ENABLED — real money.'
          : mode === 'LIVE_BLOCKED'
            ? 'Live secret blocked by LIVE_CHARGING_ENABLED=false.'
            : 'Set PAYSTACK_SECRET_KEY=sk_test_… for TEST MODE.',
    env: ['PAYSTACK_SECRET_KEY', 'PAYSTACK_PUBLIC_KEY', 'PAYSTACK_CALLBACK_URL'],
  };
}
