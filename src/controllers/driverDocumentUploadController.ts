import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { storeDriverDocument } from '../services/driverDocumentMediaStore';

function sendErr(res: Response, error: any) {
  const status = error?.status || 500;
  res.status(status).json({
    error: error?.message || 'Document upload error.',
    code: error?.code || undefined,
  });
}

export async function driverDocumentUploadHandler(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const uid = req.uid || '';
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const stored = await storeDriverDocument({
      uid,
      bytes,
      docType: req.query?.docType != null ? String(req.query.docType) : null,
      fileName: req.query?.fileName != null ? String(req.query.fileName) : null,
      contentTypeHint: req.headers['content-type'] ? String(req.headers['content-type']) : null,
    });
    res.status(201).json(stored);
  } catch (error: any) {
    sendErr(res, error);
  }
}
