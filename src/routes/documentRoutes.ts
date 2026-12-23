import { Router, Request, Response } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { publicResolverLimiter, sensitiveOperationLimiter } from '../middleware/rateLimiter';
import {
  DocumentError,
  REVOKE_ROLES,
  SIGNING_ROLES,
  checkFileIntegrity,
  createShareLink,
  downloadOwnDocument,
  listOwnDocuments,
  openSharedDocument,
  recordSignature,
  revokeDocument,
  revokeShareLink,
  verifyByToken,
  type PublicVerification,
} from '../documents/documentRegistry';
import { BRAND_COLOURS } from '../documents/brandConfig';
import { escapeHtml } from '../services/emailTemplates';
import { db } from '../config/firebase';

function guard(fn: (req: any, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      if (e instanceof DocumentError) {
        res.status(e.status).json({ error: e.message, code: e.code });
        return;
      }
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

function verifyHtml(v: PublicVerification): string {
  const colour = v.outcome === 'GENUINE_CURRENT' ? BRAND_COLOURS.greenOnLight : v.outcome === 'NOT_FOUND' || v.outcome === 'REVOKED' ? BRAND_COLOURS.danger : BRAND_COLOURS.warning;
  const rows = v.reference
    ? `<table role="presentation" style="margin:12px 0;font-size:14px"><tr><td style="padding:2px 12px 2px 0;color:#4B5B52">Reference</td><td><b>${escapeHtml(v.reference)}</b></td></tr>` +
      `<tr><td style="padding:2px 12px 2px 0;color:#4B5B52">Document</td><td>${escapeHtml(v.kindLabel ?? '')}</td></tr>` +
      `<tr><td style="padding:2px 12px 2px 0;color:#4B5B52">Version</td><td>${v.version}</td></tr>` +
      `<tr><td style="padding:2px 12px 2px 0;color:#4B5B52">Issued</td><td>${escapeHtml(v.issuedDate ?? '')}</td></tr></table>`
    : '';
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow"><title>Elite Go document check</title></head>' +
    `<body style="margin:0;background:${BRAND_COLOURS.pageBackground};font-family:Arial,Helvetica,sans-serif;color:${BRAND_COLOURS.ink}">` +
    `<main style="max-width:520px;margin:0 auto;padding:24px 16px"><div style="background:${BRAND_COLOURS.ink};color:${BRAND_COLOURS.primaryGreen};padding:16px 20px;border-radius:10px 10px 0 0;font-weight:bold;font-size:20px">ELITE GO</div>` +
    `<div style="background:#fff;padding:20px;border-radius:0 0 10px 10px"><h1 style="font-size:18px;margin:0 0 8px;color:${colour}">${escapeHtml(v.message)}</h1>${rows}` +
    `<p style="font-size:12px;color:#4B5B52;margin:12px 0 0">${escapeHtml(v.notice)}</p></div></main></body></html>`
  );
}

/** Mounted at /api/v1/documents */
export const documentRouter = Router();

/** PUBLIC. Reveals only reference, kind, version, issue date and status. HTML for browsers (QR scans), JSON on request. */
documentRouter.get('/verify/:token', publicResolverLimiter, guard(async (req, res) => {
  const v = await verifyByToken(String(req.params.token));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.query.format === 'json' || String(req.headers.accept || '').includes('application/json')) {
    res.status(v.outcome === 'NOT_FOUND' ? 404 : 200).json(v);
    return;
  }
  res.status(v.outcome === 'NOT_FOUND' ? 404 : 200).type('html').send(verifyHtml(v));
}));

documentRouter.post('/verify/:token/check', publicResolverLimiter, guard(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await checkFileIntegrity(String(req.params.token), String(req.body?.sha256 ?? '')));
}));

/** PUBLIC but unguessable + expiring + revocable. Streams the file; never exposes a storage URL. */
documentRouter.get('/shared/:token', publicResolverLimiter, guard(async (req, res) => {
  const out = await openSharedDocument(String(req.params.token));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${out.reference}.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.send(out.bytes);
}));

/** The signed-in user's own document wallet. */
documentRouter.get('/mine', authenticate, guard(async (req: AuthenticatedRequest, res) => {
  res.json({ documents: await listOwnDocuments(req.uid!) });
}));

documentRouter.get('/:docId/download', authenticate, sensitiveOperationLimiter, guard(async (req: AuthenticatedRequest, res) => {
  const out = await downloadOwnDocument(req.uid!, String(req.params.docId));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${out.reference}-v${out.version}.pdf"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(out.bytes);
}));

documentRouter.post('/:docId/share', authenticate, sensitiveOperationLimiter, guard(async (req: AuthenticatedRequest, res) => {
  const link = await createShareLink(req.uid!, String(req.params.docId), Number(req.body?.ttlMinutes) > 0 ? Number(req.body.ttlMinutes) * 60_000 : undefined);
  res.status(201).json(link);
}));

documentRouter.post('/share/:linkId/revoke', authenticate, guard(async (req: AuthenticatedRequest, res) => {
  await revokeShareLink(req.uid!, String(req.params.linkId));
  res.json({ revoked: true });
}));

/** Mounted at /api/v1/admin/documents */
export const adminDocumentRouter = Router();

adminDocumentRouter.post('/:docId/revoke', authenticate, requireRole(REVOKE_ROLES), guard(async (req: AuthenticatedRequest, res) => {
  res.json(await revokeDocument(req.uid!, String(req.params.docId), String(req.body?.reason ?? '')));
}));

adminDocumentRouter.post('/:docId/sign', authenticate, requireRole(SIGNING_ROLES), guard(async (req: AuthenticatedRequest, res) => {
  const adminDoc = await db.collection('admin_users').doc(req.uid!).get();
  const role = String(adminDoc.get('role') ?? '');
  res.status(201).json(await recordSignature({ signerUid: req.uid!, docId: String(req.params.docId), purpose: String(req.body?.purpose ?? ''), signerRole: role }));
}));

adminDocumentRouter.get('/:docId/access-log', authenticate, requireRole(REVOKE_ROLES), guard(async (req: AuthenticatedRequest, res) => {
  const snap = await db.collection('document_access_events').where('docId', '==', String(req.params.docId)).limit(200).get();
  res.json({ events: snap.docs.map((d) => d.data()).sort((a, b) => Number(b.atMs) - Number(a.atMs)) });
}));

/** Mounted at /api/v1/me/email-preferences. Only marketing can be switched off. */
export const emailPreferenceRouter = Router();

const ESSENTIAL_NOTE = 'Security, account, payment and compliance emails are always sent because they protect your account and are required to run the service.';

emailPreferenceRouter.get('/', authenticate, guard(async (req: AuthenticatedRequest, res) => {
  const snap = await db.collection('email_preferences').doc(req.uid!).get();
  res.json({ marketingOptIn: snap.exists && snap.get('marketingOptIn') === true, updatedAtMs: snap.exists ? snap.get('updatedAtMs') ?? null : null, essentialNote: ESSENTIAL_NOTE });
}));

emailPreferenceRouter.put('/', authenticate, sensitiveOperationLimiter, guard(async (req: AuthenticatedRequest, res) => {
  if (typeof req.body?.marketingOptIn !== 'boolean') {
    res.status(400).json({ error: 'Choose on or off for marketing emails.', code: 'INVALID' });
    return;
  }
  // Only the marketing switch exists. Anything else in the body is ignored, so essential mail can never be disabled here.
  await db.collection('email_preferences').doc(req.uid!).set({ marketingOptIn: req.body.marketingOptIn, updatedAtMs: Date.now(), source: 'USER_SETTING' }, { merge: true });
  res.json({ marketingOptIn: req.body.marketingOptIn, essentialNote: ESSENTIAL_NOTE });
}));