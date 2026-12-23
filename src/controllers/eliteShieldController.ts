import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  createShieldAppeal,
  decideShieldFinding,
  getShieldOverview,
  getSubjectTrustPassport,
  listDocumentRegistry,
  listShieldAppeals,
  listShieldFindings,
  runShieldRiskScan,
} from '../services/eliteShieldService';

function sendErr(res: Response, error: any) {
  const status = error?.status || 500;
  res.status(status).json({
    error: error?.message || 'Elite Shield error.',
    code: error?.code || undefined,
  });
}

export async function shieldOverviewHandler(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await getShieldOverview());
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldTrustPassportHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = String(req.params.uid || '');
    res.json(await getSubjectTrustPassport(uid));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldFindingsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(
      await listShieldFindings({
        status: req.query.status ? String(req.query.status) : undefined,
        severity: req.query.severity ? String(req.query.severity) : undefined,
        category: req.query.category ? String(req.query.category) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 80,
      })
    );
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldDecideFindingHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const adminUid = req.uid || '';
    const findingId = String(req.params.findingId || '');
    const decision = String(req.body?.decision || '').toUpperCase();
    const allowed = ['CLEAR', 'BLOCKED', 'SUSPENDED', 'RESOLVED', 'REVIEW_REQUIRED'];
    if (!allowed.includes(decision)) {
      res.status(400).json({ error: `decision must be one of ${allowed.join(', ')}` });
      return;
    }
    const result = await decideShieldFinding({
      adminUid,
      findingId,
      decision: decision as any,
      reason: String(req.body?.reason || ''),
    });
    res.json(result);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldRiskScanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const adminUid = req.uid || '';
    const limit = req.body?.limit != null ? Number(req.body.limit) : 200;
    res.json(await runShieldRiskScan({ adminUid, limit }));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldDocumentsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(
      await listDocumentRegistry({
        ownerUid: req.query.ownerUid ? String(req.query.ownerUid) : undefined,
        category: req.query.category ? String(req.query.category) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 80,
      })
    );
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldAppealsHandler(_req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await listShieldAppeals(50));
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function shieldCreateAppealHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const subjectUid = req.uid || '';
    const row = await createShieldAppeal({
      subjectUid,
      findingId: req.body?.findingId ? String(req.body.findingId) : undefined,
      message: String(req.body?.message || ''),
    });
    res.status(201).json(row);
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function fraudAlertsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { listFraudAlerts } = await import('../services/fraudSignalService');
    res.json(
      await listFraudAlerts({
        category: req.query.category ? String(req.query.category) : undefined,
        severity: req.query.severity ? String(req.query.severity) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 100,
      })
    );
  } catch (error: any) {
    sendErr(res, error);
  }
}

export async function fraudScanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { runFraudSignalScan } = await import('../services/fraudSignalService');
    res.json(await runFraudSignalScan({ adminUid: req.uid || '' }));
  } catch (error: any) {
    sendErr(res, error);
  }
}
