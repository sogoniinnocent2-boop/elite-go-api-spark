import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  assertDriverReadyForApproval,
  decideEliteScan,
  getEliteScan,
  getEliteScanConfig,
  listEliteScans,
  migrateLegacyDriversForEliteScan,
  EliteScanDecision,
} from '../services/eliteScanService';
import { normalizeCriticalFailures } from '../services/eliteScanSafety';

export async function getEliteScanConfigHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const config = await getEliteScanConfig();
  res.status(200).json({
    ...config,
    notice:
      'Renewal fee is configurable and not charged in this pilot. AI scoring remains off until a real provider is configured.',
  });
}

export async function listEliteScansHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const driverUid = typeof req.query.driverUid === 'string' && req.query.driverUid.trim() ? req.query.driverUid.trim().slice(0, 128) : undefined;
  const items = await listEliteScans(status, 80, driverUid);
  res.status(200).json({ items, count: items.length });
}

export async function getEliteScanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const scanId = String(req.params.scanId || '').trim();
  if (!scanId) {
    res.status(400).json({ error: 'scanId required' });
    return;
  }
  const scan = await getEliteScan(scanId);
  if (!scan) {
    res.status(404).json({ error: 'Elite Scan not found' });
    return;
  }
  res.status(200).json(scan);
}

export async function decideEliteScanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const scanId = String(req.params.scanId || '').trim();
  const {
    decision,
    exteriorScore,
    interiorScore,
    reason,
    correctionInstructions,
    detectedIssues,
    safetyChecklist,
    criticalFailures,
    authorisedReinspectionId,
    reinspectionAuditReason,
    confirmManualReview,
  } = req.body || {};

  const allowed: EliteScanDecision[] = ['APPROVED', 'REJECTED', 'CORRECTIONS_REQUESTED'];
  if (!allowed.includes(decision)) {
    res.status(400).json({ error: 'decision must be APPROVED, REJECTED, or CORRECTIONS_REQUESTED' });
    return;
  }

  try {
    const result = await decideEliteScan({
      adminUid,
      scanId,
      decision,
      exteriorScore: exteriorScore == null ? null : Number(exteriorScore),
      interiorScore: interiorScore == null ? null : Number(interiorScore),
      reason: String(reason || ''),
      correctionInstructions: correctionInstructions ? String(correctionInstructions) : '',
      detectedIssues: Array.isArray(detectedIssues) ? detectedIssues.map(String) : [],
      safetyChecklist: Array.isArray(safetyChecklist) ? safetyChecklist : null,
      criticalFailures: Array.isArray(criticalFailures) ? normalizeCriticalFailures(criticalFailures) : null,
      authorisedReinspectionId: authorisedReinspectionId ? String(authorisedReinspectionId) : null,
      reinspectionAuditReason: reinspectionAuditReason ? String(reinspectionAuditReason) : null,
      confirmManualReview: confirmManualReview === true,
    });
    res.status(200).json(result);
  } catch (err: any) {
    res.status(err.status || 500).json({
      error: err.message || 'Elite Scan decision failed',
      ...(err.code ? { code: err.code } : {}),
      ...(err.eligibility
        ? {
            eligibility: {
              outcome: err.eligibility.outcome,
              vehicleClass: err.eligibility.vehicleClass,
              reasons: err.eligibility.reasons,
            },
          }
        : {}),
    });
  }
}

export async function checkDriverApprovalGateHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const driverUid = String(req.params.driverUid || '').trim();
  if (!driverUid) {
    res.status(400).json({ ready: false, blockReason: 'Valid driverUid is required.', error: 'Valid driverUid is required.' });
    return;
  }
  try {
    const block = await assertDriverReadyForApproval(driverUid);
    res.status(200).json({ ready: !block, blockReason: block });
  } catch (err: any) {
    res.status(err.status || 500).json({ ready: false, blockReason: err.message || 'Approval gate failed', error: err.message });
  }
}

export async function migrateLegacyEliteScanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const adminUid = req.uid!;
  const dryRun = req.body?.dryRun !== false;
  const limit = req.body?.limit == null ? undefined : Number(req.body.limit);
  try {
    const result = await migrateLegacyDriversForEliteScan({ adminUid, dryRun, limit });
    res.status(200).json(result);
  } catch (err: any) {
    res.status(err.status || 500).json({ error: err.message || 'Legacy Elite Scan migration failed' });
  }
}
