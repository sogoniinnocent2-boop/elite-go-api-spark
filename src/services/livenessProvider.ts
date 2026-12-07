/**
 * Identity Shield liveness / face-match provider adapter (M38).
 *
 * LIVE path requires ALL of:
 * - LIVE_LIVENESS=1 (explicit — credentials alone never activate)
 * - Provider API key
 * - HTTPS webhook URL
 *
 * Never invents VERIFIED from unavailable/malformed responses.
 * Callback verification helpers support HMAC signature + replay window.
 */

import crypto from 'crypto';

export type LivenessDecision =
  | 'VERIFIED'
  | 'REJECTED'
  | 'FAILED'
  | 'REVIEW_REQUIRED'
  | 'PENDING'
  | 'PROVIDER_UNAVAILABLE'
  | 'EXPIRED';

export interface LivenessCompareInput {
  registrationSelfiePath: string;
  submittedSelfiePath: string;
  driverUid: string;
  challengeId: string;
}

export interface LivenessCompareResult {
  decision: LivenessDecision;
  provider: string;
  providerConfirmation: string | null;
  score: number | null;
  evidence: Record<string, unknown>;
}

/** In-memory replay guard for callback IDs (process-local; Firestore used for durable claims). */
const seenCallbackIds = new Map<string, number>();
const REPLAY_TTL_MS = 24 * 60 * 60 * 1000;

export function livenessCredentialsPresent(): boolean {
  return Boolean(
    process.env.IDENTITY_LIVENESS_PROVIDER_KEY ||
      process.env.FACE_MATCH_PROVIDER_KEY ||
      process.env.LIVENESS_API_KEY
  );
}

export function livenessWebhookUrlPresent(): boolean {
  const url = String(process.env.LIVENESS_WEBHOOK_URL || process.env.IDENTITY_LIVENESS_URL || '').trim();
  return /^https:\/\//i.test(url);
}

/** Explicit LIVE_LIVENESS=1 required — credentials alone never authorize live calls. */
export function livenessLiveAuthorized(): boolean {
  if (process.env.LIVE_LIVENESS !== '1') return false;
  if (!livenessCredentialsPresent()) return false;
  if (!livenessWebhookUrlPresent()) return false;
  const eliteEnv = String(process.env.ELITE_ENV || '').toUpperCase();
  if (eliteEnv === 'EMULATOR_PILOT' && process.env.LIVE_LIVENESS_FORCE !== '1') return false;
  return true;
}

/**
 * Two supported operating modes (mutually exclusive for VERIFIED automation):
 * - PROVIDER_LIVE: LIVE_LIVENESS authorized + provider configured
 * - ADMIN_REVIEW_ONLY: default — selfies require human Admin decision; never auto-VERIFIED
 */
export function identityVerificationMode(): {
  mode: 'PROVIDER_LIVE' | 'ADMIN_REVIEW_ONLY';
  liveAuthorized: boolean;
  credentialsPresent: boolean;
  webhookHttpsPresent: boolean;
  note: string;
} {
  const live = livenessLiveAuthorized();
  return {
    mode: live ? 'PROVIDER_LIVE' : 'ADMIN_REVIEW_ONLY',
    liveAuthorized: live,
    credentialsPresent: livenessCredentialsPresent(),
    webhookHttpsPresent: livenessWebhookUrlPresent(),
    note: live
      ? 'Provider-backed liveness authorized. Outcomes still require valid provider/webhook evidence.'
      : 'Admin-review-only identity verification. Distinct from automated liveness — not evidence of provider VERIFIED.',
  };
}

export function mapProviderDecision(raw: unknown): LivenessDecision {
  const v = String(raw || '').toUpperCase().trim();
  if (['VERIFIED', 'MATCH', 'PASS', 'APPROVED'].includes(v)) return 'VERIFIED';
  if (['REJECTED', 'REJECT', 'NO_MATCH', 'FAILED', 'FAIL'].includes(v)) return 'REJECTED';
  if (['PENDING', 'IN_PROGRESS', 'PROCESSING'].includes(v)) return 'PENDING';
  if (['EXPIRED', 'TIMEOUT_EXPIRED'].includes(v)) return 'EXPIRED';
  if (['UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'DOWN'].includes(v)) return 'PROVIDER_UNAVAILABLE';
  if (['REVIEW', 'REVIEW_REQUIRED', 'MANUAL'].includes(v)) return 'REVIEW_REQUIRED';
  return 'REVIEW_REQUIRED';
}

/**
 * Verify inbound webhook authenticity.
 * Expects hex HMAC-SHA256 of `${timestamp}.${rawBody}` using LIVENESS_WEBHOOK_SECRET.
 */
export function verifyLivenessWebhookSignature(params: {
  rawBody: string;
  signatureHeader: string | null | undefined;
  timestampHeader: string | null | undefined;
  nowMs?: number;
  maxSkewMs?: number;
}): { ok: boolean; reason: string } {
  const secret = String(process.env.LIVENESS_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return { ok: false, reason: 'LIVENESS_WEBHOOK_SECRET_MISSING' };
  }
  const sig = String(params.signatureHeader || '').trim();
  const tsRaw = String(params.timestampHeader || '').trim();
  if (!sig || !tsRaw) return { ok: false, reason: 'SIGNATURE_OR_TIMESTAMP_MISSING' };
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'TIMESTAMP_INVALID' };
  const now = params.nowMs ?? Date.now();
  const maxSkew = params.maxSkewMs ?? 5 * 60 * 1000;
  if (Math.abs(now - ts) > maxSkew) return { ok: false, reason: 'TIMESTAMP_SKEW' };

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${params.rawBody}`)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.replace(/^sha256=/i, ''), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'SIGNATURE_MISMATCH' };
  }
  return { ok: true, reason: 'OK' };
}

export function claimLivenessCallbackId(callbackId: string, nowMs = Date.now()): boolean {
  const id = String(callbackId || '').trim();
  if (!id) return false;
  // Purge expired
  for (const [k, at] of seenCallbackIds) {
    if (nowMs - at > REPLAY_TTL_MS) seenCallbackIds.delete(k);
  }
  if (seenCallbackIds.has(id)) return false;
  seenCallbackIds.set(id, nowMs);
  return true;
}

/** Test helper — clear replay cache. */
export function __resetLivenessReplayCacheForTests(): void {
  seenCallbackIds.clear();
}

export async function compareLivenessWithProvider(
  input: LivenessCompareInput
): Promise<LivenessCompareResult> {
  if (!livenessLiveAuthorized()) {
    const configured = livenessCredentialsPresent();
    return {
      decision: configured ? 'REVIEW_REQUIRED' : 'PROVIDER_UNAVAILABLE',
      provider: configured ? 'liveness-configured-not-live' : 'liveness-unavailable',
      providerConfirmation: null,
      score: null,
      evidence: {
        notice: configured
          ? 'Provider key present but LIVE_LIVENESS≠1 or HTTPS webhook URL missing — human review required. Credentials alone never activate live liveness.'
          : 'No biometric/liveness provider configured — selfie stored for human review.',
        registrationSelfiePathPresent: Boolean(input.registrationSelfiePath),
        submittedSelfiePathPresent: Boolean(input.submittedSelfiePath),
        liveAuthorized: false,
      },
    };
  }

  const url = String(process.env.LIVENESS_WEBHOOK_URL || process.env.IDENTITY_LIVENESS_URL || '').trim();
  const key = String(
    process.env.IDENTITY_LIVENESS_PROVIDER_KEY ||
      process.env.FACE_MATCH_PROVIDER_KEY ||
      process.env.LIVENESS_API_KEY ||
      ''
  ).trim();
  const timeoutMs = Math.max(3_000, Number(process.env.LIVENESS_TIMEOUT_MS || 15_000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const idempotencyKey = crypto
    .createHash('sha256')
    .update(`${input.challengeId}:${input.submittedSelfiePath}`)
    .digest('hex')
    .slice(0, 24);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'X-Elite-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        challengeId: input.challengeId,
        driverUidHash: crypto.createHash('sha256').update(input.driverUid).digest('hex').slice(0, 16),
        registrationSelfiePath: input.registrationSelfiePath,
        submittedSelfiePath: input.submittedSelfiePath,
        idempotencyKey,
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      return {
        decision: res.status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'REVIEW_REQUIRED',
        provider: 'liveness-webhook',
        providerConfirmation: null,
        score: null,
        evidence: {
          httpStatus: res.status,
          notice: 'Provider error — never treated as VERIFIED.',
        },
      };
    }

    const decision = mapProviderDecision(json.decision ?? json.status);
    const score = typeof json.score === 'number' ? json.score : null;
    const confirmation = String(json.confirmationId || json.id || '').trim() || null;

    // Malformed empty success body → REVIEW_REQUIRED, never VERIFIED.
    if (!json.decision && !json.status && !confirmation) {
      return {
        decision: 'REVIEW_REQUIRED',
        provider: 'liveness-webhook',
        providerConfirmation: null,
        score: null,
        evidence: { notice: 'Malformed provider payload — human review required.' },
      };
    }

    return {
      decision,
      provider: 'liveness-webhook',
      providerConfirmation: confirmation,
      score,
      evidence: {
        notice:
          decision === 'VERIFIED'
            ? 'Provider verified match.'
            : decision === 'REJECTED'
              ? 'Provider rejected match.'
              : `Provider decision=${decision}`,
        score,
        idempotencyKey,
      },
    };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return {
      decision: aborted ? 'EXPIRED' : 'PROVIDER_UNAVAILABLE',
      provider: 'liveness-webhook',
      providerConfirmation: null,
      score: null,
      evidence: {
        notice: aborted
          ? 'Liveness provider timeout — not verified.'
          : 'Liveness network error — provider unavailable.',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Map provider decision onto Identity Challenge status enum used by identityChallengeService. */
export function toIdentityChallengeStatus(
  decision: LivenessDecision
): 'VERIFIED' | 'FAILED' | 'RETRY_REQUIRED' | 'REVIEW_REQUIRED' | 'PENDING' {
  switch (decision) {
    case 'VERIFIED':
      return 'VERIFIED';
    case 'REJECTED':
    case 'FAILED':
      return 'FAILED';
    case 'PENDING':
      return 'PENDING';
    case 'EXPIRED':
      return 'RETRY_REQUIRED';
    case 'PROVIDER_UNAVAILABLE':
    case 'REVIEW_REQUIRED':
    default:
      return 'REVIEW_REQUIRED';
  }
}
