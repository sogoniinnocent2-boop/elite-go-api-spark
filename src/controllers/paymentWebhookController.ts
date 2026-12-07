/**
 * Card / PayShap / Paystack webhook ingress.
 * Rejects unsigned events. Paystack TEST successes update paystack_transactions only;
 * collectedLive stays false while LIVE_CHARGING_ENABLED=false.
 */
import { Request, Response } from 'express';
import {
  paymentProviderReadiness,
  verifyPaymentWebhookSignature,
} from '../platform/paymentProviderReadiness';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';
import { verifyPaystackSignature, resolvePaystackMode } from '../platform/paystackProvider';
import { applyPaystackVerification } from '../services/paystackTransactions';
import { creditEliteTopUpForReference } from '../services/elitePay/elitePayService';

function rawBody(req: Request): Buffer {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  return Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
}

function handleWebhook(rail: 'CARD' | 'PAYSHAP') {
  return (req: Request, res: Response) => {
    const signature =
      (req.headers['x-signature'] as string | undefined) ||
      (req.headers['x-payshap-signature'] as string | undefined) ||
      (req.headers['x-card-signature'] as string | undefined);

    const verified = verifyPaymentWebhookSignature({
      rail,
      rawBody: rawBody(req),
      signatureHeader: signature,
    });

    if (!verified.ok) {
      res.status(401).json({
        accepted: false,
        rail,
        reason: verified.reason,
        note: 'Webhook rejected. Unsigned or invalid payment events are never applied.',
      });
      return;
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(rawBody(req).toString('utf8'));
    } catch {
      res.status(400).json({ accepted: false, reason: 'INVALID_JSON' });
      return;
    }

    const eventId = String(payload.eventId || payload.id || '').slice(0, 128) || null;
    const providerStatus = String(payload.status || payload.transactionStatus || '').slice(0, 64) || null;

    if (!LIVE_CHARGING_ENABLED) {
      res.status(202).json({
        accepted: true,
        applied: false,
        rail,
        mode: 'SANDBOX_ONLY',
        eventId,
        providerStatus,
        reason: verified.reason,
        note:
          'Signature path verified. Live ledger updates are not applied while LIVE_CHARGING_ENABLED=false.',
        readiness: paymentProviderReadiness().rails[rail],
      });
      return;
    }

    res.status(202).json({
      accepted: true,
      applied: false,
      rail,
      mode: 'LIVE_INGRESS',
      eventId,
      providerStatus,
      reason: verified.reason,
      note:
        'Webhook accepted after signature verification. Idempotent ledger application must be completed per PSP event mapping before treating funds as settled.',
    });
  };
}

export const handleCardPaymentWebhook = handleWebhook('CARD');
export const handlePayshapPaymentWebhook = handleWebhook('PAYSHAP');

/**
 * POST /api/v1/payments/webhooks/paystack
 * Paystack sends x-paystack-signature (HMAC SHA512).
 */
export async function handlePaystackPaymentWebhook(req: Request, res: Response): Promise<void> {
  const raw = rawBody(req);
  const signature = req.headers['x-paystack-signature'] as string | undefined;
  const verified = verifyPaystackSignature(raw, signature);

  if (!verified.ok) {
    res.status(401).json({
      accepted: false,
      provider: 'PAYSTACK',
      reason: verified.reason,
      note: 'Webhook rejected. Unsigned or invalid Paystack events are never applied.',
    });
    return;
  }

  let payload: any = {};
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ accepted: false, reason: 'INVALID_JSON' });
    return;
  }

  const event = String(payload.event || '');
  const data = payload.data || {};
  const reference = String(data.reference || '').trim();
  const eventId = String(payload.id || `${event}:${reference}:${data.id || ''}`).slice(0, 128);
  const providerStatus = String(data.status || '').toLowerCase();
  const amountCents = Number(data.amount || 0);
  const paid = event === 'charge.success' || providerStatus === 'success';

  if (!reference) {
    res.status(400).json({ accepted: false, reason: 'MISSING_REFERENCE' });
    return;
  }

  const mode = resolvePaystackMode();
  const effectiveMode = mode === 'LIVE' ? 'LIVE' : 'TEST';

  // Apply test/live verification record; collectedLive remains false unless LIVE + gate.
  const applied = await applyPaystackVerification({
    reference,
    providerStatus: providerStatus || event,
    amountCents,
    paid,
    gatewayResponse: data.gateway_response ? String(data.gateway_response) : event,
    source: 'WEBHOOK',
    eventId,
    mode: effectiveMode,
    currency: data.currency ? String(data.currency) : null,
  });

  // Elite Pay top-up: credit the wallet from the verified record. Idempotent, so every delivery is safe
  // to repeat. A credit failure returns 500 so Paystack retries the event.
  let eliteTopUp: Record<string, unknown> = { credited: false };
  try {
    eliteTopUp = await creditEliteTopUpForReference(reference);
  } catch (err) {
    console.error('[ElitePay] top-up credit failed; Paystack will retry', reference, err);
    res.status(500).json({ accepted: false, provider: 'PAYSTACK', reference, reason: 'TOPUP_CREDIT_RETRY' });
    return;
  }
  // Decided from the stored record, not the event name: a "charge.success" with the wrong amount is FAILED.
  if (!eliteTopUp.credited) {
    try {
      const { notifyEliteTopUpFailedIfApplicable } = await import('../services/elitePay/elitePayNotifications');
      await notifyEliteTopUpFailedIfApplicable(reference);
    } catch {
      /* a notification never fails the webhook */
    }
  }

  res.status(200).json({
    eliteTopUp,
    accepted: true,
    provider: 'PAYSTACK',
    event,
    reference,
    applied: applied.applied,
    replayed: applied.replayed,
    ledgerStatus: applied.status,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    collectedLive: false,
    reason: applied.reason || verified.reason,
    note:
      effectiveMode === 'TEST' || !LIVE_CHARGING_ENABLED
        ? 'Paystack event recorded. TEST/sandbox success is not live settlement.'
        : 'Paystack live event recorded under LIVE gate.',
  });
}

export function getPaymentProviderReadiness(_req: Request, res: Response) {
  res.status(200).json(paymentProviderReadiness());
}
