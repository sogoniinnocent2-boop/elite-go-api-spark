/**
 * Authenticated Paystack initialize + verify (TEST MODE first).
 * Public browser callback verifies server-side — never trusts the redirect alone.
 * Client never receives the secret key — only access_code / authorization_url.
 */
import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  initializePaystackTransaction,
  newPaystackReference,
  paystackReadinessSummary,
  resolvePaystackMode,
  verifyPaystackTransaction,
} from '../platform/paystackProvider';
import { createPaystackIntent, applyPaystackVerification } from '../services/paystackTransactions';
import { db } from '../config/firebase';
import { amountDueCents } from '../services/pricing/tripFinancials';
import { creditEliteTopUpForReference, ELITE_PAY_TOPUP_PURPOSE } from '../services/elitePay/elitePayService';

import {
  assertNoRawCardCredentials,
  listPassengerPaymentMethods,
  validateCardEligibilityForTrip,
} from '../services/cardPaymentEligibilityService';

function frontendReturnBase(): string {
  const configured = String(process.env.PAYSTACK_FRONTEND_RETURN_URL || '').trim();
  if (configured) return configured.replace(/\/$/, '');
  return 'https://elitego-staging.web.app';
}

/**
 * GET /api/v1/payments/paystack/callback
 * Public Paystack browser return URL. Query: reference | trxref.
 * Always verifies with Paystack API before any SUCCESS ledger write, then redirects to the web app.
 */
export async function paystackBrowserCallback(req: Request, res: Response): Promise<void> {
  const reference = String(req.query.reference || req.query.trxref || '').trim();
  const base = frontendReturnBase();
  const redirect = (params: Record<string, string>) => {
    const q = new URLSearchParams(params);
    // Passenger wallet / trip surfaces can read these query flags without inventing paid state.
    res.redirect(302, `${base}/passenger?${q.toString()}`);
  };

  if (!reference) {
    redirect({ payment: 'error', code: 'MISSING_REFERENCE' });
    return;
  }

  const mode = resolvePaystackMode();
  if (mode === 'DISABLED' || mode === 'LIVE_BLOCKED') {
    redirect({ payment: 'error', code: 'PAYSTACK_NOT_CONFIGURED', reference });
    return;
  }

  try {
    const verified = await verifyPaystackTransaction(reference);
    const applied = await applyPaystackVerification({
      reference: verified.reference,
      providerStatus: verified.status,
      amountCents: verified.amountCents,
      paid: verified.paid,
      gatewayResponse: verified.gatewayResponse,
      source: 'VERIFY_API',
      mode: verified.mode,
      currency: verified.currency,
      eventId: `callback:${verified.reference}:${verified.status}`,
    });

    try {
      await creditEliteTopUpForReference(verified.reference);
    } catch {
      /* top-up retry via webhook / verify API */
    }

    if (verified.paid && applied.status === 'SUCCESS') {
      redirect({
        payment: 'success',
        reference: verified.reference,
        status: applied.status,
        mode: verified.mode,
        note: verified.mode === 'TEST' ? 'test_not_live_settlement' : 'verified',
      });
      return;
    }

    const st = String(verified.status || '').toLowerCase();
    if (st === 'abandoned') {
      redirect({ payment: 'abandoned', reference: verified.reference, status: applied.status });
      return;
    }
    if (st === 'ongoing' || st === 'pending' || st === 'processing') {
      redirect({ payment: 'pending', reference: verified.reference, status: applied.status });
      return;
    }
    redirect({
      payment: 'failed',
      reference: verified.reference,
      status: applied.status,
      providerStatus: verified.status,
    });
  } catch (err: any) {
    redirect({
      payment: 'error',
      reference,
      code: String(err?.code || 'VERIFY_FAILED').slice(0, 64),
    });
  }
}

function clientError(res: Response, err: any) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  res.status(status).json({
    error: err?.message || 'Paystack error',
    code: err?.code || 'PAYSTACK_ERROR',
    ...(err?.details && typeof err.details === 'object' ? err.details : {}),
  });
}

/** GET /api/v1/payments/paystack/status — no secrets. */
export async function getPaystackStatus(_req: AuthenticatedRequest, res: Response): Promise<void> {
  res.status(200).json(paystackReadinessSummary());
}

/** GET /api/v1/payments/cards — list passenger's safe tokenized cards (no PAN/CVV). */
export async function listSavedCards(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const fareCents = Math.max(0, Math.round(Number(req.query?.fareCents || 0)));
    const summary = paystackReadinessSummary();
    const cards = await listPassengerPaymentMethods(uid, fareCents);
    res.status(200).json({
      cards,
      providerAvailable: summary.mode === 'TEST' || summary.mode === 'LIVE',
      mode: summary.mode,
      balanceCheckMode: 'PROVIDER_AUTHORIZATION',
      canReadLiveBankBalance: false,
      note: 'Card eligibility is verified server-side via payment method checks and provider authorization.',
    });
  } catch (err: any) {
    clientError(res, err);
  }
}

/**
 * POST /api/v1/payments/cards/validate
 * Server-authoritative pre-booking eligibility & zero-balance check.
 */
export async function validateCardPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid || req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    assertNoRawCardCredentials(req.body);
    const fareCents =
      typeof req.body?.fareCents === 'number'
        ? Math.max(0, Math.round(req.body.fareCents))
        : typeof req.body?.fareEstimate === 'number'
          ? Math.max(0, Math.round(req.body.fareEstimate * 100))
          : 0;
    const result = await validateCardEligibilityForTrip({
      passengerUid: uid,
      fareCents,
      paymentMethodId: req.body?.paymentMethodId ? String(req.body.paymentMethodId) : null,
      paymentAuthorizationReference: req.body?.paymentAuthorizationReference
        ? String(req.body.paymentAuthorizationReference)
        : null,
      idempotencyKey: req.body?.idempotencyKey ? String(req.body.idempotencyKey) : null,
      throwOnIneligible: false,
    });
    res.status(result.eligible ? 200 : result.status).json(result);
  } catch (err: any) {
    clientError(res, err);
  }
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
    assertNoRawCardCredentials(req.body);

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

    // Amount authority: for a trip, the server charges what the passenger owes (agreed fare + waiting
    // charges − promotion discount); the client amount is ignored.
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
      const due = amountDueCents(t);
      if (due > 0) finalAmount = due;

      const prior = await db
        .collection('paystack_transactions')
        .where('uid', '==', uid)
        .where('tripId', '==', tripId)
        .get();
      const alreadyPaid =
        t.paymentStatus === 'PAID' ||
        t.paymentStatus === 'PAYSTACK_TEST_SUCCESS' ||
        prior.docs.some((d) => d.data().status === 'SUCCESS');
      if (alreadyPaid) {
        res.status(409).json({ error: 'This trip is already paid.', code: 'ALREADY_PAID' });
        return;
      }
      const open = prior.docs.find((d) => {
        const p = d.data();
        return (p.status === 'INITIALIZED' || p.status === 'PENDING') && p.amountCents === finalAmount;
      });
      if (open) {
        const p = open.data();
        res.status(200).json({
          created: false,
          replayed: true,
          provider: 'PAYSTACK',
          mode: p.mode,
          reference: open.id,
          accessCode: p.accessCode,
          authorizationUrl: p.authorizationUrl,
          amountCents: p.amountCents,
          currency: 'ZAR',
          collectedLive: false,
          note: 'Existing payment for this trip resumed — no duplicate charge was created.',
        });
        return;
      }
    }
    if (!Number.isInteger(finalAmount) || finalAmount <= 0) {
      res.status(400).json({ error: 'A positive amount in cents is required.', code: 'INVALID_AMOUNT' });
      return;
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
    const { classifyPaystackFailure } = await import('../platform/paystackProvider');
    const failureInfo = verified.paid
      ? null
      : classifyPaystackFailure(verified.gatewayResponse, verified.status);
    const applied = await applyPaystackVerification({
      reference: verified.reference,
      providerStatus: verified.status,
      amountCents: verified.amountCents,
      paid: verified.paid,
      gatewayResponse: verified.gatewayResponse,
      source: 'VERIFY_API',
      mode: verified.mode,
      currency: verified.currency,
    });

    // Elite Pay top-up: credit only from the verified SUCCESS record; idempotent, so safe on every verify.
    let eliteTopUp: Record<string, unknown> = { credited: false };
    try {
      eliteTopUp = await creditEliteTopUpForReference(verified.reference);
    } catch (err: any) {
      eliteTopUp = { credited: false, reason: 'TOPUP_CREDIT_PENDING', detail: String(err?.code || 'ERROR') };
    }

    // Elite Pay top-ups notify from their own path (credit / failure) so the passenger gets one message.
    const isTopUp = intent.exists && intent.data()?.purpose === ELITE_PAY_TOPUP_PURPOSE;
    if (isTopUp && !eliteTopUp.credited) {
      try {
        const { notifyEliteTopUpFailedIfApplicable } = await import('../services/elitePay/elitePayNotifications');
        await notifyEliteTopUpFailedIfApplicable(verified.reference);
      } catch {
        /* never fail verify because of notification */
      }
    }

    // M6 notifications only after authoritative apply (skip pure replays).
    if (applied.applied && !applied.replayed && !isTopUp) {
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
      eliteTopUp,
      collectedLive: false, // LIVE_CHARGING_ENABLED remains false — never invent live collection
      reason: applied.reason || null,
      failureCode: failureInfo?.code ?? null,
      note: verified.paid
        ? verified.mode === 'TEST'
          ? 'TEST success recorded. Not live settlement.'
          : 'Provider reports success — live settlement requires LIVE_CHARGING_ENABLED.'
        : failureInfo?.userMessage ||
          'We could not authorize your selected card. Please check your payment method or try another card.',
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
  // Optional per-use-case catalogue (additive; `methods` above is unchanged for existing clients).
  const { buildCatalogue, isPaymentUseCase } = await import('../services/payments/paymentMethodCatalogue');
  const requestedUseCase = String((req.query as Record<string, unknown>)?.useCase ?? '').toUpperCase();
  const catalogue = isPaymentUseCase(requestedUseCase)
    ? buildCatalogue(requestedUseCase, {
        paystackMode: summary.mode,
        liveChargingEnabled: summary.liveChargingEnabled,
        payshapLive: rails.rails.PAYSHAP.mode === 'LIVE_ENABLED',
        sandboxPilot: !!process.env.FIRESTORE_EMULATOR_HOST || process.env.USE_EMULATOR === 'true',
      })
    : null;
  res.status(200).json({
    methods: methods.filter((m) => m.available === true || m.id === 'PAYSTACK'),
    catalogue,
    liveChargingEnabled: summary.liveChargingEnabled,
    note: 'Unavailable rails are omitted or marked available=false. Client must not invent payment success.',
  });
}
