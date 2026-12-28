import express, { Router, Request, Response, NextFunction } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { publicResolverLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import { getDocumentStore } from '../db/documentStore';
import {
  FileError,
  MAX_FILE_BYTES,
  deletePrivateFile,
  issueFileAccessUrl,
  parseStorageKey,
  privateFileMeta,
  putPrivateFile,
  readFileByAccessToken,
  readPrivateFile,
} from '../db/privateFiles';

const router = Router();

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req as AuthenticatedRequest, res).catch((err) => {
      if (err instanceof FileError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      next(err);
    });
  };

const REVIEWERS = ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

async function authorize(uid: string, key: string): Promise<{ reviewer: boolean }> {
  const { owner } = parseStorageKey(key);
  if (owner === uid) return { reviewer: false };
  const admin = (await getDocumentStore().doc(`admin_users/${uid}`).get()).raw();
  if (admin?.isActive === true && admin.status === 'ACTIVE' && admin.stagingTestData !== true && REVIEWERS.includes(admin.role)) {
    return { reviewer: true };
  }
  throw new FileError(403, 'FILE_FORBIDDEN', 'You do not have access to this file.');
}

function send(res: Response, file: { bytes: Buffer; contentType: string }) {
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.status(200).send(file.bytes);
}

const keyOf = (req: Request) => String(req.query.path || '');

router.get('/access/:token', publicResolverLimiter, handle(async (req, res) => {
  const file = await readFileByAccessToken(String(req.params.token));
  if (!file) throw new FileError(404, 'FILE_LINK_EXPIRED', 'This file link has expired.');
  send(res, file);
}));

router.put('/object', authenticate, sensitiveOperationLimiter, express.raw({ type: () => true, limit: MAX_FILE_BYTES }), handle(async (req, res) => {
  res.status(201).json(await putPrivateFile(keyOf(req), req.uid!, req.body));
}));

router.get('/object', authenticate, handle(async (req, res) => {
  const key = keyOf(req);
  const { reviewer } = await authorize(req.uid!, key);
  const file = await readPrivateFile(key);
  if (!file) throw new FileError(404, 'FILE_NOT_FOUND', 'File not found.');
  if (reviewer) {
    const { logAdminAction } = await import('../audit/auditLogger');
    await logAdminAction(req.uid!, 'PRIVATE_FILE_VIEW', 'private_files', key, {});
  }
  send(res, file);
}));

router.get('/metadata', authenticate, handle(async (req, res) => {
  const key = keyOf(req);
  await authorize(req.uid!, key);
  const meta = await privateFileMeta(key);
  if (!meta) throw new FileError(404, 'FILE_NOT_FOUND', 'File not found.');
  res.json({ ...meta, status: 'STORED' });
}));

router.post('/link', authenticate, handle(async (req, res) => {
  const key = String(req.body?.path || '');
  await authorize(req.uid!, key);
  if (!(await privateFileMeta(key))) throw new FileError(404, 'FILE_NOT_FOUND', 'File not found.');
  res.json({ url: await issueFileAccessUrl(key, 5 * 60_000), expiresIn: 300 });
}));

router.delete('/object', authenticate, handle(async (req, res) => {
  const key = keyOf(req);
  const { owner } = parseStorageKey(key);
  if (owner !== req.uid) throw new FileError(403, 'FILE_FORBIDDEN', 'You can only delete your own files.');
  await deletePrivateFile(key);
  res.json({ ok: true });
}));

export default router;
