import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  createGrowthCampaign,
  getGrowthConfig,
  listGrowthCampaigns,
  listGrowthCampaignTemplates,
  updateGrowthCampaign,
  updateGrowthConfig,
} from '../services/growth/growthConfigService';
import { getEligibleAnnouncementForUser } from '../services/growth/growthAnnouncementService';
import {
  adminFlagGrowthFraud,
  adminReverseGrowthTransaction,
  claimGrowthReferralCode,
  evaluatePassengerPromoForQuote,
  exportGrowthTransactionsCsvWithMeta,
  getDriverGrowthDashboard,
  getGrowthLiabilitiesReport,
  getPassengerGrowthDashboard,
  validateReferralCodeForSignup,
} from '../services/growth/growthProgramService';
import {
  adminListAssistanceApplications,
  adminReviewAssistanceApplication,
  broadcastMonthEndDriverCareNotice,
  getDriverCareDashboard,
  setDriverCareMonthlyGoal,
  submitEmergencyAssistanceApplication,
} from '../services/growth/driverCareService';
import { GrowthPaymentChannel } from '../services/growth/growthPolicy';
import { updateMarketingConsent } from '../services/notificationPreferences';
import { db } from '../config/firebase';
import { parsePageRequest } from '../services/adminPagination';

function callerUid(req: AuthenticatedRequest): string {
  return req.uid || req.user?.uid || '';
}

export async function getDriverDashboard(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const data = await getDriverGrowthDashboard(callerUid(req));
    res.json(data);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to load driver growth dashboard.' });
  }
}

export async function getDriverCare(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const data = await getDriverCareDashboard(callerUid(req));
    res.json(data);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to load Elite Driver Care.' });
  }
}

export async function putDriverCareGoal(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const targetNetCents = Number(req.body?.targetNetCents);
    const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
    const goal = await setDriverCareMonthlyGoal(callerUid(req), targetNetCents, label);
    res.json({ goal });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to update Driver Care goal.' });
  }
}

export async function postDriverCareAssistance(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const kind = req.body?.kind;
    if (kind !== 'FUEL_ASSISTANCE' && kind !== 'EMERGENCY_SUPPORT' && kind !== 'PARTNER_SUPPORT') {
      res.status(400).json({ error: 'kind must be FUEL_ASSISTANCE, EMERGENCY_SUPPORT, or PARTNER_SUPPORT.' });
      return;
    }
    const app = await submitEmergencyAssistanceApplication(callerUid(req), {
      kind,
      requestedAmountCents: Number(req.body?.requestedAmountCents),
      reason: String(req.body?.reason || ''),
    });
    res.status(201).json({ application: app });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to submit assistance application.' });
  }
}

export async function getPassengerDashboard(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const data = await getPassengerGrowthDashboard(callerUid(req));
    res.json(data);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to load passenger growth dashboard.' });
  }
}

/** M28 — at most one eligible hourly campaign announcement for the signed-in role. */
export async function getEligibleAnnouncement(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = callerUid(req);
    const userSnap = await db.collection('users').doc(uid).get();
    const role = String(userSnap.data()?.role || '');
    if (role !== 'DRIVER' && role !== 'PASSENGER') {
      res.json({ announcement: null });
      return;
    }
    const data = await getEligibleAnnouncementForUser({ uid, role: role as 'DRIVER' | 'PASSENGER' });
    res.json(data);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to load campaign announcement.' });
  }
}

export async function postPassengerPromoPreview(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const fareCents = Number(req.body?.fareCents);
    if (!Number.isFinite(fareCents) || fareCents < 0) {
      res.status(400).json({ error: 'fareCents must be a non-negative integer.' });
      return;
    }
    const paymentChannel = req.body?.paymentChannel as GrowthPaymentChannel | undefined;
    const preview = await evaluatePassengerPromoForQuote({
      passengerUid: callerUid(req),
      fareCents: Math.floor(fareCents),
      paymentChannel,
    });
    res.json(preview);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to evaluate passenger promo.' });
  }
}

import { ReferralAdminError, changeReferralCode, createReferralCode, exportReferralCodesCsv, getReferralCodeDetail, listReferralCodes } from '../services/growth/referralAdminService';

export async function postClaimReferral(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const code = String(req.body?.referralCode || '').trim();
    if (code.length < 4) {
      res.status(400).json({ error: 'Valid referralCode is required.' });
      return;
    }
    const ROLES = ['DRIVER', 'PASSENGER', 'TAXI_DRIVER', 'FLEET_OWNER'] as const;
    const roleHeader = ROLES.find((r) => r === req.body?.role) ?? null;
    if (!roleHeader) {
      res.status(400).json({ error: 'role (DRIVER, PASSENGER, TAXI_DRIVER or FLEET_OWNER) is required.' });
      return;
    }
    const result = await claimGrowthReferralCode({
      newUserUid: callerUid(req),
      newUserRole: roleHeader,
      referralCode: code,
      deviceFingerprint: typeof req.body?.deviceFingerprint === 'string' ? req.body.deviceFingerprint : undefined,
      phone: typeof req.body?.phone === 'string' ? req.body.phone : undefined,
      email: typeof req.body?.email === 'string' ? req.body.email : undefined,
    });
    const status =
      result.status === 'REGISTERED'
        ? 201
        : result.status === 'INVALID'
          ? 404
          : result.status === 'EXPIRED' || result.status === 'DISABLED' || result.status === 'NOT_STARTED'
            ? 410
            : result.status === 'TOO_MANY_ATTEMPTS'
              ? 429
              : result.status === 'REJECTED_SELF' || result.status === 'BLOCKED_FRAUD'
            ? 403
            : result.status === 'INELIGIBLE'
              ? 409
              : 200;
    res.status(status).json(result);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to claim referral code.' });
  }
}

/** Public registration-time check. Never returns who owns the code. */
export async function postValidateReferral(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await validateReferralCodeForSignup(req.body?.referralCode ?? req.body?.code);
    res.status(result.valid ? 200 : 404).json(result);
  } catch (err: any) {
    res.status(err?.status || 500).json({ error: err?.message || 'Failed to validate referral code.' });
  }
}

// ─── Admin Controls (Part 7) ────────────────────────────────────────────────

export async function adminGetGrowthConfig(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json({ config: await getGrowthConfig() });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to load growth config.' });
  }
}

export async function adminPutGrowthConfig(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const config = await updateGrowthConfig(callerUid(req), req.body || {});
    res.json({ config });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to update growth config.' });
  }
}

export async function adminGetGrowthCampaignTemplates(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json({ templates: listGrowthCampaignTemplates() });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to list campaign templates.' });
  }
}

export async function adminGetGrowthCampaigns(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const audience =
      req.query.audience === 'DRIVER' || req.query.audience === 'PASSENGER' ? req.query.audience : undefined;
    const status =
      req.query.status === 'ACTIVE' || req.query.status === 'PAUSED' || req.query.status === 'ENDED'
        ? req.query.status
        : undefined;
    const campaigns = await listGrowthCampaigns({ audience, status });
    res.json({ campaigns });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to list campaigns.' });
  }
}

export async function adminPostGrowthCampaign(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const campaign = await createGrowthCampaign(callerUid(req), req.body || {});
    res.status(201).json({ campaign });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to create campaign.' });
  }
}

export async function adminPatchGrowthCampaign(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const campaign = await updateGrowthCampaign(callerUid(req), req.params.campaignId, req.body || {});
    res.json({ campaign });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to update campaign.' });
  }
}

export async function adminGetGrowthLiabilities(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getGrowthLiabilitiesReport());
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to generate liabilities report.' });
  }
}

export async function adminExportGrowthCsv(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    // No limit = the complete export. A limit is an explicit partial export and is labelled as such.
    const limit = typeof req.query.limit === 'string' && req.query.limit !== '' ? Number(req.query.limit) : undefined;
    const { csv, rowCount, truncated } = await exportGrowthTransactionsCsvWithMeta(limit !== undefined && Number.isFinite(limit) ? limit : undefined);
    res.setHeader('X-Export-Rows', String(rowCount));
    res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="elitego-growth-transactions.csv"');
    res.status(200).send(csv);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to export growth report.' });
  }
}

export async function adminPostReverseTransaction(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await adminReverseGrowthTransaction(
      callerUid(req),
      req.params.transactionId,
      String(req.body?.reason || '')
    );
    res.json(result);
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to reverse transaction.' });
  }
}

export async function adminPostFlagFraud(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const targetUid = String(req.body?.targetUid || '').trim();
    const role = req.body?.role === 'DRIVER' ? 'DRIVER' : req.body?.role === 'PASSENGER' ? 'PASSENGER' : null;
    if (!targetUid || !role) {
      res.status(400).json({ error: 'targetUid and role (DRIVER or PASSENGER) are required.' });
      return;
    }
    const result = await adminFlagGrowthFraud(
      callerUid(req),
      targetUid,
      role,
      req.body?.flagged === true,
      String(req.body?.reason || 'Admin review')
    );
    res.json(result);
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to update fraud flag.' });
  }
}

export async function adminGetAssistanceList(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const out = await adminListAssistanceApplications(status, parsePageRequest(req.query, { limit: 100 }));
    res.json({ applications: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (err: any) {
    res.status(err?.status === 400 ? 400 : 500).json({ error: err?.message || 'Failed to list assistance applications.' });
  }
}

export async function adminPostReviewAssistance(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const decision = req.body?.decision === 'APPROVED' ? 'APPROVED' : req.body?.decision === 'REJECTED' ? 'REJECTED' : null;
    if (!decision) {
      res.status(400).json({ error: 'decision must be APPROVED or REJECTED.' });
      return;
    }
    const app = await adminReviewAssistanceApplication({
      adminUid: callerUid(req),
      applicationId: req.params.applicationId,
      decision,
      approvedAmountCents:
        typeof req.body?.approvedAmountCents === 'number' ? req.body.approvedAmountCents : undefined,
      fundingSource: typeof req.body?.fundingSource === 'string' ? req.body.fundingSource : undefined,
      notes: typeof req.body?.notes === 'string' ? req.body.notes : undefined,
    });
    res.json({ application: app });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to review assistance application.' });
  }
}

export async function adminPostBroadcastDriverCare(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const driverUids = Array.isArray(req.body?.driverUids)
      ? req.body.driverUids.filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
      : undefined;
    const result = await broadcastMonthEndDriverCareNotice(
      callerUid(req),
      String(req.body?.campaignTitle || 'Month-End Support'),
      driverUids
    );
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to broadcast Driver Care notice.' });
  }
}

export async function postMarketingConsent(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const prefs = await updateMarketingConsent(callerUid(req), {
      marketingPushEnabled:
        typeof req.body?.marketingPushEnabled === 'boolean' ? req.body.marketingPushEnabled : undefined,
      marketingEmailEnabled:
        typeof req.body?.marketingEmailEnabled === 'boolean' ? req.body.marketingEmailEnabled : undefined,
      unsubscribeAll: req.body?.unsubscribeAll === true,
    });
    res.json({ preferences: prefs });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to update marketing consent.' });
  }
}

// ─── Admin: referral / reference codes ──────────────────────────────────────

function referralAdminFail(res: Response, err: any, fallback: string): void {
  res.status(err instanceof ReferralAdminError ? err.status : err?.status || 500).json({ error: err?.message || fallback, code: err?.code });
}

export async function adminListReferralCodes(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const state = String(req.query.state || '').toUpperCase();
    const role = String(req.query.role || '').toUpperCase();
    res.json(
      await listReferralCodes({
        state: ['ACTIVE', 'DISABLED', 'EXPIRED', 'NOT_STARTED'].includes(state) ? (state as any) : undefined,
        role: role === 'DRIVER' || role === 'PASSENGER' || role === 'ADMIN_ISSUED' ? role : undefined,
        code: req.query.code ? String(req.query.code) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        cursor: req.query.cursor ? String(req.query.cursor) : null,
      })
    );
  } catch (err: any) {
    referralAdminFail(res, err, 'Failed to list referral codes.');
  }
}

export async function adminGetReferralCode(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getReferralCodeDetail(req.params.code, { limit: req.query.limit ? Number(req.query.limit) : undefined, cursor: req.query.cursor ? String(req.query.cursor) : null }));
  } catch (err: any) {
    referralAdminFail(res, err, 'Failed to load referral code.');
  }
}

export async function adminCreateReferralCode(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.status(201).json(await createReferralCode(callerUid(req), req.body || {}));
  } catch (err: any) {
    referralAdminFail(res, err, 'Failed to create referral code.');
  }
}

export async function adminChangeReferralCode(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await changeReferralCode(callerUid(req), req.params.code, req.body || {}));
  } catch (err: any) {
    referralAdminFail(res, err, 'Failed to change referral code.');
  }
}

export async function adminExportReferralCodes(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const csv = await exportReferralCodesCsv(callerUid(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="referral-codes.csv"');
    res.send(csv);
  } catch (err: any) {
    referralAdminFail(res, err, 'Failed to export referral codes.');
  }
}
