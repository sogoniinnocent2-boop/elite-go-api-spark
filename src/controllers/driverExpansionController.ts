import { Request, Response } from 'express';
import {
  processOfflineActionQueue,
  getEarningsCoach,
  getDemandHeatmap,
  getVehicleHealth,
  addMileageLog,
  addVehicleDowntime,
  getDigitalVault,
  confirmVaultUpload,
  adminReviewVaultSlot,
  adminListVaultReviews,
  addFuelPurchase,
  getFuelIntelligence,
  getTripEvidence,
  appendTripEvidenceEvent,
  getShiftPlanner,
  upsertPersonalAvailability,
  listBenefits,
  adminPatchBenefitProvider,
  adminUpsertBenefitProvider,
  reportBenefitIssue,
  createFairnessDispute,
  adminPatchDispute,
  startSafetyCheckIn,
  confirmSafetyCheckIn,
  listSafetyCheckIns,
  adminListSafetyCheckIns,
  getMembership,
  getDriverRecognition,
  adminUpsertMembershipRule,
  getDriverIntelligence,
  adminIntelligenceOverview,
} from '../services/driverIntelligenceService';
import { listDriverDisputes } from '../services/driverExcellenceService';
import {
  getDriverSupportCase,
  driverReplySupportCase,
  reopenSupportCase,
  adminListSupportCases,
  adminPatchSupportCase,
  listDriverSupportCases,
} from '../services/driverPortalService';
import { db } from '../config/firebase';
import { countOf } from '../services/firestoreScan';
import { pageMeta, parsePageRequest, readPage } from '../services/adminPagination';
import { assertActiveAdmin } from '../middleware/roles';

function uid(req: Request): string | null {
  return (req as any).user?.uid ?? (req as any).uid ?? null;
}

function statusOf(e: any): number {
  return typeof e?.status === 'number' ? e.status : 400;
}

async function assertAdmin(adminUid: string, roles?: string[]): Promise<boolean> {
  return assertActiveAdmin(adminUid, roles);
}

export async function postProcessOfflineQueue(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await processOfflineActionQueue(driverUid, Math.min(50, Number(req.body?.limit) || 20)));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getCoach(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getEarningsCoach(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getHeatmap(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDemandHeatmap(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getHealth(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getVehicleHealth(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postMileage(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await addMileageLog(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postDowntime(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await addVehicleDowntime(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getVault(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDigitalVault(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postVaultConfirm(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await confirmVaultUpload(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function getFuel(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getFuelIntelligence(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postFuel(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await addFuelPurchase(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getEvidence(req: Request, res: Response) {
  const requester = uid(req);
  if (!requester) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getTripEvidence(req.params.tripId, requester));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function postEvidence(req: Request, res: Response) {
  const actor = uid(req);
  if (!actor) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await appendTripEvidenceEvent(req.params.tripId, actor, req.body ?? {}));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function getPlanner(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getShiftPlanner(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postAvailability(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await upsertPersonalAvailability(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getBenefits(req: Request, res: Response) {
  if (!uid(req)) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await listBenefits(true));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postBenefitReport(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(
      await reportBenefitIssue(driverUid, req.params.providerId, req.body?.reason || '')
    );
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postFairness(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await createFairnessDispute(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getFairness(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    // Prefer fairness channel when present; fall back to excellence disputes list
    const all = await listDriverDisputes(driverUid);
    res.json({
      disputes: all,
      note: 'Drivers cannot edit ledger records. Corrections require authorised Admin action.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postCheckInStart(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json(await startSafetyCheckIn(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postCheckInConfirm(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await confirmSafetyCheckIn(driverUid, req.params.id));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getCheckIns(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ checkIns: await listSafetyCheckIns(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getMembershipHandler(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getMembership(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getRecognitionHandler(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDriverRecognition(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getDriverClubHandler(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getDriverClubMembership } = await import('../services/eliteDriverClubService');
    res.json(await getDriverClubMembership(driverUid));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message, code: e.code });
  }
}

export async function getDemandIntelligenceHandler(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { getDriverDemandIntelligence } = await import('../services/demandIntelligenceService');
    const latitude = req.query.lat != null ? Number(req.query.lat) : null;
    const longitude = req.query.lng != null ? Number(req.query.lng) : null;
    res.json(
      await getDriverDemandIntelligence({
        driverUid,
        latitude: Number.isFinite(latitude) ? latitude : null,
        longitude: Number.isFinite(longitude) ? longitude : null,
      })
    );
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function adminDriverClubConfigGet(req: Request, res: Response) {
  try {
    const { getDriverClubConfig, adminDriverClubDistribution } = await import('../services/eliteDriverClubService');
    const [config, distribution] = await Promise.all([getDriverClubConfig(), adminDriverClubDistribution()]);
    res.json({ config, distribution });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function adminDriverClubConfigPut(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const { adminUpdateDriverClubConfig } = await import('../services/eliteDriverClubService');
    res.json(await adminUpdateDriverClubConfig(adminUid, req.body ?? {}));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message, code: e.code });
  }
}

export async function adminDemandIntelligenceHandler(_req: Request, res: Response) {
  try {
    const { getAdminDemandIntelligence } = await import('../services/demandIntelligenceService');
    res.json(await getAdminDemandIntelligence());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getIntelligence(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getDriverIntelligence(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

// Support escalation (not Founder)
export async function getSupportCaseDetail(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ case: await getDriverSupportCase(driverUid, req.params.caseId) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function postSupportReply(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      case: await driverReplySupportCase(driverUid, req.params.caseId, req.body?.body || req.body?.message),
    });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function postSupportReopen(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ case: await reopenSupportCase(driverUid, req.params.caseId, req.body?.note) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function getSupportCasesExpanded(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({
      cases: await listDriverSupportCases(driverUid),
      staffingNote: 'Response times depend on staffed support hours — not advertised as 24/7.',
      founderNote: 'Talk to the Founder remains a separate restricted channel.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

// ─── Admin ────────────────────────────────────────────────────────────────────

export async function adminGetIntelligence(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json(await adminIntelligenceOverview());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function adminVaultList(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const status = typeof req.query.status === 'string' ? req.query.status : 'PENDING_REVIEW';
  const rows = await adminListVaultReviews(status);
  // Total waiting, so the screen can say "showing the oldest 200 of N" (the list itself is oldest-first).
  const total = await countOf(db.collection('vaultReviewIndex').where('reviewStatus', '==', status)).catch(() => null);
  if (total !== null) res.setHeader('X-Total-Count', String(total));
  res.json(rows);
}

export async function adminVaultReview(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json({
      slot: await adminReviewVaultSlot(adminUid, req.params.driverUid, req.params.slot, req.body ?? {}),
    });
  } catch (e: any) {
    res.status(e.status || 400).json({
      error: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.currentReviewStatus !== undefined ? { currentReviewStatus: e.currentReviewStatus } : {}),
    });
  }
}

export async function adminBenefitsUpsert(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'MARKETING_ADMIN', 'FINANCE_ADMIN']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.status(201).json(await adminUpsertBenefitProvider(adminUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminBenefitsList(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json(await listBenefits(false));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function adminBenefitsPatch(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'MARKETING_ADMIN', 'FINANCE_ADMIN']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json(await adminPatchBenefitProvider(adminUid, req.params.providerId, req.body ?? {}));
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}

export async function adminMembershipRule(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'MARKETING_ADMIN']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.status(201).json(await adminUpsertMembershipRule(adminUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminFairnessPatch(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_AGENT']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json({ dispute: await adminPatchDispute(adminUid, req.params.disputeId, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminFairnessList(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_AGENT']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    const page = await readPage(db.collection('driverDisputes'), parsePageRequest(req.query, { limit: 100 }));
    res.json({ disputes: page.docs.map((d) => d.data()), ...pageMeta(page) });
  } catch (e: any) {
    res.status(e?.status === 400 ? 400 : 500).json({ error: e?.status === 400 ? e.message : 'Could not load disputes.' });
  }
}

export async function adminCheckIns(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    const out = await adminListSafetyCheckIns(parsePageRequest(req.query, { limit: 100 }));
    res.json({ checkIns: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (e: any) {
    res.status(e?.status === 400 ? 400 : 500).json({ error: e?.status === 400 ? e.message : 'Could not load check-ins.' });
  }
}

export async function adminSupportList(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'SUPPORT_AGENT', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  try {
    const out = await adminListSupportCases(status, parsePageRequest(req.query, { limit: 100 }));
    res.json({
      cases: out.rows,
      hasMore: out.hasMore,
      nextCursor: out.nextCursor,
      pageSize: out.pageSize,
      note: 'Ordinary support cases only. Founder Inbox remains restricted.',
    });
  } catch (e: any) {
    res.status(e?.status === 400 ? 400 : 500).json({ error: e?.status === 400 ? e.message : 'Could not load support cases.' });
  }
}

export async function adminSupportPatch(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid, ['OPERATIONS_ADMIN', 'SUPPORT_AGENT', 'SAFETY_OFFICER']))) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  try {
    res.json({ case: await adminPatchSupportCase(adminUid, req.params.caseId, req.body ?? {}) });
  } catch (e: any) {
    res.status(statusOf(e)).json({ error: e.message });
  }
}
