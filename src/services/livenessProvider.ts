/**
 * Identity Shield liveness / face-match provider adapter.
 *
 * When credentials + LIVE_LIVENESS=1 are set, calls the configured HTTPS webhook.
 * Otherwise returns an honest REVIEW_REQUIRED / UNAVAILABLE result — never invents VERIFIED.
 */

export type LivenessDecision = 'VERIFIED' | 'FAILED' | 'REVIEW_REQUIRED' | 'UNAVAILABLE';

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

export function livenessLiveAuthorized(): boolean {
  return (
    process.env.LIVE_LIVENESS === '1' &&
    Boolean(
      process.env.IDENTITY_LIVENESS_PROVIDER_KEY ||
        process.env.FACE_MATCH_PROVIDER_KEY ||
        process.env.LIVENESS_API_KEY
    ) &&
    Boolean(process.env.LIVENESS_WEBHOOK_URL || process.env.IDENTITY_LIVENESS_URL)
  );
}

export async function compareLivenessWithProvider(
  input: LivenessCompareInput
): Promise<LivenessCompareResult> {
  if (!livenessLiveAuthorized()) {
    const configured = Boolean(
      process.env.IDENTITY_LIVENESS_PROVIDER_KEY ||
        process.env.FACE_MATCH_PROVIDER_KEY ||
        process.env.LIVENESS_API_KEY
    );
    return {
      decision: 'REVIEW_REQUIRED',
      provider: configured ? 'liveness-configured-not-live' : 'liveness-unavailable',
      providerConfirmation: null,
      score: null,
      evidence: {
        notice: configured
          ? 'Provider key present but LIVE_LIVENESS≠1 or webhook URL missing — human review required.'
          : 'No biometric/liveness provider configured — selfie stored for human review.',
        registrationSelfiePathPresent: Boolean(input.registrationSelfiePath),
        submittedSelfiePathPresent: Boolean(input.submittedSelfiePath),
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
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        challengeId: input.challengeId,
        driverUidHash: input.driverUid.slice(0, 8),
        registrationSelfiePath: input.registrationSelfiePath,
        submittedSelfiePath: input.submittedSelfiePath,
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      return {
        decision: 'REVIEW_REQUIRED',
        provider: 'liveness-webhook',
        providerConfirmation: null,
        score: null,
        evidence: { httpStatus: res.status, notice: 'Provider error — queued for human review.' },
      };
    }
    const raw = String(json.decision || json.status || '').toUpperCase();
    const score = typeof json.score === 'number' ? json.score : null;
    const confirmation = String(json.confirmationId || json.id || '').trim() || null;
    if (raw === 'VERIFIED' || raw === 'MATCH' || raw === 'PASS') {
      return {
        decision: 'VERIFIED',
        provider: 'liveness-webhook',
        providerConfirmation: confirmation,
        score,
        evidence: { notice: 'Provider verified match.', score },
      };
    }
    if (raw === 'FAILED' || raw === 'NO_MATCH' || raw === 'REJECT') {
      return {
        decision: 'FAILED',
        provider: 'liveness-webhook',
        providerConfirmation: confirmation,
        score,
        evidence: { notice: 'Provider rejected match.', score },
      };
    }
    return {
      decision: 'REVIEW_REQUIRED',
      provider: 'liveness-webhook',
      providerConfirmation: confirmation,
      score,
      evidence: { notice: 'Provider returned inconclusive — human review required.', raw },
    };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return {
      decision: 'REVIEW_REQUIRED',
      provider: 'liveness-webhook',
      providerConfirmation: null,
      score: null,
      evidence: {
        notice: aborted ? 'Liveness provider timeout — human review required.' : 'Liveness network error — human review required.',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
