import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { decideDocumentRenewal, listPendingRenewals } from '../services/documentRenewalService';

function sendErr(res: Response, error: any) {
  const status = typeof error?.status === 'number' ? error.status : 500;
  res.status(status).json({ error: status === 500 ? 'Internal error' : error.message, code: error?.code });
}

export async function listRenewalsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(await listPendingRenewals(req.query.limit ? Number(req.query.limit) : 100));
  } catch (error) {
    sendErr(res, error);
  }
}

export async function decideRenewalHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    res.json(
      await decideDocumentRenewal({
        adminUid: req.uid || '',
        submissionId: String(req.params.submissionId),
        decision: String(req.body?.decision ?? '').toUpperCase() as 'APPROVED' | 'REJECTED',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
      })
    );
  } catch (error) {
    sendErr(res, error);
  }
}