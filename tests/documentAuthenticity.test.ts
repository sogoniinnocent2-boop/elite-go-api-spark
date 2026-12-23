/**
 * Document registry, public verification, secure download, share links, signature records, revocation,
 * and marketing-consent email suppression. Real services + HTTP routes against the local Firestore emulator.
 */
import request from 'supertest';
import crypto from 'crypto';

jest.mock('../src/middleware/rateLimiter', () => {
  const actual = jest.requireActual('../src/middleware/rateLimiter');
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? pass : v]));
});

import app from '../src/app';
import { db } from '../src/config/firebase';
import { finaliseDocument, reserveDocument, validSignaturesFor, DocumentError } from '../src/documents/documentRegistry';
import { renderBrandedPdf, drawAuthenticityBlock } from '../src/documents/pdfBranding';
import { sendEmailWithRetry, DevConsoleEmailProvider } from '../src/services/emailService';
import { pdfText } from './helpers/pdfInspect';

const maybe = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

maybe('document authenticity (emulator + HTTP)', () => {
  const run = `da${Date.now().toString(36)}`;
  const owner = `${run}-owner`;
  const other = `${run}-other`;
  const superAdmin = `${run}-super`;
  const opsAdmin = `${run}-ops`;
  const support = `${run}-support`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  let seq = 0;

  beforeAll(async () => {
    await db.collection('admin_users').doc(superAdmin).set({ uid: superAdmin, role: 'SUPER_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(opsAdmin).set({ uid: opsAdmin, role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(support).set({ uid: support, role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
  });

  /** Issue a real branded PDF through the full reserve -> render -> finalise path. */
  async function issue(ownerUid = owner, supersedes?: string, approval: 'NOT_APPLICABLE' | 'PENDING' | 'APPROVED' = 'NOT_APPLICABLE') {
    seq += 1;
    const srcId = `${run}-src${seq}`;
    const res = await reserveDocument({ kind: 'STATEMENT', title: 'Test statement', ownerUid, approval, supersedesDocId: supersedes ?? null, source: { collection: 'test_document_bytes', id: srcId, field: 'pdfBase64' } });
    const opts = { title: 'Test statement', kindLabel: 'Earnings statement', reference: res.reference, version: res.version, issuedAtMs: res.issuedAtMs, verifyUrl: res.verifyUrl, approval };
    const pdf = await renderBrandedPdf(opts, (doc) => {
      doc.fillColor('#0D1712').text(`Body ${seq}`);
      drawAuthenticityBlock(doc, opts);
    });
    await db.collection('test_document_bytes').doc(srcId).set({ pdfBase64: pdf.toString('base64') });
    await finaliseDocument(res.docId, pdf);
    return { ...res, pdf };
  }

  it('reserve -> render -> finalise stores only a token hash and the SHA-256 of the final bytes', async () => {
    const d = await issue();
    const rec = (await db.collection('issued_documents').doc(d.docId).get()).data()!;
    expect(rec.status).toBe('ISSUED');
    expect(rec.sha256).toBe(sha(d.pdf));
    expect(rec.tokenHash).toBe(sha(d.token));
    expect(JSON.stringify(rec)).not.toContain(d.token); // raw token is never stored
    expect(rec.reference).toMatch(/^EG-STA-\d{8}-[0-9A-F]{8}$/);
    expect(pdfText(d.pdf).replace(/\n/g, '')).toContain(d.verifyUrl);
    await expect(finaliseDocument(d.docId, Buffer.from('tampered'))).rejects.toMatchObject({ code: 'ALREADY_FINALISED' }); // immutable once issued
  });

  describe('public verification page', () => {
    it('shows current/genuine with minimal data and no private information', async () => {
      const d = await issue();
      const json = await request(app).get(`/api/v1/documents/verify/${d.token}?format=json`);
      expect(json.status).toBe(200);
      expect(json.body.outcome).toBe('GENUINE_CURRENT');
      expect(json.body.reference).toBe(d.reference);
      expect(Object.keys(json.body).sort()).toEqual(['issuedDate', 'kindLabel', 'message', 'notice', 'outcome', 'reference', 'version']);
      const raw = JSON.stringify(json.body);
      expect(raw).not.toContain(owner);
      expect(raw).not.toMatch(/sha256|ownerUid|tokenHash|source/i);
      expect(json.body.notice).toMatch(/does not confirm anyone.s identity/);
      expect(json.body.notice).toMatch(/not a government or regulatory approval/);
      const html = await request(app).get(`/api/v1/documents/verify/${d.token}`);
      expect(html.status).toBe(200);
      expect(html.headers['content-type']).toMatch(/html/);
      expect(html.headers['cache-control']).toBe('no-store');
      expect(html.text).toContain('lang="en"');
      expect(html.text).toContain('name="viewport"');
      expect(html.text).toContain(d.reference);
      expect(html.text).not.toContain(owner);
    });
    it('unknown, malformed and guessed tokens all return the same NOT_FOUND', async () => {
      for (const t of ['x', 'a'.repeat(32), 'not a token!!', crypto.randomBytes(24).toString('base64url')]) {
        const r = await request(app).get(`/api/v1/documents/verify/${encodeURIComponent(t)}?format=json`);
        expect(r.status).toBe(404);
        expect(r.body.outcome).toBe('NOT_FOUND');
      }
    });
    it('awaiting verification: reserved but never finalised is not reported genuine', async () => {
      const r = await reserveDocument({ kind: 'RECEIPT', title: 'x', ownerUid: owner });
      const json = await request(app).get(`/api/v1/documents/verify/${r.token}?format=json`);
      expect(json.body.outcome).toBe('AWAITING_VERIFICATION');
    });
    it('superseded: a newer version replaces the old one and the old one says so', async () => {
      const v1 = await issue();
      const v2 = await issue(owner, v1.docId);
      expect(v2.version).toBe(2);
      expect((await request(app).get(`/api/v1/documents/verify/${v1.token}?format=json`)).body.outcome).toBe('GENUINE_SUPERSEDED');
      expect((await request(app).get(`/api/v1/documents/verify/${v2.token}?format=json`)).body.outcome).toBe('GENUINE_CURRENT');
      await expect(reserveDocument({ kind: 'STATEMENT', title: 'x', ownerUid: other, supersedesDocId: v2.docId })).rejects.toBeInstanceOf(DocumentError); // can't supersede someone else's
    });
    it('hash check: identical bytes match; any modification is reported as not matching; a hash is not identity', async () => {
      const d = await issue();
      const ok = await request(app).post(`/api/v1/documents/verify/${d.token}/check`).send({ sha256: sha(d.pdf) });
      expect(ok.body.fileMatchesIssued).toBe(true);
      const mod = Buffer.concat([d.pdf, Buffer.from(' ')]);
      const bad = await request(app).post(`/api/v1/documents/verify/${d.token}/check`).send({ sha256: sha(mod) });
      expect(bad.body.fileMatchesIssued).toBe(false);
      expect(bad.body.message).toMatch(/does not match|changed|modified/i);
      const junk = await request(app).post(`/api/v1/documents/verify/${d.token}/check`).send({ sha256: 'zz' });
      expect(junk.body.fileMatchesIssued).toBeNull();
    });
  });

  describe('secure owner download and wallet', () => {
    it('owner downloads exactly the issued bytes (integrity checked) and the access is logged', async () => {
      const d = await issue();
      const r = await request(app).get(`/api/v1/documents/${d.docId}/download`).set(auth(owner)).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toMatch(/application\/pdf/);
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(sha(r.body as Buffer)).toBe(sha(d.pdf));
      const log = await db.collection('document_access_events').where('docId', '==', d.docId).get();
      expect(log.docs.map((x) => x.get('action'))).toContain('DOWNLOAD');
    });
    it('another user, an unauthenticated caller, and a missing id all get no access (same 404 for not-yours and missing)', async () => {
      const d = await issue();
      expect((await request(app).get(`/api/v1/documents/${d.docId}/download`)).status).toBe(401);
      const notMine = await request(app).get(`/api/v1/documents/${d.docId}/download`).set(auth(other));
      const missing = await request(app).get(`/api/v1/documents/doesnotexist/download`).set(auth(other));
      expect(notMine.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(notMine.body).toEqual(missing.body);
    });
    it('a corrupted stored file is refused (integrity failure) instead of being sent', async () => {
      const d = await issue();
      const src = (await db.collection('issued_documents').doc(d.docId).get()).get('source');
      await db.collection(src.collection).doc(src.id).set({ pdfBase64: Buffer.from('%PDF-1.4 tampered').toString('base64') });
      const r = await request(app).get(`/api/v1/documents/${d.docId}/download`).set(auth(owner));
      expect(r.status).toBe(500);
      expect(r.body.code).toBe('INTEGRITY_FAILED');
      const audit = await db.collection('document_audit_events').where('docId', '==', d.docId).get();
      expect(audit.docs.map((x) => x.get('action'))).toContain('INTEGRITY_MISMATCH_ON_DOWNLOAD');
    });
    it('the wallet lists only the caller’s documents and no hashes or tokens', async () => {
      const mine = await issue(`${run}-walletA`);
      await issue(`${run}-walletB`);
      const r = await request(app).get('/api/v1/documents/mine').set(auth(`${run}-walletA`));
      expect(r.status).toBe(200);
      expect(r.body.documents.map((x: any) => x.docId)).toEqual([mine.docId]);
      expect(JSON.stringify(r.body)).not.toMatch(/tokenHash|ownerUid|"source"/);
    });
  });

  describe('expiring, revocable share links', () => {
    it('a link opens the PDF, is unguessable, only a hash is stored, and each open is logged', async () => {
      const d = await issue();
      const mk = await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({ ttlMinutes: 60 });
      expect(mk.status).toBe(201);
      expect(mk.body.token.length).toBeGreaterThanOrEqual(30);
      const stored = (await db.collection('document_share_links').doc(mk.body.linkId).get()).data()!;
      expect(stored.tokenHash).toBe(sha(mk.body.token));
      expect(JSON.stringify(stored)).not.toContain(mk.body.token);
      const open = await request(app).get(mk.body.path);
      expect(open.status).toBe(200);
      expect(open.headers['content-type']).toMatch(/pdf/);
      expect(open.headers['cache-control']).toBe('no-store');
      const log = await db.collection('document_access_events').where('docId', '==', d.docId).get();
      expect(log.docs.map((x) => x.get('action'))).toContain('SHARE_LINK_OPENED');
    });
    it('the TTL is clamped to 5 minutes..7 days', async () => {
      const d = await issue();
      const tiny = await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({ ttlMinutes: 0.01 });
      const huge = await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({ ttlMinutes: 999999 });
      expect(tiny.body.expiresAtMs - Date.now()).toBeGreaterThan(4 * 60_000);
      expect(huge.body.expiresAtMs - Date.now()).toBeLessThanOrEqual(7 * 86_400_000 + 5_000);
    });
    it('expired, revoked, and non-owner attempts are refused', async () => {
      const d = await issue();
      const link = (await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({})).body;
      expect((await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(other)).send({})).status).toBe(404);
      expect((await request(app).post(`/api/v1/documents/share/${link.linkId}/revoke`).set(auth(other))).status).toBe(404);
      await db.collection('document_share_links').doc(link.linkId).set({ expiresAtMs: Date.now() - 1000 }, { merge: true });
      const expired = await request(app).get(link.path);
      expect(expired.status).toBe(410);
      expect(expired.body.code).toBe('LINK_EXPIRED');
      const link2 = (await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({})).body;
      expect((await request(app).post(`/api/v1/documents/share/${link2.linkId}/revoke`).set(auth(owner))).body.revoked).toBe(true);
      const revoked = await request(app).get(link2.path);
      expect(revoked.status).toBe(410);
      expect(revoked.body.code).toBe('LINK_REVOKED');
      expect((await request(app).get('/api/v1/documents/shared/' + 'A'.repeat(32))).status).toBe(404);
    });
    it('only the current version is shareable and an old link stops working once superseded', async () => {
      const v1 = await issue();
      const link = (await request(app).post(`/api/v1/documents/${v1.docId}/share`).set(auth(owner)).send({})).body;
      const v2 = await issue(owner, v1.docId);
      expect((await request(app).get(link.path)).status).toBe(410);
      expect((await request(app).post(`/api/v1/documents/${v1.docId}/share`).set(auth(owner)).send({})).status).toBe(409);
      expect((await request(app).post(`/api/v1/documents/${v2.docId}/share`).set(auth(owner)).send({})).status).toBe(201);
    });
  });

  describe('revocation', () => {
    it('only authorised admin roles, with a reason; the verify page, download and share links all stop treating it as current', async () => {
      const d = await issue();
      const link = (await request(app).post(`/api/v1/documents/${d.docId}/share`).set(auth(owner)).send({})).body;
      expect((await request(app).post(`/api/v1/admin/documents/${d.docId}/revoke`).set(auth(owner)).send({ reason: 'because' })).status).toBe(403);
      expect((await request(app).post(`/api/v1/admin/documents/${d.docId}/revoke`).set(auth(support)).send({ reason: 'because' })).status).toBe(403);
      expect((await request(app).post(`/api/v1/admin/documents/${d.docId}/revoke`).set(auth(opsAdmin)).send({ reason: '' })).status).toBe(400);
      expect((await request(app).post(`/api/v1/admin/documents/${d.docId}/revoke`).set(auth(opsAdmin)).send({ reason: 'Issued in error' })).status).toBe(200);
      expect((await request(app).get(`/api/v1/documents/verify/${d.token}?format=json`)).body.outcome).toBe('REVOKED');
      const dl = await request(app).get(`/api/v1/documents/${d.docId}/download`).set(auth(owner));
      expect(dl.status).toBe(410);
      expect((await request(app).get(link.path)).status).toBe(410);
      const audit = await db.collection('document_audit_events').where('docId', '==', d.docId).get();
      expect(audit.docs.map((x) => x.get('action'))).toContain('REVOKED');
    });
  });

  describe('signature records', () => {
    it('only SUPER_ADMIN may sign, with a purpose, only an issued document, and it binds the version and hash', async () => {
      const d = await issue();
      const url = `/api/v1/admin/documents/${d.docId}/sign`;
      expect((await request(app).post(url).set(auth(opsAdmin)).send({ purpose: 'Approve statement' })).status).toBe(403);
      expect((await request(app).post(url).set(auth(owner)).send({ purpose: 'Approve statement' })).status).toBe(403);
      expect((await request(app).post(url).set(auth(superAdmin)).send({ purpose: '' })).status).toBe(400);
      const ok = await request(app).post(url).set(auth(superAdmin)).send({ purpose: 'Approve statement' });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ docId: d.docId, version: 1, documentSha256: sha(d.pdf), signerUid: superAdmin, method: 'AUTHENTICATED_ELECTRONIC_RECORD' });
      expect(JSON.stringify(ok.body)).not.toMatch(/image|base64|handwrit/i);
      expect(await validSignaturesFor(d.docId)).toHaveLength(1);
      // superseding invalidates the old signature: the new version carries none until signed again
      const v2 = await issue(owner, d.docId);
      expect(await validSignaturesFor(d.docId)).toHaveLength(0);
      expect(await validSignaturesFor(v2.docId)).toHaveLength(0);
      expect((await request(app).post(url).set(auth(superAdmin)).send({ purpose: 'Approve statement' })).status).toBe(409); // superseded: not signable
    });
    it('a pending document cannot be signed', async () => {
      const r = await reserveDocument({ kind: 'RECEIPT', title: 'x', ownerUid: owner });
      expect((await request(app).post(`/api/v1/admin/documents/${r.docId}/sign`).set(auth(superAdmin)).send({ purpose: 'Approve receipt' })).status).toBe(409);
    });
  });

  describe('approval marks inside issued PDFs', () => {
    it('pending shows no approval; approved shows the internal mark and what it means', async () => {
      expect(pdfText((await issue(owner, undefined, 'PENDING')).pdf)).not.toContain('APPROVED BY ELITE GO');
      const approved = pdfText((await issue(owner, undefined, 'APPROVED')).pdf).replace(/\s+/g, ' ');
      expect(approved).toContain('APPROVED BY ELITE GO');
      expect(approved).toContain('not a government, regulatory or third-party approval');
    });
  });

  describe('email categories and consent', () => {
    const provider = new DevConsoleEmailProvider();
    const key = (t: string) => `${run}-${t}-${crypto.randomBytes(4).toString('hex')}`;
    const logFor = async (k: string) => (await db.collection('emailDeliveryLogs').doc(crypto.createHash('sha256').update(k).digest('hex').slice(0, 24)).get()).data()!;

    it('marketing without consent is SUPPRESSED, never reported as sent', async () => {
      const uid = `${run}-mk1`;
      const k = key('mk');
      const log = await sendEmailWithRetry({ to: 'x@example.test', subject: 'Offer', textBody: 'hi', idempotencyKey: k, category: 'MARKETING', recipientUid: uid }, provider);
      expect(log.status).toBe('SUPPRESSED');
      expect((await logFor(k)).status).toBe('SUPPRESSED');
    });
    it('marketing with recorded consent is attempted; withdrawing consent suppresses it again', async () => {
      const uid = `${run}-mk2`;
      const put = (v: boolean) => request(app).put('/api/v1/me/email-preferences').set(auth(uid)).send({ marketingOptIn: v });
      expect((await put(true)).body.marketingOptIn).toBe(true);
      const on = await sendEmailWithRetry({ to: 'x@example.test', subject: 'Offer', textBody: 'hi', idempotencyKey: key('mk-on'), category: 'MARKETING', recipientUid: uid }, provider);
      expect(on.status).not.toBe('SUPPRESSED');
      await put(false);
      const off = await sendEmailWithRetry({ to: 'x@example.test', subject: 'Offer', textBody: 'hi', idempotencyKey: key('mk-off'), category: 'MARKETING', recipientUid: uid }, provider);
      expect(off.status).toBe('SUPPRESSED');
    });
    it('security, transactional and compliance mail is sent even when marketing is off', async () => {
      const uid = `${run}-mk3`;
      await request(app).put('/api/v1/me/email-preferences').set(auth(uid)).send({ marketingOptIn: false });
      for (const category of ['SECURITY', 'TRANSACTIONAL', 'COMPLIANCE'] as const) {
        const log = await sendEmailWithRetry({ to: 'x@example.test', subject: category, textBody: 'hi', idempotencyKey: key(category), category, recipientUid: uid }, provider);
        expect(log.status).not.toBe('SUPPRESSED');
      }
      const none = await sendEmailWithRetry({ to: 'x@example.test', subject: 'default', textBody: 'hi', idempotencyKey: key('default') }, provider);
      expect(none.status).not.toBe('SUPPRESSED');
    });
    it('dev-console provider never claims delivery (queued/accepted only)', async () => {
      const log = await sendEmailWithRetry({ to: 'x@example.test', subject: 'S', textBody: 'hi', idempotencyKey: key('nodeliver'), category: 'TRANSACTIONAL' }, provider);
      expect(['SENT', 'DELIVERED']).not.toContain(log.status);
    });
    it('preferences: only the marketing switch exists; invalid payloads are rejected; essential note is returned', async () => {
      const uid = `${run}-mk4`;
      expect((await request(app).put('/api/v1/me/email-preferences').set(auth(uid)).send({ marketingOptIn: 'yes' })).status).toBe(400);
      expect((await request(app).put('/api/v1/me/email-preferences').set(auth(uid)).send({ marketingOptIn: false, securityEmails: false })).status).toBe(200);
      const got = await request(app).get('/api/v1/me/email-preferences').set(auth(uid));
      expect(got.body.marketingOptIn).toBe(false);
      expect(got.body.essentialNote).toMatch(/always sent/);
      expect((await db.collection('email_preferences').doc(uid).get()).data()).not.toHaveProperty('securityEmails');
      expect((await request(app).get('/api/v1/me/email-preferences')).status).toBe(401);
    });
  });
});
