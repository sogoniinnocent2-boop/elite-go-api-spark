/**
 * Elite Pay passenger endpoints (M22.4 / M22.5).
 * The client never sends a price: tokens are priced server-side and money is credited only after provider verification.
 */
import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { collectAll } from '../services/firestoreScan';
import { mapApiError } from '../services/tripLifecycle';
import {
  ELITE_PAY_DAILY_TOPUP_CAP_CENTS,
  ELITE_PAY_QUICK_PACKS,
  ELITE_PAY_TOPUP_PURPOSE,
  getEliteWallet,
  listEliteLedger,
  startEliteTopUp,
} from '../services/elitePay/elitePayService';
import { paystackReadinessSummary } from '../platform/paystackProvider';
import { TOKEN_PAYMENT_FEE_CENTS, MAX_TOKENS_PER_PURCHASE } from '../services/pricing/tokenEconomics';

const TRANSACTION_LABEL: Record<string, string> = {
  TOKEN_PURCHASE: 'Tokens bought',
  HOLD: 'Reserved for a booked ride',
  HOLD_RELEASE: 'Reservation released',
  TOKEN_RIDE_DEBIT: 'Ride paid',
  TOKEN_REFUND: 'Ride refund',
  ADMIN_ADJUSTMENT: 'Adjustment by Elite Go',
};

function uidOf(req: AuthenticatedRequest): string | null {
  return req.uid || req.user?.uid || null;
}

/** GET /passenger/elite-pay/wallet */
export async function getWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = uidOf(req);
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const wallet = await getEliteWallet(uid);
    const readiness = paystackReadinessSummary();
    const since = Date.now() - 24 * 60 * 60 * 1000;
    // Pending purchases are selected by status (was: any 50 of the user's top-ups, which could hide a live pending one).
    const topUpSnap = {
      docs: await collectAll(
        db
          .collection('paystack_transactions')
          .where('uid', '==', uid)
          .where('purpose', '==', ELITE_PAY_TOPUP_PURPOSE)
          .where('status', 'in', ['INITIALIZED', 'PENDING']),
        { label: 'elite-pay-pending-topups', ceiling: 20_000 }
      ),
    };
    const pendingTopUps = topUpSnap.docs
      .map((d): Record<string, any> => ({ reference: d.id, ...d.data() }))
      .filter((t) => (t.status === 'INITIALIZED' || t.status === 'PENDING') && Number(t.createdAtMs ?? 0) >= since)
      .sort((a, b) => Number(b.createdAtMs ?? 0) - Number(a.createdAtMs ?? 0))
      .map((t) => ({
        reference: t.reference,
        status: t.status,
        amountCents: Number(t.amountCents) || 0,
        tokens: (Number(t.amountCents) || 0) / wallet.tokenValueCents,
        authorizationUrl: t.authorizationUrl ?? null,
        createdAtMs: t.createdAtMs ?? null,
      }));
    res.status(200).json({
      wallet,
      pendingTopUps,
      pricing: {
        currency: 'ZAR',
        tokenValueCents: wallet.tokenValueCents,
        quickPackTokens: ELITE_PAY_QUICK_PACKS,
        maxTokensPerPurchase: MAX_TOKENS_PER_PURCHASE,
        tokenPaymentFeeCents: TOKEN_PAYMENT_FEE_CENTS,
        tokenPaymentFeeApplies: 'ONE_PER_COMPLETED_TOKEN_RIDE',
        purchaseFeeCents: 0,
      },
      topUp: {
        provider: 'PAYSTACK',
        mode: readiness.mode,
        available: readiness.mode === 'TEST' || readiness.mode === 'LIVE',
        dailyCapCents: ELITE_PAY_DAILY_TOPUP_CAP_CENTS,
        liveChargingEnabled: false,
        note:
          readiness.mode === 'TEST'
            ? 'Test mode: purchases use Paystack test cards and credit sandbox tokens only.'
            : 'Card top-ups are not available yet.',
      },
    });
  } catch (err) {
    mapApiError(err, res);
  }
}

/** GET /passenger/elite-pay/transactions?limit=50 */
export async function getTransactions(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = uidOf(req);
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const limit = Number(req.query?.limit ?? 50);
    const rows = await listEliteLedger(uid, Number.isFinite(limit) ? limit : 50);
    res.status(200).json({
      transactions: rows.map((r) => ({
        id: r.id,
        type: r.type,
        label: TRANSACTION_LABEL[String(r.type)] ?? 'Wallet update',
        bucket: r.bucket ?? null,
        tripId: r.tripId ?? null,
        reference: r.reference ?? null,
        balanceDeltaCents: r.balanceDeltaCents ?? 0,
        availableDeltaCents: r.availableDeltaCents ?? 0,
        heldDeltaCents: r.heldDeltaCents ?? 0,
        tokens: r.tokens ?? null,
        sandbox: r.sandbox ?? null,
        shortfallCents: r.shortfallCents ?? 0,
        reason: r.reason ?? null,
        createdAtMs: r.createdAtMs ?? null,
        currency: 'ZAR',
      })),
    });
  } catch (err) {
    mapApiError(err, res);
  }
}

/** POST /passenger/elite-pay/top-ups  body: { tokens, idempotencyKey } */
export async function createTopUp(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = uidOf(req);
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const tokens = Number(req.body?.tokens);
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    const userSnap = await db.collection('users').doc(uid).get();
    const email = String(req.body?.email || req.user?.email || userSnap.data()?.email || '').trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: 'User email required for Paystack.', code: 'EMAIL_REQUIRED' });
      return;
    }
    const result = await startEliteTopUp({ uid, email, tokens, idempotencyKey });
    res.status(result.replayed ? 200 : 201).json({
      ...result,
      currency: 'ZAR',
      collectedLive: false,
      note: 'Price is set by Elite Go. Tokens are added only after the card payment is verified.',
    });
  } catch (err) {
    mapApiError(err, res);
  }
}
