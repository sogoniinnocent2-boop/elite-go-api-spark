/**
 * Authenticated Paystack initialize + verify (TEST MODE first).
 * Client never receives the secret key — only access_code / authorization_url.
 */
import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  initializePaystackTransaction,
  newPaystackReference,
  paystackReadinessSummary,
  verifyPaystackTransaction,
} from '../platform/paystackProvider';
import { createPaystackIntent, applyPaystackVerification } from '../services/paystackTransactions';
import { db } from '../config/firebase';

function clientError(res: Response, err: any) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  res.status(status).json({
    error: err?.message || 'Paystack error',
    code: err?.code || 'PAYSTACK_ERROR',
  });
}

/** GET /api/v1/payments/paystack/status — no secrets. */
export async function getPaystackStatus(_req: AuthenticatedRequest, res: Response): Promise<void> {
  res.status(200).json(paystackReadinessSummary());
}

/**
 * POST /api/v1/payments/paystack/initialize
 * body: { amountCents, purpose, tripId?, idempotencyKey, callbackUrl? }
 */
export async function initializePaystackPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const amountCents = Number(req.body?.amountCents);
    const purpose = String(req.body?.purpose || 'TRIP').slice(0, 64);
    const tripId = req.body?.tripId ? String(req.body.tripId).slice(0, 128) : null;
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    if (idempotencyKey.length < 8) {
      res.status(400).json({ error: 'idempotencyKey min 8 characters required.', code: 'IDEMPOTENCY_REQUIRED' });
      return;
    }

    const userSnap = await db.collection('users').doc(uid).get();
    const email =
      String(req.body?.email || req.user?.email || userSnap.data()?.email || '').trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: 'User email required for Paystack.', code: 'EMAIL_REQUIRED' });
      return;
    }

    // Amount authority: if tripId provided, prefer locked fare on trip when present.
    let finalAmount = amountCents;
    if (tripId) {
      const trip = await db.collection('trips').doc(tripId).get();
      if (!trip.exists) {
        res.status(404).json({ error: 'Trip not found.', code: 'TRIP_NOT_FOUND' });
        return;
      }
      const t = trip.data()!;
      if (t.passengerUid && t.passengerUid !== uid) {
        res.status(403).json({ error: 'Not your trip.', code: 'FORBIDDEN' });
        return;
      }
      const locked =
        Number(t.fareCents) ||
        Number(t.fareTotalCents) ||
        (t.fareEstimate != null ? Math.round(Number(t.fareEstimate) * 100) : 0);
      if (locked > 0) finalAmount = locked;
    }

    const reference = newPaystackReference('EG');
    const init = await initializePaystackTransaction({
      email,
      amountCents: finalAmount,
      reference,
      callbackUrl: req.body?.callbackUrl || process.env.PAYSTACK_CALLBACK_URL || undefined,
      metadata: { uid, tripId, purpose, idempotencyKey },
    });

    const stored = await createPaystackIntent({
      reference: init.reference,
      uid,
      email,
      amountCents: init.amountCents,
      currency: 'ZAR',
      mode: init.mode,
      tripId,
      purpose,
      accessCode: init.accessCode,
      authorizationUrl: init.authorizationUrl,
      idempotencyKey,
    });

    const doc = stored.doc as any;
    res.status(stored.created ? 201 : 200).json({
      created: stored.created,
      replayed: !stored.created,
      provider: 'PAYSTACK',
      mode: doc.mode || init.mode,
      reference: doc.reference || init.reference,
      accessCode: doc.accessCode || init.accessCode,
      authorizationUrl: doc.authorizationUrl || init.authorizationUrl,
      amountCents: doc.amountCents || init.amountCents,
      currency: 'ZAR',
      collectedLive: false,
      note:
        (doc.mode || init.mode) === 'TEST'
          ? 'Paystack TEST MODE — use Paystack test cards. Not live settlement.'
          : 'Paystack LIVE initialize — settlement still gated by LIVE_CHARGING_ENABLED.',
    });
  } catch (err: any) {
    clientError(res, err);
  }
}

/** POST /api/v1/payments/paystack/verify  body: { reference } */
export async function verifyPaystackPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const reference = String(req.body?.reference || req.query?.reference || '').trim();
    if (!reference) {
      res.status(400).json({ error: 'reference required', code: 'MISSING_REFERENCE' });
      return;
    }

    const intent = await db.collection('paystack_transactions').doc(reference).get();
    if (intent.exists) {
      const data = intent.data()!;
      if (data.uid && data.uid !== uid) {
        const isAdmin = (req.user as any)?.admin === true;
        if (!isAdmin) {
          res.status(403).json({ error: 'Not your payment reference.', code: 'FORBIDDEN' });
          return;
        }
      }
    }

    const verified = await verifyPaystackTransaction(reference);
    const applied = await applyPaystackVerification({
      reference: verified.reference,
      providerStatus: verified.status,
      amountCents: verified.amountCents,
      paid: verified.paid,
      gatewayResponse: verified.gatewayResponse,
      source: 'VERIFY_API',
      mode: verified.mode,
    });

    // M6 notifications only after authoritative apply (skip pure replays).
    if (applied.applied && !applied.replayed) {
      try {
        const { notifyPaymentEvent } = await import('../services/notificationService');
        const intentUid = intent.exists ? String(intent.data()?.uid || uid) : uid;
        if (verified.paid) {
          await notifyPaymentEvent(
            intentUid,
            'PASSENGER',
            'PAYMENT_SUCCESS',
            verified.reference,
            'Your payment was confirmed. Open Elite Go for the receipt when available.'
          );
        } else {
          await notifyPaymentEvent(
            intentUid,
            'PASSENGER',
            'PAYMENT_FAILED',
            verified.reference,
            'Payment was not successful. You can retry from Elite Go.'
          );
        }
      } catch {
        /* never fail verify because of notification */
      }
    }

    res.status(200).json({
      reference: verified.reference,
      providerStatus: verified.status,
      paid: verified.paid,
      amountCents: verified.amountCents,
      currency: verified.currency,
      mode: verified.mode,
      applied: applied.applied,
      replayed: applied.replayed,
      ledgerStatus: applied.status,
      collectedLive: false, // LIVE_CHARGING_ENABLED remains false — never invent live collection
      reason: applied.reason || null,
      note: verified.paid
        ? verified.mode === 'TEST'
          ? 'TEST success recorded. Not live settlement.'
          : 'Provider reports success — live settlement requires LIVE_CHARGING_ENABLED.'
        : 'Payment not successful at provider. Browser return alone is never treated as paid.',
    });
  } catch (err: any) {
    clientError(res, err);
  }
}

/**
 * GET /api/v1/payments/methods — honesty: only methods that can actually process.
 * CASH always; Paystack only when TEST/LIVE callable; Card/PayShap only when readiness says so.
 */
export async function listPaymentMethods(req: AuthenticatedRequest, res: Response): Promise<void> {
  const summary = paystackReadinessSummary();
  const { paymentProviderReadiness } = await import('../platform/paymentProviderReadiness');
  const rails = paymentProviderReadiness();
  const methods: Array<Record<string, unknown>> = [
    {
      id: 'CASH',
      label: 'Cash',
      available: true,
      note: 'Pay the driver on the trip. Platform commission is tracked separately for the driver.',
    },
  ];
  if (summary.mode === 'TEST' || summary.mode === 'LIVE') {
    methods.push({
      id: 'PAYSTACK',
      label: summary.mode === 'TEST' ? 'Card (Paystack TEST)' : 'Card (Paystack)',
      available: true,
      mode: summary.mode,
      liveChargingEnabled: summary.liveChargingEnabled,
      note: summary.note,
    });
  } else {
    methods.push({
      id: 'PAYSTACK',
      label: 'Card (Paystack)',
      available: false,
      mode: summary.mode,
      note: summary.note,
    });
  }
  // Do not advertise Card/PayShap as selectable unless live/sandbox path is actually usable for trips.
  if (rails.rails.CARD.mode === 'LIVE_ENABLED') {
    methods.push({ id: 'CARD', label: 'Card', available: true, mode: rails.rails.CARD.mode });
  }
  if (rails.rails.PAYSHAP.mode === 'LIVE_ENABLED') {
    methods.push({ id: 'PAYSHAP', label: 'PayShap', available: true, mode: rails.rails.PAYSHAP.mode });
  }
  res.status(200).json({
    methods: methods.filter((m) => m.available === true || m.id === 'PAYSTACK'),
    liveChargingEnabled: summary.liveChargingEnabled,
    note: 'Unavailable rails are omitted or marked available=false. Client must not invent payment success.',
  });
}
