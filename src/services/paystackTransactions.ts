/**
 * Persist Paystack transaction intents and webhook/verify outcomes.
 * Idempotent on reference + event id. Never invents success without provider evidence.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';

export type PaystackTxStatus =
  | 'INITIALIZED'
  | 'PENDING'
  | 'SUCCESS'
  | 'FAILED'
  | 'ABANDONED'
  | 'REVERSED';

const COL = 'paystack_transactions';
const EVENTS = 'paystack_webhook_events';

export async function createPaystackIntent(input: {
  reference: string;
  uid: string;
  email: string;
  amountCents: number;
  currency: 'ZAR';
  mode: 'TEST' | 'LIVE';
  tripId?: string | null;
  purpose: string;
  accessCode: string;
  authorizationUrl: string;
  idempotencyKey: string;
}): Promise<{ created: boolean; doc: FirebaseFirestore.DocumentData }> {
  const ref = db.collection(COL).doc(input.reference);
  return db.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) {
      return { created: false, doc: existing.data()! };
    }
    const byIdem = await db
      .collection(COL)
      .where('uid', '==', input.uid)
      .where('idempotencyKey', '==', input.idempotencyKey)
      .limit(1)
      .get();
    if (!byIdem.empty) {
      const d = byIdem.docs[0];
      return { created: false, doc: { reference: d.id, ...d.data() } };
    }
    const doc = {
      reference: input.reference,
      uid: input.uid,
      email: input.email,
      amountCents: input.amountCents,
      currency: input.currency,
      mode: input.mode,
      purpose: input.purpose,
      tripId: input.tripId || null,
      accessCode: input.accessCode,
      authorizationUrl: input.authorizationUrl,
      idempotencyKey: input.idempotencyKey,
      status: 'INITIALIZED' as PaystackTxStatus,
      provider: 'PAYSTACK',
      collectedLive: false,
      liveChargingEnabledAtInit: LIVE_CHARGING_ENABLED,
      createdAtMs: Date.now(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      verifiedAt: null,
      webhookAt: null,
      providerStatus: null,
      gatewayResponse: null,
    };
    tx.set(ref, doc);
    return { created: true, doc };
  });
}

export async function applyPaystackVerification(input: {
  reference: string;
  providerStatus: string;
  amountCents: number;
  paid: boolean;
  gatewayResponse: string | null;
  source: 'VERIFY_API' | 'WEBHOOK';
  eventId?: string | null;
  mode: 'TEST' | 'LIVE';
  currency?: string | null;
}): Promise<{ applied: boolean; replayed: boolean; status: PaystackTxStatus; reason?: string }> {
  const ref = db.collection(COL).doc(input.reference);

  const eventRef = input.eventId
    ? db.collection(EVENTS).doc(String(input.eventId).slice(0, 128))
    : null;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (eventRef) {
      const prior = await tx.get(eventRef);
      if (prior.exists) {
        return {
          applied: false,
          replayed: true,
          status: (snap.data()?.status as PaystackTxStatus) || 'PENDING',
          reason: 'EVENT_ALREADY_PROCESSED',
        };
      }
    }
    if (!snap.exists) {
      // Persist orphan verify for audit — do not invent trip settlement.
      tx.set(ref, {
        reference: input.reference,
        status: input.paid ? 'SUCCESS' : 'FAILED',
        amountCents: input.amountCents,
        providerStatus: input.providerStatus,
        gatewayResponse: input.gatewayResponse,
        mode: input.mode,
        provider: 'PAYSTACK',
        collectedLive: false,
        orphan: true,
        source: input.source,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        verifiedAt: FieldValue.serverTimestamp(),
      });
      if (input.eventId) {
        tx.set(db.collection(EVENTS).doc(String(input.eventId).slice(0, 128)), {
          reference: input.reference,
          processedAt: FieldValue.serverTimestamp(),
          source: input.source,
        });
      }
      return {
        applied: true,
        replayed: false,
        status: (input.paid ? 'SUCCESS' : 'FAILED') as PaystackTxStatus,
        reason: 'ORPHAN_REFERENCE_RECORDED',
      };
    }

    const data = snap.data()!;
    if (data.status === 'SUCCESS' || data.status === 'REVERSED') {
      if (input.eventId) {
        tx.set(db.collection(EVENTS).doc(String(input.eventId).slice(0, 128)), {
          reference: input.reference,
          processedAt: FieldValue.serverTimestamp(),
          source: input.source,
          replayed: true,
        });
      }
      return { applied: false, replayed: true, status: data.status as PaystackTxStatus };
    }

    if (Number(data.amountCents) !== Number(input.amountCents) && input.paid) {
      tx.update(ref, {
        status: 'FAILED',
        providerStatus: input.providerStatus,
        gatewayResponse: 'AMOUNT_MISMATCH',
        updatedAt: FieldValue.serverTimestamp(),
        lastError: `expected ${data.amountCents} got ${input.amountCents}`,
      });
      return { applied: true, replayed: false, status: 'FAILED', reason: 'AMOUNT_MISMATCH' };
    }

    const expectedCurrency = String(data.currency || 'ZAR').toUpperCase();
    const reportedCurrency = input.currency ? String(input.currency).trim().toUpperCase() : null;
    if (input.paid && reportedCurrency && reportedCurrency !== expectedCurrency) {
      tx.update(ref, {
        status: 'FAILED',
        providerStatus: input.providerStatus,
        gatewayResponse: 'CURRENCY_MISMATCH',
        updatedAt: FieldValue.serverTimestamp(),
        lastError: `expected ${expectedCurrency} got ${reportedCurrency}`,
      });
      return { applied: true, replayed: false, status: 'FAILED', reason: 'CURRENCY_MISMATCH' };
    }

    const next: PaystackTxStatus = input.paid
      ? 'SUCCESS'
      : String(input.providerStatus).toLowerCase() === 'abandoned'
        ? 'ABANDONED'
        : 'FAILED';

    // Settlement honesty: test success is recorded; live collection only when gate + LIVE mode.
    const collectedLive = Boolean(
      input.paid && input.mode === 'LIVE' && LIVE_CHARGING_ENABLED && data.mode === 'LIVE'
    );

    tx.update(ref, {
      status: next,
      providerStatus: input.providerStatus,
      gatewayResponse: input.gatewayResponse,
      collectedLive,
      source: input.source,
      updatedAt: FieldValue.serverTimestamp(),
      verifiedAt: FieldValue.serverTimestamp(),
      ...(input.source === 'WEBHOOK' ? { webhookAt: FieldValue.serverTimestamp() } : {}),
    });

    if (input.eventId) {
      tx.set(db.collection(EVENTS).doc(String(input.eventId).slice(0, 128)), {
        reference: input.reference,
        processedAt: FieldValue.serverTimestamp(),
        source: input.source,
        status: next,
        collectedLive,
      });
    }

    // Optional trip annotation — never mark UNPAID→PAID live without collectedLive.
    if (data.tripId && input.paid) {
      const tripRef = db.collection('trips').doc(String(data.tripId));
      tx.set(
        tripRef,
        {
          paymentProvider: 'PAYSTACK',
          paymentReference: input.reference,
          paymentStatus: collectedLive ? 'PAID' : 'PAYSTACK_TEST_SUCCESS',
          paymentSandbox: !collectedLive,
          paymentSandboxNote: collectedLive
            ? null
            : 'Paystack TEST/sandbox success — not live settlement',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return { applied: true, replayed: false, status: next };
  });
}
