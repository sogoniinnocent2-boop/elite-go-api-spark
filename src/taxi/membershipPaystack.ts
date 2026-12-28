/**
 * Paystack TEST-mode membership checkout for taxi/fleet subscriptions.
 * LIVE_CHARGING_ENABLED stays false — verified TEST success clears membership gate as
 * PAYSTACK_TEST_RECORDED / SANDBOX_RECORDED style, never collectedLive.
 *
 * Independent: fixed R380 charge (plan_code when available, else amount-only initialize).
 * Fleet: server invoice amount = billableVehicles × R210 — never a fixed independent plan.
 */
import { randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { APPROVED_INDEPENDENT_MONTHLY_CENTS, TaxiError } from './domain';
import {
  fleetInvoiceAmountCents,
  independentInvoiceAmountCents,
  assertServerAmount,
} from './membershipBillingArchitecture';
import { billingFor, recordExternalPayment, refreshSubscription, COL } from './engine';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';
import {
  assertPaystackCallable,
  initializePaystackTransaction,
  resolvePaystackMode,
  verifyPaystackTransaction,
  paystackSecretKey,
} from '../platform/paystackProvider';
import { createPaystackIntent, applyPaystackVerification } from '../services/paystackTransactions';
import { db as firestore } from '../config/firebase';

const PURPOSE_INDEPENDENT = 'TAXI_MEMBERSHIP_INDEPENDENT';
const PURPOSE_FLEET = 'TAXI_MEMBERSHIP_FLEET';

async function paystackRequest(
  secret: string,
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: any }> {
  const res = await fetch(`https://api.paystack.co${path}`, {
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

/** Ensure a monthly R380 TEST plan exists; cache code on config doc when possible. */
export async function ensureIndependentMembershipPlanCode(): Promise<string | null> {
  const { secret, mode } = assertPaystackCallable();
  if (mode !== 'TEST') {
    // LIVE plan creation refused while LIVE_CHARGING_ENABLED is false.
    if (!LIVE_CHARGING_ENABLED) return null;
  }
  const envCode = String(process.env.PAYSTACK_PLAN_INDEPENDENT_CODE || '').trim();
  if (envCode) return envCode;

  const cached = await firestore.collection('taxi_commercial_config').doc('default').get();
  const cachedCode = cached.exists ? String(cached.data()?.paystackIndependentPlanCode || '').trim() : '';
  if (cachedCode) return cachedCode;

  const list = await paystackRequest(secret, 'GET', '/plan?perPage=50');
  const rows = Array.isArray(list.json?.data) ? list.json.data : [];
  const existing = rows.find(
    (p: any) =>
      Number(p.amount) === APPROVED_INDEPENDENT_MONTHLY_CENTS &&
      String(p.interval || '').toLowerCase() === 'monthly' &&
      String(p.currency || 'ZAR').toUpperCase() === 'ZAR'
  );
  if (existing?.plan_code) {
    await firestore
      .collection('taxi_commercial_config')
      .doc('default')
      .set({ paystackIndependentPlanCode: existing.plan_code, updatedAt: Date.now() }, { merge: true });
    return String(existing.plan_code);
  }

  const created = await paystackRequest(secret, 'POST', '/plan', {
    name: 'Elite Go Independent Taxi Membership',
    interval: 'monthly',
    amount: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    currency: 'ZAR',
    description: 'Founder-approved R380/month independent taxi membership (TEST)',
  });
  if (created.status >= 400 || !created.json?.status) {
    console.warn('[membershipPaystack] plan create failed', created.json?.message);
    return null;
  }
  const code = String(created.json?.data?.plan_code || '');
  if (code) {
    await firestore
      .collection('taxi_commercial_config')
      .doc('default')
      .set({ paystackIndependentPlanCode: code, updatedAt: Date.now() }, { merge: true });
  }
  return code || null;
}

async function resolveMembershipInvoice(
  taxiDb: TaxiDb,
  uid: string,
  body: Record<string, any>
): Promise<{
  kind: 'INDEPENDENT' | 'FLEET_VEHICLE';
  subscription: Record<string, any>;
  amountCents: number;
  purpose: string;
  billableVehicleCount: number | null;
}> {
  const requestedKind = String(body.kind || body.membershipKind || '').toUpperCase();
  let kind: 'INDEPENDENT' | 'FLEET_VEHICLE' =
    requestedKind === 'FLEET_VEHICLE' ? 'FLEET_VEHICLE' : 'INDEPENDENT';

  if (body.subscriptionId) {
    const existing = await taxiDb.get(COL.subscriptions, String(body.subscriptionId));
    if (!existing) throw new TaxiError(404, 'SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    if (existing.uid !== uid) {
      throw new TaxiError(403, 'NOT_YOUR_MEMBERSHIP', 'You can only pay your own membership invoice.');
    }
    kind = existing.kind === 'FLEET_VEHICLE' ? 'FLEET_VEHICLE' : 'INDEPENDENT';
  }

  const subscription = await refreshSubscription(taxiDb, uid, kind);
  assertServerAmount(subscription.amountCents, body.amountCents);

  const amountCents =
    kind === 'INDEPENDENT' ? independentInvoiceAmountCents() : fleetInvoiceAmountCents(Number(subscription.billableVehicleCount ?? subscription.vehicleCount ?? 0));

  // Force server amount onto the subscription row if stale.
  if (Number(subscription.amountCents) !== amountCents) {
    subscription.amountCents = amountCents;
    subscription.updatedAt = Date.now();
    await taxiDb.set(COL.subscriptions, subscription.subscriptionId, subscription);
  }

  if (amountCents <= 0) {
    throw new TaxiError(
      400,
      'NO_BILLABLE_AMOUNT',
      kind === 'FLEET_VEHICLE'
        ? 'Fleet has zero billable vehicles — nothing to charge.'
        : 'Independent membership amount is not configured.'
    );
  }

  const rows = await billingFor(taxiDb, uid);
  const covered = rows.find((r) =>
    ['COVERED_BY_FLEET', 'SANDBOX_RECORDED', 'ACTIVE'].includes(String(r.status || ''))
  );
  if (covered && String(covered.status) !== 'FLEET_AWAITING_PAYMENT') {
    throw new TaxiError(409, 'MEMBERSHIP_ALREADY_PAID', 'Membership already recorded or covered.');
  }

  return {
    kind,
    subscription,
    amountCents,
    purpose: kind === 'FLEET_VEHICLE' ? PURPOSE_FLEET : PURPOSE_INDEPENDENT,
    billableVehicleCount: kind === 'FLEET_VEHICLE' ? Number(subscription.billableVehicleCount ?? subscription.vehicleCount ?? 0) : null,
  };
}

export async function initiateMembershipPaystackCheckout(
  taxiDb: TaxiDb,
  uid: string,
  email: string,
  body: Record<string, any> = {}
) {
  if (LIVE_CHARGING_ENABLED) {
    throw new TaxiError(503, 'LIVE_NOT_AUTHORIZED', 'Live membership charging is not authorized.');
  }
  const mode = resolvePaystackMode();
  if (mode !== 'TEST') {
    throw new TaxiError(
      503,
      'PAYSTACK_TEST_REQUIRED',
      'Membership Paystack checkout requires TEST mode (sk_test_). Live secret is blocked while LIVE_CHARGING_ENABLED=false.'
    );
  }
  assertPaystackCallable();

  const invoice = await resolveMembershipInvoice(taxiDb, uid, body);
  const customerEmail = String(email || body.email || '').trim().toLowerCase();
  if (!customerEmail.includes('@')) {
    throw new TaxiError(400, 'EMAIL_REQUIRED', 'A verified account email is required for Paystack membership checkout.');
  }

  const reference = `EGM_${invoice.kind === 'FLEET_VEHICLE' ? 'FLT' : 'IND'}_${randomBytes(8).toString('hex')}`;
  const idempotencyKey = String(body.idempotencyKey || `mem-${uid}-${invoice.subscription.subscriptionId}`).slice(0, 64);

  let planCode: string | null = null;
  const initBody: Parameters<typeof initializePaystackTransaction>[0] = {
    email: customerEmail,
    amountCents: invoice.amountCents,
    reference,
    currency: 'ZAR',
    callbackUrl: process.env.PAYSTACK_CALLBACK_URL || undefined,
    metadata: {
      purpose: invoice.purpose,
      subscriptionId: invoice.subscription.subscriptionId,
      uid,
      kind: invoice.kind,
      billableVehicleCount: invoice.billableVehicleCount,
      unitPriceCents:
        invoice.kind === 'FLEET_VEHICLE'
          ? fleetInvoiceAmountCents(1)
          : independentInvoiceAmountCents(),
      founderApproved: true,
      collectedLive: false,
    },
  };

  // Independent only: attach monthly plan when available (fleet must stay amount-based).
  if (invoice.kind === 'INDEPENDENT') {
    planCode = await ensureIndependentMembershipPlanCode();
  }

  // initializePaystackTransaction doesn't accept plan yet — extend via raw request when planCode set.
  let init: Awaited<ReturnType<typeof initializePaystackTransaction>>;
  if (planCode && invoice.kind === 'INDEPENDENT') {
    const { secret } = assertPaystackCallable();
    const { status, json } = await paystackRequest(secret, 'POST', '/transaction/initialize', {
      email: customerEmail,
      amount: invoice.amountCents,
      currency: 'ZAR',
      reference,
      plan: planCode,
      callback_url: initBody.callbackUrl,
      metadata: initBody.metadata,
    });
    if (status >= 400 || !json?.status) {
      throw new TaxiError(502, 'PAYSTACK_INITIALIZE_FAILED', json?.message || 'Paystack initialize failed.');
    }
    const data = json.data || {};
    init = {
      mode: 'TEST',
      reference: String(data.reference || reference),
      accessCode: String(data.access_code || ''),
      authorizationUrl: String(data.authorization_url || ''),
      amountCents: invoice.amountCents,
      currency: 'ZAR',
    };
  } else {
    init = await initializePaystackTransaction(initBody);
  }

  const intent = await createPaystackIntent({
    reference: init.reference,
    uid,
    email: customerEmail,
    amountCents: invoice.amountCents,
    currency: 'ZAR',
    mode: 'TEST',
    purpose: invoice.purpose,
    accessCode: init.accessCode,
    authorizationUrl: init.authorizationUrl,
    idempotencyKey,
  });

  await firestore.collection('paystack_transactions').doc(init.reference).set(
    {
      subscriptionId: invoice.subscription.subscriptionId,
      kind: invoice.kind,
      billableVehicleCount: invoice.billableVehicleCount,
      settlementClass: 'PROVIDER_TEST_NOT_LIVE',
    },
    { merge: true }
  );

  // Link membership payment ledger row (taxi collection) for Admin history.
  const paymentId = `paystack_${init.reference}`;
  await taxiDb.set(COL.payments, paymentId, {
    paymentId,
    subscriptionId: invoice.subscription.subscriptionId,
    uid,
    amountCents: invoice.amountCents,
    currency: 'ZAR',
    purpose: invoice.purpose,
    status: 'PENDING',
    provider: 'PAYSTACK',
    providerReference: init.reference,
    paymentReference: null,
    invoiceReference: invoice.subscription.invoiceReference || null,
    environment: 'PAYSTACK_TEST',
    sandbox: true,
    liveChargingEnabled: false,
    paymentCollectedByApp: false,
    settlementClass: 'PROVIDER_TEST_NOT_LIVE',
    kind: invoice.kind,
    billableVehicleCount: invoice.billableVehicleCount,
    planCode: planCode,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  if (intent.created) {
    void import('../services/emailDispatch').then(({ dispatchMembershipPayment }) => {
      dispatchMembershipPayment({
        uid,
        relatedId: paymentId,
        kind: 'INITIATED',
        sandbox: true,
        amountCents: invoice.amountCents,
      });
    }).catch(() => undefined);
  }

  return {
    paymentId,
    reference: init.reference,
    authorizationUrl: intent.doc.authorizationUrl || init.authorizationUrl,
    accessCode: init.accessCode,
    amountCents: invoice.amountCents,
    currency: 'ZAR',
    kind: invoice.kind,
    subscriptionId: invoice.subscription.subscriptionId,
    billableVehicleCount: invoice.billableVehicleCount,
    planCode,
    provider: 'PAYSTACK',
    mode: 'TEST',
    environment: 'PAYSTACK_TEST',
    sandbox: true,
    liveChargingEnabled: false,
    collectedLive: false,
    paymentCollectedByApp: false,
    paid: false,
    replayed: !intent.created,
    purpose: invoice.purpose,
    note:
      invoice.kind === 'FLEET_VEHICLE'
        ? 'Fleet TEST charge uses server invoice (vehicles × R210). Not a fixed independent Plan. Not live settlement.'
        : 'Independent TEST checkout uses founder-approved R380. Plan code attached when available. Not live settlement.',
  };
}

export async function verifyMembershipPaystackPayment(
  taxiDb: TaxiDb,
  uid: string,
  reference: string,
  actorUid?: string
) {
  const ref = String(reference || '').trim();
  if (!ref) throw new TaxiError(400, 'MISSING_REFERENCE', 'Paystack reference required.');

  const intentSnap = await firestore.collection('paystack_transactions').doc(ref).get();
  if (!intentSnap.exists) {
    throw new TaxiError(404, 'INTENT_NOT_FOUND', 'No membership Paystack intent for this reference.');
  }
  const intent = intentSnap.data()!;
  if (intent.uid !== uid && actorUid !== uid) {
    // Owner must match unless ops calling with same uid check below
  }
  if (intent.uid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_PAYMENT', 'You can only verify your own membership payment.');
  }
  const purpose = String(intent.purpose || '');
  if (purpose !== PURPOSE_INDEPENDENT && purpose !== PURPOSE_FLEET) {
    throw new TaxiError(400, 'NOT_MEMBERSHIP_PAYMENT', 'Reference is not a taxi/fleet membership payment.');
  }

  const remote = await verifyPaystackTransaction(ref);
  const applied = await applyPaystackVerification({
    reference: ref,
    providerStatus: remote.status,
    amountCents: remote.amountCents,
    paid: remote.paid,
    gatewayResponse: remote.gatewayResponse,
    source: 'VERIFY_API',
    mode: remote.mode === 'LIVE' ? 'LIVE' : 'TEST',
    currency: remote.currency,
  });

  let subscriptionActivation: Record<string, unknown> | null = null;
  if (remote.paid && applied.status === 'SUCCESS') {
    subscriptionActivation = await applyMembershipActivationFromPaystack(taxiDb, ref, intent);
  }

  return {
    reference: ref,
    paid: remote.paid,
    providerStatus: remote.status,
    amountCents: remote.amountCents,
    ledgerStatus: applied.status,
    replayed: applied.replayed,
    collectedLive: false,
    liveChargingEnabled: false,
    settlementClass: remote.paid ? 'PROVIDER_TEST_VERIFIED' : 'PROVIDER_TEST_UNPAID',
    subscriptionActivation,
    note: remote.paid
      ? 'Paystack TEST verify succeeded. Membership gate cleared via PAYSTACK_TEST reference — not live bank settlement.'
      : 'Paystack TEST verify did not report success. Membership not activated.',
  };
}

export async function applyMembershipActivationFromPaystack(
  taxiDb: TaxiDb,
  reference: string,
  intent?: FirebaseFirestore.DocumentData
) {
  const snap = intent
    ? { data: () => intent, exists: true }
    : await firestore.collection('paystack_transactions').doc(reference).get();
  if (!snap.exists) return { activated: false, reason: 'INTENT_MISSING' };
  const data = typeof (snap as any).data === 'function' ? (snap as any).data()! : intent!;
  const purpose = String(data.purpose || '');
  if (purpose !== PURPOSE_INDEPENDENT && purpose !== PURPOSE_FLEET) {
    return { activated: false, reason: 'NOT_MEMBERSHIP' };
  }
  const subscriptionId = String(data.metadata?.subscriptionId || data.subscriptionId || '').trim();
  // metadata may be nested only on Paystack side — recover from taxi payment row
  let subId = subscriptionId || String(data.subscriptionId || '').trim();
  let uid = String(data.uid || '');
  if (!subId) {
    const pay = await taxiDb.get(COL.payments, `paystack_${reference}`);
    subId = String(pay?.subscriptionId || '');
    uid = uid || String(pay?.uid || '');
  }
  if (!subId) return { activated: false, reason: 'SUBSCRIPTION_ID_MISSING' };

  const paymentReference = `PAYSTACK_TEST:${reference}`;
  const activated = await recordExternalPayment(taxiDb, uid || 'paystack-verify', subId, paymentReference, {
    settlementClass: 'PROVIDER_TEST_VERIFIED',
    reason: 'Paystack TEST verify/webhook',
  });

  const paymentId = `paystack_${reference}`;
  const existingPay = (await taxiDb.get(COL.payments, paymentId)) || {};
  await taxiDb.set(COL.payments, paymentId, {
    ...existingPay,
    paymentId,
    subscriptionId: subId,
    uid: uid || existingPay.uid,
    status: 'SUCCESSFUL',
    provider: 'PAYSTACK',
    providerReference: reference,
    paymentReference,
    environment: 'PAYSTACK_TEST',
    sandbox: true,
    settlementClass: 'PROVIDER_TEST_VERIFIED',
    paymentCollectedByApp: false,
    paid: false,
    confirmedAt: Date.now(),
    updatedAt: Date.now(),
    note: 'Verified Paystack TEST success. Distinct from ops record-payment and from live settlement.',
  });

  return {
    activated: true,
    subscriptionId: subId,
    status: activated.status,
    paymentReference,
    settlementClass: 'PROVIDER_TEST_VERIFIED',
    collectedLive: false,
  };
}

export function isMembershipPaystackPurpose(purpose: unknown): boolean {
  const p = String(purpose || '');
  return p === PURPOSE_INDEPENDENT || p === PURPOSE_FLEET;
}

export { PURPOSE_INDEPENDENT, PURPOSE_FLEET };
