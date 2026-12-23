/**
 * Admin document preview (UPDATE 7 §6): audited, admin-only, scoped to the driver's own folder.
 * Uses the Firebase Storage emulator with a SYNTHETIC one-pixel PNG only.
 */
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { resolveDriverDocumentPath } from '../src/services/adminDocumentFile';

jest.setTimeout(60_000);

const run = `adf${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const OPS = `${run}-ops`;
const FIN = `${run}-fin`;
const SAFE = `${run}-safe`;
const driver = `${run}-driver`;
const other = `${run}-other`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const goodPath = `driver_documents/${driver}/licence-${run}.png`;
const htmlPath = `driver_documents/${driver}/note-${run}.html`;
const otherPath = `driver_documents/${other}/licence-${run}.png`;
const url = (d: string, p: string) => `/api/v1/driver/admin/document-reviews/${d}/file?path=${encodeURIComponent(p)}`;

async function bucket() {
  const admin = await import('firebase-admin');
  return admin.storage().bucket();
}

beforeAll(async () => {
  await db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
  await db.collection('admin_users').doc(FIN).set({ role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' });
  await db.collection('admin_users').doc(SAFE).set({ role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' });
  await db.collection('users').doc(driver).set({ role: 'DRIVER', fullName: 'Synthetic Driver', status: 'ACTIVE' });
  await db.collection('users').doc(other).set({ role: 'DRIVER', fullName: 'Synthetic Other', status: 'ACTIVE' });
  const b = await bucket();
  await b.file(goodPath).save(PNG, { contentType: 'image/png' });
  await b.file(htmlPath).save(Buffer.from('<script>alert(1)</script>'), { contentType: 'text/html' });
  await b.file(otherPath).save(PNG, { contentType: 'image/png' });
});

afterAll(async () => {
  const b = await bucket();
  for (const p of [goodPath, htmlPath, otherPath]) await b.file(p).delete().catch(() => undefined);
  for (const id of [OPS, FIN, SAFE]) await db.collection('admin_users').doc(id).delete();
  for (const id of [driver, other]) await db.collection('users').doc(id).delete();
  const logs = await db.collection('admin_audit_logs').where('targetId', 'in', [driver, other]).get();
  await Promise.all(logs.docs.map((d) => d.ref.delete()));
});

describe('resolveDriverDocumentPath', () => {
  it.each([
    ['traversal', `driver_documents/${driver}/../${other}/x.png`],
    ['encoded', `driver_documents/${driver}/%2e%2e.png`],
    ['backslash', `driver_documents\\${driver}\\x.png`],
    ['remote url', 'https://example.com/x.png'],
    ['other folder', `founder_attachments/${driver}/x.png`],
    ['too deep', `driver_documents/${driver}/a/b.png`],
    ['empty', ''],
  ])('refuses %s', (_n, p) => {
    expect(() => resolveDriverDocumentPath(driver, p)).toThrow();
  });
  it('refuses another driver\'s folder and accepts gs:// form of the own file', () => {
    expect(() => resolveDriverDocumentPath(driver, otherPath)).toThrow(/does not belong/);
    expect(resolveDriverDocumentPath(driver, `gs://bucket/${goodPath}`)).toBe(goodPath);
  });
});

describe('GET /driver/admin/document-reviews/:driverUid/file', () => {
  it('returns the real bytes inline to a reviewer, with no-store and sandbox headers', async () => {
    const r = await request(app).get(url(driver, goodPath)).set(auth(OPS)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/image\/png/);
    expect(r.headers['cache-control']).toMatch(/no-store/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
    expect(Buffer.compare(r.body as Buffer, PNG)).toBe(0);
  });

  it('writes an audit row that names the admin, driver and path but holds no file bytes', async () => {
    const logs = await db.collection('admin_audit_logs').where('targetId', '==', driver).get();
    const row = logs.docs.map((d) => d.data()).find((d) => d.action === 'DRIVER_DOCUMENT_FILE_VIEWED');
    expect(row).toBeTruthy();
    expect(row!.adminUid).toBe(OPS);
    expect(row!.details.path).toBe(goodPath);
    expect(JSON.stringify(row)).not.toContain(PNG.toString('base64'));
  });

  it('serves non-image types only as a download, never inline', async () => {
    const r = await request(app).get(url(driver, htmlPath)).set(auth(SAFE));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/octet-stream/);
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('refuses finance, a passenger/driver token and anonymous callers', async () => {
    expect((await request(app).get(url(driver, goodPath)).set(auth(FIN))).status).toBe(403);
    expect((await request(app).get(url(driver, goodPath)).set(auth(driver))).status).toBe(403);
    expect((await request(app).get(url(driver, goodPath))).status).toBe(401);
  });

  it("refuses another driver's file requested under this driver, traversal and unknown folders", async () => {
    expect((await request(app).get(url(driver, otherPath)).set(auth(OPS))).status).toBe(403);
    expect((await request(app).get(url(driver, `driver_documents/${driver}/../${other}/licence-${run}.png`)).set(auth(OPS))).status).toBe(400);
    expect((await request(app).get(url(driver, `trips/${driver}/x.png`)).set(auth(OPS))).status).toBe(400);
  });

  it('resolves the path from the driver record when asked for a document slot (the client never sends a path)', async () => {
    await db.collection('users').doc(driver).set({ documentReview: { licence: { storagePath: goodPath, status: 'PENDING_REVIEW' } } }, { merge: true });
    const ok = await request(app).get(`/api/v1/driver/admin/document-reviews/${driver}/file?doc=licence`).set(auth(OPS));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/image\/png/);
    expect((await request(app).get(`/api/v1/driver/admin/document-reviews/${driver}/file?doc=prdp`).set(auth(OPS))).status).toBe(404);
    expect((await request(app).get(`/api/v1/driver/admin/document-reviews/${driver}/file?doc=passwords`).set(auth(OPS))).status).toBe(400);
    // a poisoned record pointing at someone else's folder is still refused
    await db.collection('users').doc(driver).set({ documentReview: { prdp: { storagePath: otherPath } } }, { merge: true });
    expect((await request(app).get(`/api/v1/driver/admin/document-reviews/${driver}/file?doc=prdp`).set(auth(OPS))).status).toBe(403);
  });

  it('answers 404 for a missing file and for a user who is not a driver', async () => {
    expect((await request(app).get(url(driver, `driver_documents/${driver}/missing-${run}.png`)).set(auth(OPS))).status).toBe(404);
    expect((await request(app).get(url(`${run}-ghost`, `driver_documents/${run}-ghost/x.png`)).set(auth(OPS))).status).toBe(404);
  });
});
