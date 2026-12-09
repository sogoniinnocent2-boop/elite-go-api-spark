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
import {
  resolvePaystackMode,
  verifyPaystackTransaction,
  verifyPaystackWebhookRequest,
} from '../platform/paystackProvider';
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
 * Prefer `Paystack-Signature` (whsec_) when present; else legacy `x-paystack-signature` (sk_).
 * Success is never recorded from the event alone — charge.success is re-verified via Paystack GET /transaction/verify.
 */
export async function handlePaystackPaymentWebhook(req: Request, res: Response): Promise<void> {
  const raw = rawBody(req);
  const verified = verifyPaystackWebhookRequest(raw, req.headers as Record<string, string | string[] | undefined>);

  if (!verified.ok) {
    res.status(401).json({
      accepted: false,
      provider: 'PAYSTACK',
      reason: verified.reason,
      scheme: verified.scheme,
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

  if (!reference) {
    res.status(400).json({ accepted: false, reason: 'MISSING_REFERENCE' });
    return;
  }

  const mode = resolvePaystackMode();
  const effectiveMode = mode === 'LIVE' ? 'LIVE' : 'TEST';

  // Authoritative provider verify for any success-claiming event. Pending/failed/abandoned use signed payload.
  let amountCents = Number(data.amount || 0);
  let paid = false;
  let gatewayResponse = data.gateway_response ? String(data.gateway_response) : event;
  let currency: string | null = data.currency ? String(data.currency) : null;
  let authoritativeStatus = providerStatus || event;

  const claimsSuccess = event === 'charge.success' || providerStatus === 'success';
  if (claimsSuccess) {
    try {
      const remote = await verifyPaystackTransaction(reference);
      paid = remote.paid === true;
      amountCents = remote.amountCents;
      currency = remote.currency || currency;
      gatewayResponse = remote.gatewayResponse || gatewayResponse;
      authoritativeStatus = remote.status;
      if (!paid) {
        // Signed webhook claimed success but verify API disagrees — never mark SUCCESS.
        paid = false;
        authoritativeStatus = remote.status || 'failed';
      }
    } catch (err: any) {
      res.status(502).json({
        accepted: false,
        provider: 'PAYSTACK',
        reference,
        reason: 'PROVIDER_VERIFY_FAILED',
        detail: String(err?.code || err?.message || 'verify failed').slice(0, 200),
        note: 'Webhook signature OK but Paystack verify failed — not marking paid. Paystack may retry.',
      });
      return;
    }
  } else if (providerStatus === 'abandoned' || event === 'charge.abandoned') {
    paid = false;
    authoritativeStatus = 'abandoned';
  } else {
    paid = false;
  }

  const applied = await applyPaystackVerification({
    reference,
    providerStatus: authoritativeStatus,
    amountCents,
    paid,
    gatewayResponse,
    source: 'WEBHOOK',
    eventId,
    mode: effectiveMode,
    currency,
  });

  let membershipActivation: Record<string, unknown> | null = null;
  try {
    const { isMembershipPaystackPurpose, applyMembershipActivationFromPaystack } = await import(
      '../taxi/membershipPaystack'
    );
    const intentSnap = await (await import('../config/firebase')).db
      .collection('paystack_transactions')
      .doc(reference)
      .get();
    const purpose = intentSnap.exists ? intentSnap.data()?.purpose : null;
    if (paid && isMembershipPaystackPurpose(purpose)) {
      const { createFirestoreTaxiDb } = await import('../taxi/firestoreDb');
      membershipActivation = await applyMembershipActivationFromPaystack(
        createFirestoreTaxiDb(),
        reference,
        intentSnap.data()
      );
    }
  } catch (err) {
    console.error('[membershipPaystack] webhook activation failed; Paystack may retry', reference, err);
    res.status(500).json({
      accepted: false,
      provider: 'PAYSTACK',
      reference,
      reason: 'MEMBERSHIP_ACTIVATION_RETRY',
    });
    return;
  }

  let eliteTopUp: Record<string, unknown> = { credited: false };
  try {
    eliteTopUp = await creditEliteTopUpForReference(reference);
  } catch (err) {
    console.error('[ElitePay] top-up credit failed; Paystack will retry', reference, err);
    res.status(500).json({ accepted: false, provider: 'PAYSTACK', reference, reason: 'TOPUP_CREDIT_RETRY' });
    return;
  }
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
    membershipActivation,
    accepted: true,
    provider: 'PAYSTACK',
    event,
    reference,
    scheme: verified.scheme,
    applied: applied.applied,
    replayed: applied.replayed,
    ledgerStatus: applied.status,
    paid,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    collectedLive: false,
    reason: applied.reason || verified.reason,
    note:
      effectiveMode === 'TEST' || !LIVE_CHARGING_ENABLED
        ? 'Paystack event recorded after signature + provider verify when success-claimed. TEST/sandbox is not live settlement.'
        : 'Paystack live event recorded under LIVE gate after provider verify.',
  });
}

export function getPaymentProviderReadiness(_req: Request, res: Response) {
  res.status(200).json(paymentProviderReadiness());
}
