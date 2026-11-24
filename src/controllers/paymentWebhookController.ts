/**
 * Card / PayShap webhook ingress.
 * Rejects unsigned events. Does not apply live settlement while LIVE_CHARGING_ENABLED=false.
 */
import { Request, Response } from 'express';
import {
  paymentProviderReadiness,
  verifyPaymentWebhookSignature,
} from '../platform/paymentProviderReadiness';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';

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

    // Parse payload after signature check only.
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
          'Signature path verified (or sandbox acknowledgement). Live ledger updates are not applied while LIVE_CHARGING_ENABLED=false. Use sandbox confirm endpoints for pilot charges.',
        readiness: paymentProviderReadiness().rails[rail],
      });
      return;
    }

    // Live gate on — still require explicit status handling implementation per PSP contract.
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

export function getPaymentProviderReadiness(_req: Request, res: Response) {
  res.status(200).json(paymentProviderReadiness());
}
