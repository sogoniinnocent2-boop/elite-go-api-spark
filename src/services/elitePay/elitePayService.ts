/**
 * Elite Pay — the passenger token wallet (M22.4 / M11 Stage 4).
 *
 * Money model (all integer cents; 1 token = R2.50 = 250 cents):
 *  - purchasedCents  tokens bought with a verified card top-up (and refunds of token rides)
 *  - promoCents      promotional tokens (never mixed with purchased tokens in any figure shown)
 *  - heldPurchasedCents / heldPromoCents  reservations for trips that are booked but not yet completed
 *  - available = purchased + promo − held
 *
 * Rules enforced here, inside Firestore transactions:
 *  - a booking places a HOLD for the passenger payable amount; no balance can go negative;
 *  - completion CAPTURES the hold, releases any excess and charges any extra (e.g. waiting time)
 *    from free balance; if free balance cannot cover the extra, the shortfall is recorded, never hidden;
 *  - cancellation / expiry RELEASES the hold;
 *  - every movement appends one ledger row whose id is an idempotency key (create-only), so a retried
 *    webhook, a retried completion or a double tap cannot move money twice;
 *  - top-ups are credited only from a Paystack SUCCESS record whose amount matches the server-computed
 *    token price (the passenger never chooses the price).
 *
 * Trip revenue split (R0.50 token fee, commission, driver net) is NOT computed here — it stays in the
 * single trip financial engine (tripFinancials.computeTripFinancials). This module only moves wallet value.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import { collectAll } from '../firestoreScan';
import { TOKEN_VALUE_CENTS, MAX_TOKENS_PER_PURCHASE } from '../pricing/tokenEconomics';
import { initializePaystackTransaction, newPaystackReference } from '../../platform/paystackProvider';
import { createPaystackIntent } from '../paystackTransactions';
import { LIVE_CHARGING_ENABLED } from '../../platform/liveGates';

export const ELITE_PAY_TOPUP_PURPOSE = 'ELITE_PAY_TOPUP';
/** Proposed control (owner to confirm): maximum token purchases per passenger in a rolling 24 hours. */
export const ELITE_PAY_DAILY_TOPUP_CAP_CENTS = 500_000; // R5,000 = 2,000 tokens
export const ELITE_PAY_QUICK_PACKS = [5, 10, 20, 50] as const;

const WALLETS = 'elitePayWallets';
const HOLDS = 'elitePayHolds';
const LEDGER = 'elitePayLedger';
const PAYSTACK_TX = 'paystack_transactions';

export type ElitePayLedgerType =
  | 'TOKEN_PURCHASE'
  | 'HOLD'
  | 'HOLD_RELEASE'
  | 'TOKEN_RIDE_DEBIT'
  | 'TOKEN_REFUND'
  | 'ADMIN_ADJUSTMENT';

export type EliteHoldStatus = 'HELD' | 'CAPTURED' | 'RELEASED';

interface WalletDoc {
  purchasedCents?: number;
  promoCents?: number;
  heldPurchasedCents?: number;
  heldPromoCents?: number;
}

interface HoldDoc {
  tripId: string;
  uid: string;
  status: EliteHoldStatus;
  amountCents: number;
  fromPromoCents: number;
  fromPurchasedCents: number;
  consumedCents?: number;
  releasedCents?: number;
  shortfallCents?: number;
  reason?: string | null;
}

export interface EliteWalletView {
  uid: string;
  tokenValueCents: number;
  purchasedCents: number;
  promoCents: number;
  heldCents: number;
  availableCents: number;
  /** Free purchased value after holds (what a passenger can still spend). */
  purchasedAvailableCents: number;
  promoAvailableCents: number;
  /** Tokens = cents / 250, shown with two decimals; never used for money arithmetic. */
  availableTokensDisplay: string;
  sandbox: boolean;
  liveChargingEnabled: boolean;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);

function assertPositiveInt(name: string, v: number): void {
  if (!Number.isInteger(v) || v <= 0) {
    throw Object.assign(new Error(`INVALID_ARGUMENT: ${name} must be a positive integer.`), { status: 400, code: 'INVALID_ARGUMENT' });
  }
}

function freeOf(w: WalletDoc) {
  return {
    promo: n(w.promoCents) - n(w.heldPromoCents),
    purchased: n(w.purchasedCents) - n(w.heldPurchasedCents),
  };
}

/** Promotional tokens are spent first (they expire first); purchased tokens cover the rest. */
export function planEliteSpend(free: { promo: number; purchased: number }, amountCents: number): { fromPromo: number; fromPurchased: number } | null {
  if (amountCents <= 0) return { fromPromo: 0, fromPurchased: 0 };
  if (amountCents > Math.max(0, free.promo) + Math.max(0, free.purchased)) return null;
  const fromPromo = Math.min(Math.max(0, free.promo), amountCents);
  return { fromPromo, fromPurchased: amountCents - fromPromo };
}

function viewOf(uid: string, w: WalletDoc, sandbox: boolean): EliteWalletView {
  const free = freeOf(w);
  const purchasedCents = n(w.purchasedCents);
  const promoCents = n(w.promoCents);
  const heldCents = n(w.heldPurchasedCents) + n(w.heldPromoCents);
  const availableCents = purchasedCents + promoCents - heldCents;
  return {
    uid,
    tokenValueCents: TOKEN_VALUE_CENTS,
    purchasedCents,
    promoCents,
    heldCents,
    availableCents,
    purchasedAvailableCents: Math.max(0, free.purchased),
    promoAvailableCents: Math.max(0, free.promo),
    availableTokensDisplay: (Math.max(0, availableCents) / TOKEN_VALUE_CENTS).toFixed(2),
    sandbox,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
  };
}

function insufficient(availableCents: number, requiredCents: number): Error {
  return Object.assign(
    new Error('FAILED_PRECONDITION: Not enough Elite Pay balance for this ride. Buy more tokens or choose another payment method.'),
    {
      status: 402,
      code: 'INSUFFICIENT_ELITE_PAY_BALANCE',
      details: {
        availableCents,
        requiredCents,
        shortfallCents: Math.max(0, requiredCents - availableCents),
      },
    }
  );
}

/** Sandbox flag: a credit is sandbox unless the provider mode is LIVE and the live gate is on. */
function isSandboxCredit(mode: unknown): boolean {
  return !(mode === 'LIVE' && LIVE_CHARGING_ENABLED);
}

/** A hold with no trip document is an orphan; it is only released after this grace period. */
const ORPHAN_HOLD_GRACE_MS = 15 * 60 * 1000;

/**
 * Self-heal: a hold whose trip is already cancelled or expired must not keep tokens locked, and an
 * orphan hold (no trip document) older than the grace period is released too. A fresh hold with no
 * trip is left alone (booking writes the trip before placing the hold, so this is a race at most).
 * Bounded (20 per read) and best-effort; every release is idempotent.
 */
async function releaseStaleHoldsFor(uid: string): Promise<void> {
  const snap = { docs: await collectAll(db.collection(HOLDS).where('uid', '==', uid).where('status', '==', 'HELD'), { label: 'stale-holds-of-user', ceiling: 5_000 }) };
  const now = Date.now();
  for (const doc of snap.docs) {
    const trip = await db.collection('trips').doc(doc.id).get();
    if (trip.exists) {
      const status = String(trip.data()?.status || '');
      if (status === 'CANCELLED' || status === 'EXPIRED') {
        await releaseEliteHoldForTrip(doc.id, `STALE_HOLD_${status}`).catch(() => undefined);
      }
      continue;
    }
    const createdAtMs = Number(doc.data()?.createdAtMs ?? 0);
    if (createdAtMs > 0 && now - createdAtMs >= ORPHAN_HOLD_GRACE_MS) {
      await releaseEliteHoldForTrip(doc.id, 'STALE_HOLD_ORPHAN').catch(() => undefined);
    }
  }
}

export async function getEliteWallet(uid: string): Promise<EliteWalletView> {
  await releaseStaleHoldsFor(uid).catch(() => undefined);
  const snap = await db.collection(WALLETS).doc(uid).get();
  return viewOf(uid, (snap.data() as WalletDoc) ?? {}, true);
}

/**
 * Reserve the passenger payable for a Elite Pay trip. Idempotent per trip: a second call for a HELD
 * trip returns the existing hold. Throws INSUFFICIENT_ELITE_PAY_BALANCE (402) when free balance is short.
 */
export async function holdEliteFareForTrip(input: { uid: string; tripId: string; amountCents: number }) {
  assertPositiveInt('amountCents', input.amountCents);
  const holdRef = db.collection(HOLDS).doc(input.tripId);
  const walletRef = db.collection(WALLETS).doc(input.uid);
  const ledgerRef = db.collection(LEDGER).doc(`HOLD_${input.tripId}`);

  return db.runTransaction(async (tx) => {
    const holdSnap = await tx.get(holdRef);
    if (holdSnap.exists) {
      const h = holdSnap.data() as HoldDoc;
      if (h.status === 'HELD') return { replayed: true, hold: h };
      throw Object.assign(new Error(`FAILED_PRECONDITION: Elite Pay hold for this trip is already ${h.status}.`), { status: 409, code: 'ELITE_PAY_HOLD_SETTLED' });
    }
    const walletSnap = await tx.get(walletRef);
    const w = (walletSnap.data() as WalletDoc) ?? {};
    const split = planEliteSpend(freeOf(w), input.amountCents);
    if (!split) {
      const view = viewOf(input.uid, w, true);
      throw insufficient(view.availableCents, input.amountCents);
    }
    const now = Date.now();
    const hold: HoldDoc = {
      tripId: input.tripId,
      uid: input.uid,
      status: 'HELD',
      amountCents: input.amountCents,
      fromPromoCents: split.fromPromo,
      fromPurchasedCents: split.fromPurchased,
      consumedCents: 0,
      releasedCents: 0,
      shortfallCents: 0,
      reason: null,
    };
    tx.set(holdRef, { ...hold, createdAtMs: now, updatedAt: now, createdAt: FieldValue.serverTimestamp() });
    tx.set(
      walletRef,
      {
        uid: input.uid,
        purchasedCents: n(w.purchasedCents),
        promoCents: n(w.promoCents),
        heldPurchasedCents: n(w.heldPurchasedCents) + split.fromPurchased,
        heldPromoCents: n(w.heldPromoCents) + split.fromPromo,
        updatedAt: now,
      },
      { merge: true }
    );
    tx.create(ledgerRef, {
      type: 'HOLD',
      uid: input.uid,
      tripId: input.tripId,
      balanceDeltaCents: 0,
      heldDeltaCents: input.amountCents,
      availableDeltaCents: -input.amountCents,
      createdAtMs: now,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { replayed: false, hold };
  });
}

/**
 * Inside a caller's transaction (reads first, writes later): plans the capture of a trip's final
 * passenger payable. Returns `apply()` which performs the writes. Safe to call on a replay: the second
 * call sees status CAPTURED and writes nothing.
 */
export async function prepareEliteCaptureInTx(
  tx: FirebaseFirestore.Transaction,
  input: { uid: string; tripId: string; finalCents: number }
): Promise<{
  replayed: boolean;
  consumedCents: number;
  releasedCents: number;
  shortfallCents: number;
  apply: () => void;
}> {
  assertPositiveInt('finalCents', input.finalCents);
  const holdRef = db.collection(HOLDS).doc(input.tripId);
  const walletRef = db.collection(WALLETS).doc(input.uid);
  const holdSnap = await tx.get(holdRef);
  if (!holdSnap.exists) {
    throw Object.assign(new Error('FAILED_PRECONDITION: No Elite Pay hold exists for this trip.'), { status: 409, code: 'ELITE_PAY_HOLD_MISSING' });
  }
  const hold = holdSnap.data() as HoldDoc;
  if (hold.status === 'CAPTURED') {
    return { replayed: true, consumedCents: hold.consumedCents ?? 0, releasedCents: hold.releasedCents ?? 0, shortfallCents: hold.shortfallCents ?? 0, apply: () => undefined };
  }
  if (hold.status !== 'HELD') {
    throw Object.assign(new Error(`FAILED_PRECONDITION: Elite Pay hold is ${hold.status}, cannot capture.`), { status: 409, code: 'ELITE_PAY_HOLD_SETTLED' });
  }
  const walletSnap = await tx.get(walletRef);
  const w = (walletSnap.data() as WalletDoc) ?? {};

  const H = n(hold.amountCents);
  const hp = n(hold.fromPromoCents);
  const hu = n(hold.fromPurchasedCents);
  const C = input.finalCents;

  // 1) Consume up to the held amount; release the rest of the hold.
  const heldPart = Math.min(C, H);
  const spendPromo = Math.min(hp, heldPart);
  const spendPurchased = heldPart - spendPromo;
  const releasedCents = H - heldPart;

  let promo = n(w.promoCents) - spendPromo;
  let purchased = n(w.purchasedCents) - spendPurchased;
  const heldPromo = n(w.heldPromoCents) - hp;
  const heldPurchased = n(w.heldPurchasedCents) - hu;

  // 2) Extra charge (e.g. waiting time) from free balance only; record any shortfall.
  const wanted = Math.max(0, C - H);
  let usable = 0;
  let extraPromo = 0;
  let extraPurchased = 0;
  if (wanted > 0) {
    const free = { promo: promo - heldPromo, purchased: purchased - heldPurchased };
    usable = Math.min(wanted, Math.max(0, free.promo) + Math.max(0, free.purchased));
    const split = planEliteSpend(free, usable) ?? { fromPromo: 0, fromPurchased: 0 };
    extraPromo = split.fromPromo;
    extraPurchased = split.fromPurchased;
    promo -= extraPromo;
    purchased -= extraPurchased;
  }
  const consumedCents = heldPart + usable;
  const shortfallCents = wanted - usable;

  return {
    replayed: false,
    consumedCents,
    releasedCents,
    shortfallCents,
    apply: () => {
      const now = Date.now();
      tx.set(
        walletRef,
        {
          uid: input.uid,
          promoCents: promo,
          purchasedCents: purchased,
          heldPromoCents: heldPromo,
          heldPurchasedCents: heldPurchased,
          updatedAt: now,
        },
        { merge: true }
      );
      tx.update(holdRef, {
        status: 'CAPTURED',
        consumedCents,
        releasedCents,
        shortfallCents,
        finalCents: C,
        capturedAtMs: now,
        updatedAt: now,
      });
      tx.create(db.collection(LEDGER).doc(`CAPTURE_${input.tripId}`), {
        type: 'TOKEN_RIDE_DEBIT',
        uid: input.uid,
        tripId: input.tripId,
        balanceDeltaCents: -consumedCents,
        heldDeltaCents: -H,
        availableDeltaCents: -consumedCents + H,
        finalPassengerPayableCents: C,
        shortfallCents,
        createdAtMs: now,
        createdAt: FieldValue.serverTimestamp(),
      });
    },
  };
}

/** Release a HELD hold (cancel / expiry). Idempotent; a captured or released hold is left alone. */
export async function releaseEliteHoldForTrip(tripId: string, reason: string): Promise<{ released: boolean; releasedCents: number }> {
  const holdRef = db.collection(HOLDS).doc(tripId);
  return db.runTransaction(async (tx) => {
    const holdSnap = await tx.get(holdRef);
    if (!holdSnap.exists) return { released: false, releasedCents: 0 };
    const hold = holdSnap.data() as HoldDoc;
    if (hold.status !== 'HELD') return { released: false, releasedCents: 0 };
    const walletRef = db.collection(WALLETS).doc(hold.uid);
    const walletSnap = await tx.get(walletRef);
    const w = (walletSnap.data() as WalletDoc) ?? {};
    const now = Date.now();
    tx.set(
      walletRef,
      {
        heldPromoCents: n(w.heldPromoCents) - n(hold.fromPromoCents),
        heldPurchasedCents: n(w.heldPurchasedCents) - n(hold.fromPurchasedCents),
        updatedAt: now,
      },
      { merge: true }
    );
    tx.update(holdRef, { status: 'RELEASED', releasedCents: hold.amountCents, reason, updatedAt: now });
    tx.create(db.collection(LEDGER).doc(`RELEASE_${tripId}`), {
      type: 'HOLD_RELEASE',
      uid: hold.uid,
      tripId,
      balanceDeltaCents: 0,
      heldDeltaCents: -hold.amountCents,
      availableDeltaCents: hold.amountCents,
      reason,
      createdAtMs: now,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { released: true, releasedCents: hold.amountCents };
  });
}

/**
 * Credit a verified top-up. Driven only by the paystack_transactions record (SUCCESS, purpose
 * ELITE_PAY_TOPUP, amount = server price). Create-only ledger row `TOPUP_<reference>` makes it exactly-once.
 */
export async function creditEliteTopUpForReference(reference: string): Promise<{ credited: boolean; replayed?: boolean; reason?: string; tokens?: number; amountCents?: number }> {
  const ref = String(reference || '').trim();
  if (!ref) return { credited: false, reason: 'MISSING_REFERENCE' };
  const intent = await db.collection(PAYSTACK_TX).doc(ref).get();
  if (!intent.exists) return { credited: false, reason: 'NO_INTENT' };
  const d = intent.data()!;
  if (d.purpose !== ELITE_PAY_TOPUP_PURPOSE) return { credited: false, reason: 'NOT_A_TOPUP' };
  if (d.status !== 'SUCCESS') return { credited: false, reason: `NOT_SUCCESSFUL_${String(d.status)}` };
  const amount = Number(d.amountCents);
  if (!Number.isInteger(amount) || amount <= 0 || amount % TOKEN_VALUE_CENTS !== 0) {
    throw Object.assign(new Error('TOPUP_AMOUNT_INVALID'), { status: 409, code: 'TOPUP_AMOUNT_INVALID' });
  }
  const uid = String(d.uid || '');
  if (!uid) throw Object.assign(new Error('TOPUP_UID_MISSING'), { status: 409, code: 'TOPUP_UID_MISSING' });
  const walletRef = db.collection(WALLETS).doc(uid);
  const ledgerRef = db.collection(LEDGER).doc(`TOPUP_${ref}`);
  const result = await db.runTransaction(async (tx) => {
    const existing = await tx.get(ledgerRef);
    if (existing.exists) return { credited: false, replayed: true };
    const walletSnap = await tx.get(walletRef);
    const w = (walletSnap.data() as WalletDoc) ?? {};
    const now = Date.now();
    tx.set(walletRef, { uid, purchasedCents: n(w.purchasedCents) + amount, promoCents: n(w.promoCents), heldPurchasedCents: n(w.heldPurchasedCents), heldPromoCents: n(w.heldPromoCents), updatedAt: now }, { merge: true });
    tx.create(ledgerRef, {
      type: 'TOKEN_PURCHASE',
      uid,
      reference: ref,
      balanceDeltaCents: amount,
      heldDeltaCents: 0,
      availableDeltaCents: amount,
      tokens: amount / TOKEN_VALUE_CENTS,
      mode: d.mode ?? null,
      sandbox: isSandboxCredit(d.mode),
      createdAtMs: now,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { credited: true, tokens: amount / TOKEN_VALUE_CENTS, amountCents: amount };
  });
  if (result.credited) {
    try {
      const { notifyEliteTopUpCredited } = await import('./elitePayNotifications');
      await notifyEliteTopUpCredited(uid, ref, amount);
    } catch (err) {
      console.warn('[ElitePay] top-up notification failed', ref, (err as Error)?.message);
    }
  }
  return result;
}

/** Largest single manual adjustment (R500 = 200 tokens). Bigger corrections need several audited entries. */
export const ELITE_PAY_MAX_ADJUSTMENT_CENTS = 50_000;

/**
 * Manual wallet adjustment by an authorised finance admin. Never unrestricted: it requires a reason and
 * an idempotency key, is bounded in size, cannot push the free balance below zero, and writes the ledger
 * row and the admin audit record in the same transaction as the balance change.
 */
export async function adjustEliteWalletByAdmin(input: {
  adminUid: string;
  adminRole: string;
  uid: string;
  bucket: 'PURCHASED' | 'PROMO';
  amountCents: number;
  reason: string;
  idempotencyKey: string;
}): Promise<{ applied: boolean; replayed: boolean; adjustmentId: string; wallet: EliteWalletView }> {
  const reason = String(input.reason || '').trim();
  const key = String(input.idempotencyKey || '').trim();
  const bucket = input.bucket;
  const amount = input.amountCents;
  const bad = (msg: string, code: string) => Object.assign(new Error(`INVALID_ARGUMENT: ${msg}`), { status: 400, code });
  if (!input.uid) throw bad('uid is required.', 'INVALID_ARGUMENT');
  if (bucket !== 'PURCHASED' && bucket !== 'PROMO') throw bad('bucket must be PURCHASED or PROMO.', 'INVALID_BUCKET');
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > ELITE_PAY_MAX_ADJUSTMENT_CENTS) {
    throw bad(`amountCents must be a non-zero whole number up to ${ELITE_PAY_MAX_ADJUSTMENT_CENTS} either way.`, 'INVALID_ADJUSTMENT_AMOUNT');
  }
  if (reason.length < 10) throw bad('A reason of at least 10 characters is required.', 'REASON_REQUIRED');
  if (key.length < 8) throw bad('idempotencyKey of at least 8 characters is required.', 'IDEMPOTENCY_REQUIRED');

  const adjustmentId = `ADJUST_${key.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)}`;
  const ledgerRef = db.collection(LEDGER).doc(adjustmentId);
  const walletRef = db.collection(WALLETS).doc(input.uid);
  const auditRef = db.collection('admin_audit_logs').doc(`ELITE_PAY_${adjustmentId}`);

  const outcome = await db.runTransaction(async (tx) => {
    const existing = await tx.get(ledgerRef);
    if (existing.exists) {
      if (existing.data()?.uid !== input.uid) {
        throw Object.assign(new Error('FAILED_PRECONDITION: idempotencyKey already used for another wallet.'), { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
      }
      return { applied: false, replayed: true };
    }
    const walletSnap = await tx.get(walletRef);
    const w = (walletSnap.data() as WalletDoc) ?? {};
    const free = freeOf(w);
    if (amount < 0 && (bucket === 'PROMO' ? free.promo : free.purchased) + amount < 0) {
      throw Object.assign(
        new Error('FAILED_PRECONDITION: Adjustment would take the free balance below zero (held tokens cannot be removed).'),
        { status: 409, code: 'ADJUSTMENT_EXCEEDS_FREE_BALANCE', details: { freePromoCents: free.promo, freePurchasedCents: free.purchased } }
      );
    }
    const now = Date.now();
    tx.set(
      walletRef,
      {
        uid: input.uid,
        purchasedCents: n(w.purchasedCents) + (bucket === 'PURCHASED' ? amount : 0),
        promoCents: n(w.promoCents) + (bucket === 'PROMO' ? amount : 0),
        heldPurchasedCents: n(w.heldPurchasedCents),
        heldPromoCents: n(w.heldPromoCents),
        updatedAt: now,
      },
      { merge: true }
    );
    tx.create(ledgerRef, {
      type: 'ADMIN_ADJUSTMENT',
      uid: input.uid,
      bucket,
      balanceDeltaCents: amount,
      heldDeltaCents: 0,
      availableDeltaCents: amount,
      reason,
      adminUid: input.adminUid,
      adminRole: input.adminRole,
      sandbox: !LIVE_CHARGING_ENABLED,
      createdAtMs: now,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.create(auditRef, {
      action: 'ELITE_PAY_WALLET_ADJUSTMENT',
      adminUid: input.adminUid,
      adminRole: input.adminRole,
      targetUid: input.uid,
      targetId: adjustmentId,
      bucket,
      amountCents: amount,
      reason,
      timestamp: now,
      createdAt: now,
    });
    return { applied: true, replayed: false };
  });

  if (outcome.applied) {
    try {
      const { notifyEliteWalletAdjusted } = await import('./elitePayNotifications');
      await notifyEliteWalletAdjusted(input.uid, adjustmentId, bucket, amount);
    } catch (err) {
      console.warn('[ElitePay] adjustment notification failed', adjustmentId, (err as Error)?.message);
    }
  }
  return { ...outcome, adjustmentId, wallet: await getEliteWallet(input.uid) };
}

/** Refund of a token-paid trip goes back to the passenger's purchased balance, once per refund key. */
export async function creditEliteRefund(input: { uid: string; tripId: string; amountCents: number; refundKey: string }) {
  assertPositiveInt('amountCents', input.amountCents);
  const walletRef = db.collection(WALLETS).doc(input.uid);
  const ledgerRef = db.collection(LEDGER).doc(`REFUND_${input.refundKey}`);
  return db.runTransaction(async (tx) => {
    const existing = await tx.get(ledgerRef);
    if (existing.exists) return { credited: false, replayed: true };
    const walletSnap = await tx.get(walletRef);
    const w = (walletSnap.data() as WalletDoc) ?? {};
    const now = Date.now();
    tx.set(walletRef, { uid: input.uid, purchasedCents: n(w.purchasedCents) + input.amountCents, promoCents: n(w.promoCents), heldPurchasedCents: n(w.heldPurchasedCents), heldPromoCents: n(w.heldPromoCents), updatedAt: now }, { merge: true });
    tx.create(ledgerRef, {
      type: 'TOKEN_REFUND',
      uid: input.uid,
      tripId: input.tripId,
      balanceDeltaCents: input.amountCents,
      heldDeltaCents: 0,
      availableDeltaCents: input.amountCents,
      createdAtMs: now,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { credited: true, replayed: false };
  });
}

export function quoteEliteTopUp(tokens: number): { tokens: number; amountCents: number; tokenValueCents: number } {
  if (!Number.isInteger(tokens) || tokens < 1 || tokens > MAX_TOKENS_PER_PURCHASE) {
    throw Object.assign(new Error(`INVALID_ARGUMENT: tokens must be a whole number from 1 to ${MAX_TOKENS_PER_PURCHASE}.`), { status: 400, code: 'INVALID_TOKEN_COUNT' });
  }
  return { tokens, amountCents: tokens * TOKEN_VALUE_CENTS, tokenValueCents: TOKEN_VALUE_CENTS };
}

/**
 * Start a card top-up. The server prices it (tokens × R2.50). Idempotent per passenger + key.
 * Money is credited only later, by creditEliteTopUpForReference, after provider verification.
 */
export async function startEliteTopUp(input: {
  uid: string;
  email: string;
  tokens: number;
  idempotencyKey: string;
  callbackUrl?: string;
}) {
  const key = String(input.idempotencyKey || '').trim();
  if (key.length < 8) {
    throw Object.assign(new Error('INVALID_ARGUMENT: idempotencyKey min 8 characters required.'), { status: 400, code: 'IDEMPOTENCY_REQUIRED' });
  }
  const quote = quoteEliteTopUp(input.tokens);

  const prior = await db.collection(PAYSTACK_TX).where('uid', '==', input.uid).where('idempotencyKey', '==', key).limit(1).get();
  if (!prior.empty) {
    const d = prior.docs[0].data();
    return { replayed: true, reference: prior.docs[0].id, authorizationUrl: d.authorizationUrl, accessCode: d.accessCode, status: d.status, ...quote, mode: d.mode };
  }

  // Daily control: recent top-ups only (bounded) — not full Paystack history.
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = await db
    .collection(PAYSTACK_TX)
    .where('uid', '==', input.uid)
    .where('purpose', '==', ELITE_PAY_TOPUP_PURPOSE)
    .orderBy('createdAtMs', 'desc')
    .limit(50)
    .get()
    .catch(async () => ({
      docs: await collectAll(
        db.collection(PAYSTACK_TX).where('uid', '==', input.uid).where('purpose', '==', ELITE_PAY_TOPUP_PURPOSE),
        { label: 'elitepay-topups-of-uid', ceiling: 20000 }
      ),
    }));
  let rolling = 0;
  for (const doc of recent.docs) {
    const d = doc.data();
    if (Number(d.createdAtMs ?? 0) >= cutoff && d.status !== 'FAILED' && d.status !== 'ABANDONED' && d.status !== 'REVERSED') {
      rolling += Number(d.amountCents) || 0;
    }
  }
  if (rolling + quote.amountCents > ELITE_PAY_DAILY_TOPUP_CAP_CENTS) {
    throw Object.assign(
      new Error('FAILED_PRECONDITION: Daily Elite Pay purchase limit reached. Try again tomorrow or contact support.'),
      { status: 429, code: 'ELITE_PAY_DAILY_LIMIT', details: { capCents: ELITE_PAY_DAILY_TOPUP_CAP_CENTS, usedCents: rolling } }
    );
  }

  const reference = newPaystackReference('EG');
  const init = await initializePaystackTransaction({
    email: input.email,
    amountCents: quote.amountCents,
    reference,
    callbackUrl: input.callbackUrl || process.env.PAYSTACK_CALLBACK_URL || undefined,
    metadata: { uid: input.uid, purpose: ELITE_PAY_TOPUP_PURPOSE, tokens: quote.tokens, idempotencyKey: key },
  });
  const stored = await createPaystackIntent({
    reference: init.reference,
    uid: input.uid,
    email: input.email,
    amountCents: init.amountCents,
    currency: 'ZAR',
    mode: init.mode,
    tripId: null,
    purpose: ELITE_PAY_TOPUP_PURPOSE,
    accessCode: init.accessCode,
    authorizationUrl: init.authorizationUrl,
    idempotencyKey: key,
  });
  const doc = stored.doc as any;
  return {
    replayed: !stored.created,
    reference: doc.reference || init.reference,
    authorizationUrl: doc.authorizationUrl || init.authorizationUrl,
    accessCode: doc.accessCode || init.accessCode,
    status: doc.status || 'INITIALIZED',
    ...quote,
    mode: doc.mode || init.mode,
  };
}

/** Ledger rows for one passenger, newest first. Sorted in memory to avoid a composite index. */
export async function listEliteLedger(uid: string, limit = 50): Promise<Array<{ id: string } & Record<string, any>>> {
  // Every row of this wallet, newest first, then cut (was: any 300 rows, sorted afterwards, so the newest could be missing).
  const allDocs = await collectAll(db.collection(LEDGER).where('uid', '==', uid), { label: 'elitepay-ledger-of-uid', ceiling: 50000 });
  return allDocs
    .map((d): { id: string } & Record<string, any> => ({ id: d.id, ...(d.data() as Record<string, any>) }))
    .sort((a, b) => Number(b.createdAtMs ?? 0) - Number(a.createdAtMs ?? 0))
    .slice(0, Math.max(1, Math.min(200, limit)));
}

export async function getEliteHold(tripId: string): Promise<HoldDoc | null> {
  const snap = await db.collection(HOLDS).doc(tripId).get();
  return snap.exists ? (snap.data() as HoldDoc) : null;
}
