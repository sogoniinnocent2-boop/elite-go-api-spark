/**
 * Inbound liveness provider callbacks (M38).
 * Rejects unsigned / replayed / malformed events. Never maps unavailable → VERIFIED.
 */

import { Request, Response } from 'express';
import {
  claimLivenessCallbackId,
  mapProviderDecision,
  toIdentityChallengeStatus,
  verifyLivenessWebhookSignature,
} from '../services/livenessProvider';
import { applyLivenessProviderCallback } from '../services/identityChallengeService';

function rawBody(req: Request): string {
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (typeof req.body === 'string') return req.body;
  return JSON.stringify(req.body ?? {});
}

export async function handleLivenessProviderWebhook(req: Request, res: Response): Promise<void> {
  const raw = rawBody(req);
  const signature =
    (req.headers['x-elite-liveness-signature'] as string | undefined) ||
    (req.headers['x-liveness-signature'] as string | undefined);
  const timestamp =
    (req.headers['x-elite-liveness-timestamp'] as string | undefined) ||
    (req.headers['x-liveness-timestamp'] as string | undefined);

  const verified = verifyLivenessWebhookSignature({
    rawBody: raw,
    signatureHeader: signature,
    timestampHeader: timestamp,
  });
  if (!verified.ok) {
    res.status(401).json({
      accepted: false,
      reason: verified.reason,
      note: 'Unsigned or invalid liveness callbacks are never applied.',
    });
    return;
  }

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    res.status(400).json({ accepted: false, reason: 'INVALID_JSON' });
    return;
  }

  const callbackId = String(payload.callbackId || payload.id || '').trim();
  if (!callbackId) {
    res.status(400).json({ accepted: false, reason: 'CALLBACK_ID_REQUIRED' });
    return;
  }
  if (!claimLivenessCallbackId(callbackId)) {
    res.status(200).json({
      accepted: true,
      duplicate: true,
      note: 'Replay ignored — prior callback already claimed.',
    });
    return;
  }

  const challengeId = String(payload.challengeId || '').trim();
  if (!challengeId) {
    res.status(400).json({ accepted: false, reason: 'CHALLENGE_ID_REQUIRED' });
    return;
  }

  const decision = mapProviderDecision(payload.decision ?? payload.status);
  // Explicit guard: never elevate unavailable/malformed to VERIFIED.
  if (
    decision === 'PROVIDER_UNAVAILABLE' ||
    (!payload.decision && !payload.status)
  ) {
    const safe =
      decision === 'PROVIDER_UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE' : 'REVIEW_REQUIRED';
    const mapped = toIdentityChallengeStatus(safe === 'PROVIDER_UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE' : 'REVIEW_REQUIRED');
    const result = await applyLivenessProviderCallback({
      challengeId,
      decision: mapped,
      providerDecision: safe,
      providerConfirmation: String(payload.confirmationId || '').trim() || null,
      score: typeof payload.score === 'number' ? payload.score : null,
      callbackId,
    });
    res.status(200).json({ accepted: true, applied: result, providerDecision: safe });
    return;
  }

  const mapped = toIdentityChallengeStatus(decision);
  const result = await applyLivenessProviderCallback({
    challengeId,
    decision: mapped,
    providerDecision: decision,
    providerConfirmation: String(payload.confirmationId || payload.id || '').trim() || null,
    score: typeof payload.score === 'number' ? payload.score : null,
    callbackId,
  });
  res.status(200).json({ accepted: true, applied: result, providerDecision: decision });
}
