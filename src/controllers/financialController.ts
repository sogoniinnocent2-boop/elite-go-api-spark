/**
 * Elite Go — Financial Controller (Stage 6)
 * Handles wallet balance, transaction history, withdrawal requests.
 */

import { Request, Response } from 'express';
import { getDriverBalance, getDriverTransactions } from '../services/ledgerService';
import {
  requestWithdrawal,
  submitWithdrawalToProvider,
  getWithdrawalHistory,
  isThursdayInJohannesburg,
  nextThursdayMidnightJoziMs,
  EARLY_CASHOUT_FEE_CENTS,
  reviewWithdrawal,
  listWithdrawalsForAdmin,
  payoutProviderReadiness,
} from '../services/cashOutService';
import { generateStatement, getAnnualPeriod, getDailyPeriod, getDriverStatements, getMonthlyPeriod, getWeeklyPeriod, resendStatementEmail, type StatementType } from '../services/statementService';
import {
  buildReconciliationReport,
  retryPendingFinancialEvents,
} from '../services/financialReconciliationService';
import { confirmElectronicSettlement } from '../services/settlementService';
import {
  deleteDriverPayoutDestination,
  getDriverPayoutDestinationPublic,
  upsertDriverBankDestination,
} from '../services/driverPayoutDestinationService';
import { db } from '../config/firebase';
import { assertActiveAdmin } from '../middleware/roles';

async function assertAdmin(uid: string): Promise<boolean> {
  return assertActiveAdmin(uid, ['SUPER_ADMIN', 'FOUNDER']);
}

// ── GET /api/v1/financial/balance ──────────────────────────────────────────────
export async function getBalance(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    const wallet = await getDriverBalance(driverUid);
    const isThursday = isThursdayInJohannesburg();
    const nextThursday = nextThursdayMidnightJoziMs();
    const payoutProvider = payoutProviderReadiness();
    const cashHeldByDriver =
      wallet.availableBalanceCents === 0 &&
      wallet.pendingBalanceCents === 0 &&
      wallet.totalEarnedCents > 0;
    const cashNote =
      'Cash trip fares are collected by you — see Total Earned. Available Balance only holds settled electronic payouts.';
    const providerNote = [payoutProvider.note, cashHeldByDriver ? cashNote : null]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .join(' ');
    res.json({
      ...wallet,
      cashOutInfo: {
        isThursdayCashOut: isThursday,
        earlyFeeCents: isThursday ? 0 : EARLY_CASHOUT_FEE_CENTS,
        nextFreeCashOutMs: isThursday ? null : nextThursday,
      },
      payoutProvider: {
        ...payoutProvider,
        note: providerNote || payoutProvider.note || null,
      },
      cashHeldByDriver,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── GET /api/v1/financial/history ──────────────────────────────────────────────
export async function getTransactionHistory(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const limit = Math.min(Number(req.query.limit) || 50, 100);
  try {
    const transactions = await getDriverTransactions(driverUid, limit);
    res.json({ transactions });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── POST /api/v1/financial/withdraw ───────────────────────────────────────────
/** GET /api/v1/financial/payout-destination — masked bank details only; never PAN/CVV. */
export async function getPayoutDestination(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    res.status(200).json(await getDriverPayoutDestinationPublic(driverUid));
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to load payout destination.' });
  }
}

/**
 * PUT /api/v1/financial/payout-destination/bank
 * Registers ZAR bank (basa) destination. Does not create Paystack recipient or transfer until Transfers approved.
 */
export async function putBankPayoutDestination(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const body = req.body || {};
    // Reject any attempt to submit card secrets through this endpoint.
    if (body.cvv || body.pin || body.cardNumber || body.pan) {
      res.status(400).json({
        error: 'Card PAN/CVV/PIN are not accepted. Register a bank account for payouts.',
        code: 'CARD_SECRETS_REJECTED',
      });
      return;
    }
    const result = await upsertDriverBankDestination({
      driverUid,
      accountHolderName: String(body.accountHolderName || ''),
      bankName: String(body.bankName || ''),
      bankCode: String(body.bankCode || ''),
      accountNumber: String(body.accountNumber || ''),
      accountType: body.accountType === 'business' ? 'business' : 'personal',
      branchCode: body.branchCode ? String(body.branchCode) : null,
    });
    res.status(200).json({
      ...result,
      note:
        'Bank destination saved (masked). Paystack Transfer recipient is NOT created until Transfers are approved and LIVE gate policy allows. No money moved.',
    });
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    res.status(status).json({ error: err?.message || 'Invalid bank details.', code: err?.code });
  }
}

/** DELETE /api/v1/financial/payout-destination — remove registered bank destination (no transfer). */
export async function deletePayoutDestination(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const result = await deleteDriverPayoutDestination(driverUid);
    res.status(200).json({
      ...result,
      note: 'Payout destination removed. No bank transfer was initiated or cancelled at the provider.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Delete failed.' });
  }
}

export async function withdrawFunds(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const { amountCents, idempotencyKey } = req.body as { amountCents?: number; idempotencyKey?: string };
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents)) {
    res.status(400).json({ error: 'amountCents must be an integer.' }); return;
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 8) {
    res.status(400).json({ error: 'idempotencyKey is required (min 8 characters).' }); return;
  }

  const key = idempotencyKey.trim();
  try {
    const readiness = payoutProviderReadiness();
    const withdrawal = await requestWithdrawal(driverUid, amountCents, key);
    // Submit to provider queue — remains PROCESSING until provider confirms.
    // Never mark PAID here without provider evidence.
    const submitted = await submitWithdrawalToProvider(withdrawal.withdrawalId);
    res.json({
      withdrawal: submitted,
      payoutProvider: readiness,
      note:
        readiness.status === 'UNAVAILABLE'
          ? 'Withdrawal reserved from available balance. Bank transfer provider UNAVAILABLE — not paid.'
          : 'Withdrawal reserved from available (settled) balance. Marked PAID only after payment-provider confirmation.',
    });
  } catch (err: any) {
    const status = err.message?.startsWith('Insufficient') ? 422 : 400;
    res.status(status).json({ error: err.message });
  }
}

// ── POST /api/v1/financial/statements/:id/email ───────────────────────────────
export async function emailStatement(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const { id } = req.params;
  try {
    const result = await resendStatementEmail(id, driverUid);
    res.json({
      emailStatus: result.emailStatus,
      evidence: result.evidence,
      note: result.emailStatus === 'SENT' || result.emailStatus === 'ACCEPTED'
        ? 'Provider accepted the send request.'
        : 'Email queued or not delivered — see evidence. No paid provider is active unless configured.',
    });
  } catch (err: any) {
    const msg = err.message ?? 'Email failed';
    const status = msg === 'Forbidden.' ? 403 : msg.includes('not found') ? 404 : 400;
    res.status(status).json({ error: msg });
  }
}

// ── Admin: reconciliation ─────────────────────────────────────────────────────
export async function getReconciliation(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' }); return;
  }
  try {
    const report = await buildReconciliationReport();
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

export async function retryFinancialEvents(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' }); return;
  }
  try {
    const result = await retryPendingFinancialEvents();
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

/** Trusted backend / admin: confirm electronic settlement with provider evidence. */
export async function confirmSettlement(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' }); return;
  }
  const { tripId, driverUid, netReleaseCents, providerReference, providerEventId } = req.body ?? {};
  if (!tripId || !driverUid || !providerReference || !providerEventId) {
    res.status(400).json({ error: 'tripId, driverUid, providerReference, providerEventId required.' }); return;
  }
  try {
    const event = await confirmElectronicSettlement({
      tripId,
      driverUid,
      netReleaseCents: Number(netReleaseCents),
      providerReference,
      providerEventId,
    });
    try {
      const { notifyDriverSettlementConfirmed } = await import('../services/elitePay/elitePayNotifications');
      await notifyDriverSettlementConfirmed(String(driverUid), String(tripId), Number(netReleaseCents));
    } catch {
      /* settlement stands even if the notification fails */
    }
    res.json({ settlement: event });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}

const VALID_STATEMENT_TYPES: readonly StatementType[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'ANNUAL', 'CUSTOM'];

// ── GET /api/v1/financial/statements ──────────────────────────────────────────
export async function getStatements(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const rawType = typeof req.query.type === 'string' ? req.query.type.toUpperCase() : undefined;
  const type = rawType && (VALID_STATEMENT_TYPES as readonly string[]).includes(rawType)
    ? (rawType as StatementType)
    : undefined;
  try {
    const statements = await getDriverStatements(driverUid, type);
    // Strip pdfBase64 from list response (bandwidth)
    const stripped = statements.map(({ pdfBase64: _pdf, qrDataUrl: _qr, ...s }: any) => s);
    res.json({ statements: stripped });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── POST /api/v1/financial/statements/generate ────────────────────────────────
export async function generateOnDemandStatement(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawType = String(body.type ?? 'DAILY').trim().toUpperCase();
    if (!(VALID_STATEMENT_TYPES as readonly string[]).includes(rawType)) {
      res.status(400).json({ error: 'type must be DAILY, WEEKLY, MONTHLY, ANNUAL, or CUSTOM.' });
      return;
    }
    const type = rawType as StatementType;
    const now = Date.now();
    let start: number;
    let end: number;
    if (type === 'CUSTOM') {
      start = Number(body.periodStart);
      end = Number(body.periodEnd);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 366 * 86_400_000) {
        res.status(400).json({ error: 'Provide a valid periodStart and periodEnd (up to 366 days).' });
        return;
      }
    } else if (type === 'DAILY') {
      ({ start, end } = getDailyPeriod(now));
    } else if (type === 'WEEKLY') {
      ({ start, end } = getWeeklyPeriod(now));
    } else if (type === 'MONTHLY') {
      ({ start, end } = getMonthlyPeriod(now));
    } else {
      ({ start, end } = getAnnualPeriod(now));
    }
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() ?? {};
    const driverName = String(user.fullName || user.displayName || 'Elite Driver');
    const driverEmail = typeof user.email === 'string' && user.email.includes('@') && body.sendEmail === true ? user.email : null;
    const stmt = await generateStatement(driverUid, type, start, end, driverName, driverEmail);
    const { pdfBase64: _pdf, ...rest } = stmt as any;
    res.status(201).json({ statement: rest });
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? 'Unable to generate statement.' });
  }
}

// ── GET /api/v1/financial/statements/:id/pdf ───────────────────────────────────
export async function getStatementPDF(req: Request, res: Response): Promise<void> {
  const driverUid = (req as any).user?.uid;
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const { id } = req.params;
  try {
    const snap = await db.collection('driverStatements').doc(id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Statement not found.' }); return; }
    const stmt = snap.data()!;

    // Ownership check
    if (stmt.driverUid !== driverUid) { res.status(403).json({ error: 'Forbidden.' }); return; }
    if (!stmt.pdfBase64) { res.status(404).json({ error: 'PDF not yet generated.' }); return; }

    const buf = Buffer.from(stmt.pdfBase64, 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="statement-${stmt.statementNumber}.pdf"`);
    res.send(buf);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── Admin: GET /api/v1/admin/financial/summary ────────────────────────────────
/** FINAL company trip financial rows for Admin Finance desk (no client Firestore). */
export async function listAdminCompanyTripFinancials(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    if (!(await assertAdmin(adminUid))) {
      res.status(403).json({ error: 'Forbidden.' }); return;
    }
    const daysRaw = Number(req.query.days);
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.trunc(daysRaw), 1), 365) : 30;
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const snap = await db
      .collection('company_trip_financials')
      .where('phase', '==', 'FINAL')
      .limit(500)
      .get();
    const trips = snap.docs
      .map((d) => {
        const data = d.data();
        const method = String(data.paymentMethod ?? 'UNKNOWN').toUpperCase();
        const completedAt = typeof data.completedAt === 'number' ? data.completedAt : 0;
        return {
          tripId: String(data.tripId || d.id),
          finalFareCents: typeof data.grossFareCents === 'number' ? data.grossFareCents : 0,
          commissionAmountCents: typeof data.commissionAmountCents === 'number' ? data.commissionAmountCents : 0,
          driverNetCents: typeof data.driverNetCents === 'number' ? data.driverNetCents : 0,
          tipsCents: typeof data.tipsCents === 'number' ? data.tipsCents : 0,
          commissionRatePercent: typeof data.commissionRatePercent === 'number' ? data.commissionRatePercent : 0,
          commissionRateType: String(data.commissionRateType || 'STANDARD'),
          paymentMethod: method,
          paymentProvider: null as string | null,
          paymentSandbox: method === 'ELECTRONIC',
          completedAt,
          driverUid: String(data.driverUid || ''),
          reconciledRevenueCents: typeof data.reconciledRevenueCents === 'number' ? data.reconciledRevenueCents : 0,
        };
      })
      .filter((row) => row.completedAt >= since);
    res.json({ source: 'API', days, trips });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

export async function getAdminFinancialSummary(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }

  try {
    if (!(await assertAdmin(adminUid))) {
      res.status(403).json({ error: 'Forbidden.' }); return;
    }

    // Aggregate from completed trips (last 30 days)
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const financeSnap = await db
      .collection('company_trip_financials')
      .where('phase', '==', 'FINAL')
      .limit(500)
      .get();

    let totalGrossCents = 0;
    let totalCommissionCents = 0;
    let reconciledRevenueCents = 0;
    let cashTripCount = 0;
    let electronicTripCount = 0;

    financeSnap.docs.forEach((d) => {
      const t = d.data();
      const completedAt = typeof t.completedAt === 'number' ? t.completedAt : 0;
      if (completedAt < thirtyDaysAgo) return;
      const fare: number = typeof t.grossFareCents === 'number' ? t.grossFareCents : 0;
      const commission: number = typeof t.commissionAmountCents === 'number' ? t.commissionAmountCents : 0;
      const reconciled: number = typeof t.reconciledRevenueCents === 'number' ? t.reconciledRevenueCents : 0;
      totalGrossCents += fare;
      totalCommissionCents += commission;
      reconciledRevenueCents += reconciled;
      if (t.paymentMethod === 'CASH') cashTripCount++; else electronicTripCount++;
    });

    // Pending withdrawals
    const pendingWithdrawalsSnap = await db
      .collection('withdrawals')
      .where('status', '==', 'PENDING')
      .get();
    const pendingWithdrawalsCents = pendingWithdrawalsSnap.docs.reduce(
      (sum, d) => sum + (d.data().requestedAmountCents ?? 0), 0
    );

    res.json({
      period: '30d',
      totalGrossCents,
      grossFareCents: totalGrossCents,
      commissionEarnedCents: totalCommissionCents,
      totalCommissionCents,
      reconciledRevenueCents,
      companyProfitCents: null,
      profitNote: 'Company profit is reconciled revenue minus recorded business expenses. It is not commission and it is not calculated here.',
      totalDriverNetCents: totalGrossCents - totalCommissionCents,
      cashTripCount,
      electronicTripCount,
      totalTripCount: cashTripCount + electronicTripCount,
      pendingWithdrawalsCents,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

// ── Admin: commission rules ────────────────────────────────────────────────────
export async function getCommissionRules(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  if (!(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const rulesSnap = await db.collection('commissionRules').orderBy('createdAt', 'desc').limit(50).get();
  res.json({ rules: rulesSnap.docs.map((d) => d.data()) });
}

export async function createCommissionRule(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).user?.uid;
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  if (!(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden.' }); return; }

  const { createCommissionRule: create } = await import('../services/commissionService');
  const { rateType, ratePercent, effectiveFrom, effectiveTo, notes } = req.body;
  try {
    const ruleId = await create(adminUid, rateType, ratePercent, effectiveFrom ?? Date.now(), effectiveTo ?? null, notes ?? '');
    res.json({ ruleId });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}

export async function listAdminWithdrawals(req: Request, res: Response): Promise<void> {
  try {
    const withdrawals = await listWithdrawalsForAdmin(40);
    res.json({
      withdrawals,
      payoutNote: 'APPROVED_AWAITING_PROVIDER is not a paid payout. Live bank transfer is not activated.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

export async function reviewAdminWithdrawal(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const decision = req.body?.decision === 'REJECT' ? 'REJECT' : req.body?.decision === 'APPROVE' ? 'APPROVE' : null;
  if (!decision) { res.status(400).json({ error: 'decision must be APPROVE or REJECT' }); return; }
  try {
    const result = await reviewWithdrawal(String(req.params.id), adminUid, decision, req.body?.note);
    const driverUid = (result as { driverUid?: string }).driverUid;
    if (driverUid) {
      try {
        const { notifyDriverPayoutReviewed } = await import('../services/elitePay/elitePayNotifications');
        await notifyDriverPayoutReviewed(driverUid, String(req.params.id), decision);
      } catch {
        /* review stands even if the notification fails */
      }
    }
    res.json({
      ...result,
      paid: false,
      message:
        decision === 'APPROVE'
          ? 'Recorded as approved for a future provider payout. Money has not been paid.'
          : 'Withdrawal rejected and held funds reversed where applicable.',
    });
  } catch (err: any) {
    const code = String(err.message || '').startsWith('NOT_FOUND') ? 404 : 409;
    res.status(code).json({ error: err.message });
  }
}

// ── Trip refunds (M7) ─────────────────────────────────────────────────────────
export async function requestAdminTripRefund(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const {
      requestTripRefund,
      submitTripRefundToProvider,
    } = await import('../services/tripRefundService');
    const tripId = String(req.body?.tripId || '').trim();
    const amountCents = Number(req.body?.amountCents);
    const reason = String(req.body?.reason || 'Admin refund');
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    const { refund, created } = await requestTripRefund({
      tripId,
      requesterUid: adminUid,
      requesterRole: 'FOUNDER',
      amountCents,
      reason,
      idempotencyKey,
    });
    let next = refund;
    if (created && req.body?.submitToProvider === true) {
      next = await submitTripRefundToProvider(refund.refundId);
    }
    res.status(created ? 201 : 200).json({ refund: next, created, paid: false });
  } catch (err: any) {
    const msg = String(err.message || '');
    const status = msg.startsWith('NOT_FOUND')
      ? 404
      : msg.startsWith('PERMISSION')
        ? 403
        : msg.startsWith('FAILED_PRECONDITION') || msg.includes('exceeds')
          ? 422
          : 400;
    res.status(status).json({ error: msg });
  }
}

export async function confirmAdminTripRefund(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const { confirmTripRefundWithEvidence } = await import('../services/tripRefundService');
    const refund = await confirmTripRefundWithEvidence({
      refundId: String(req.params.id),
      adminUid,
      providerRefundReference: String(req.body?.providerRefundReference || ''),
      evidenceNote: req.body?.evidenceNote ? String(req.body.evidenceNote) : undefined,
    });
    res.json({
      refund,
      collectedLive: false,
      note: 'Refund recorded with evidence. LIVE_CHARGING_ENABLED=false — not live bank settlement.',
    });
  } catch (err: any) {
    const msg = String(err.message || '');
    const status = msg.startsWith('NOT_FOUND') ? 404 : 400;
    res.status(status).json({ error: msg });
  }
}

export async function listStuckTrips(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const { listStuckTripsForReview } = await import('../services/stuckTripDetectionService');
    const flags = await listStuckTripsForReview(40);
    res.json({
      stuckTrips: flags,
      note: 'Detection only — REVIEW_ONLY. No automatic cancel, complete, refund or payout.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

export async function listAdminTripRefunds(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const { listTripRefundsForAdmin } = await import('../services/tripRefundService');
    const statusFilter = req.query.status ? String(req.query.status).toUpperCase() : null;
    let refunds = await listTripRefundsForAdmin(80);
    if (statusFilter) refunds = refunds.filter((r) => r.status === statusFilter);
    res.json({ refunds, payoutProvider: payoutProviderReadiness() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

/** Payment money disputes — open/list/patch. Never invents refund or paid=true. */
export async function listAdminPaymentDisputes(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const { listPaymentDisputesForAdmin } = await import('../services/paymentDisputeService');
    const disputes = await listPaymentDisputesForAdmin(80);
    res.json({
      disputes,
      paid: false,
      note: 'Disputes are evidence/audit only. Money movement requires trip refunds with provider confirmation.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

export async function createAdminPaymentDispute(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const passengerUid = String(req.body?.passengerUid || '').trim();
    if (!passengerUid) {
      res.status(400).json({ error: 'passengerUid required', paid: false });
      return;
    }
    const { createPaymentDispute } = await import('../services/paymentDisputeService');
    const { dispute, created } = await createPaymentDispute({
      tripId: req.body?.tripId || null,
      passengerUid,
      driverUid: req.body?.driverUid || null,
      paystackReference: req.body?.paystackReference || null,
      amountCentsDisputed: Number(req.body?.amountCentsDisputed),
      reason: String(req.body?.reason || ''),
      evidenceNotes: req.body?.evidenceNotes,
      createdByUid: adminUid,
      createdByRole: 'FOUNDER',
      idempotencyKey: String(req.body?.idempotencyKey || '').trim(),
    });
    res.status(created ? 201 : 200).json({ dispute, created, paid: false, collectedLive: false });
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    res.status(status).json({ error: String(err.message || err), paid: false });
  }
}

export async function patchAdminPaymentDispute(req: Request, res: Response): Promise<void> {
  const adminUid = (req as any).uid || (req as any).user?.uid;
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  try {
    const { patchPaymentDispute } = await import('../services/paymentDisputeService');
    const dispute = await patchPaymentDispute({
      disputeId: String(req.params.id),
      adminUid,
      status: String(req.body?.status || '').toUpperCase() as any,
      resolutionNotes: req.body?.resolutionNotes,
      linkedRefundId: req.body?.linkedRefundId ?? undefined,
    });
    res.json({ dispute, paid: false, collectedLive: false });
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    res.status(status).json({ error: String(err.message || err), paid: false });
  }
}

