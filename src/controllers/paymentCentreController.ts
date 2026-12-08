/**
 * Admin Payment Centre endpoints (M22.11). Mounted under /financial/admin/payment-centre behind the
 * founder finance role gate. Read-only except the audited, bounded wallet adjustment.
 */
import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { db } from '../config/firebase';
import { mapApiError } from '../services/tripLifecycle';
import {
  getPaymentDetail,
  getWalletDetail,
  listPaymentRecords,
  listWallets,
  parseRange,
  paymentCentreSummary,
  reconciliationReport,
} from '../services/elitePay/paymentCentreService';
import { adjustEliteWalletByAdmin } from '../services/elitePay/elitePayService';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export async function getSummary(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await paymentCentreSummary(parseRange(req.query ?? {})));
  } catch (err) {
    mapApiError(err, res);
  }
}

export async function getPayments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const q = req.query ?? {};
    const hasRange = q.from != null || q.to != null;
    res.json(
      await listPaymentRecords({
        q: str(q.q),
        method: str(q.method),
        status: str(q.status),
        range: hasRange ? parseRange(q) : undefined,
        limit: Number(q.limit) || 50,
      })
    );
  } catch (err) {
    mapApiError(err, res);
  }
}

export async function getPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getPaymentDetail(String(req.params.tripId)));
  } catch (err) {
    mapApiError(err, res);
  }
}

export async function getReconciliation(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await reconciliationReport(parseRange(req.query ?? {}, 7), Number(req.query?.limit) || 100));
  } catch (err) {
    mapApiError(err, res);
  }
}

export async function getWallets(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await listWallets(str(req.query?.q), Number(req.query?.limit) || 50));
  } catch (err) {
    mapApiError(err, res);
  }
}

export async function getWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getWalletDetail(String(req.params.uid)));
  } catch (err) {
    mapApiError(err, res);
  }
}

/** POST /wallets/:uid/adjustments  body: { bucket, amountCents, reason, idempotencyKey } */
export async function postWalletAdjustment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const adminUid = req.uid || req.user?.uid;
    if (!adminUid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const admin = (await db.collection('admin_users').doc(adminUid).get()).data() ?? {};
    const result = await adjustEliteWalletByAdmin({
      adminUid,
      adminRole: String(admin.role || 'UNKNOWN'),
      uid: String(req.params.uid),
      bucket: req.body?.bucket,
      amountCents: Number(req.body?.amountCents),
      reason: String(req.body?.reason ?? ''),
      idempotencyKey: String(req.body?.idempotencyKey ?? ''),
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (err) {
    mapApiError(err, res);
  }
}
