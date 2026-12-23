/**
 * Mission 8: Admin preview of Taxi / Fleet vehicle documents. Storage emulator, SYNTHETIC bytes only.
 * Covers PDF, image, unsupported, empty, corrupt (declared type does not match bytes), oversize, missing,
 * wrong-owner folder, traversal in the recorded path, role gating, anonymous access and the audit row.
 */
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { bytesMatchDeclaredType } from '../src/services/adminDocumentFile';

jest.setTimeout(90_000);

const run = `tvd${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const OPS = `${run}-ops`;
const SAFE = `${run}-safe`;
const SUP = `${run}-sup`;
const FIN = `${run}-fin`;
const owner = `${run}-owner`;
const intruder = `${run}-intruder`;
const vehicleId = `${run}-veh`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const base = `fleet_vehicles/${owner}/${vehicleId}`;
const paths = {
  licenceDisc: `${base}/licenceDisc.png`,
  roadworthy: `${base}/roadworthy.pdf`,
  ownership: `${base}/ownership.png`, // corrupt: declared PNG, bytes are text
  operatingAuthority: `${base}/operatingAuthority.html`, // unsupported: download only
};
const extra = {
  empty: `${base}/empty.png`,
  huge: `${base}/huge.pdf`,
  missing: `${base}/never-uploaded.png`,
  foreign: `fleet_vehicles/${intruder}/${vehicleId}/licenceDisc.png`,
};
const url = (vid: string, kind: string) => `/api/v1/taxi/admin/vehicles/${vid}/documents/${kind}/file`;
const rawParse = (res: any, cb: any) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

async function bucket() {
  const admin = await import('firebase-admin');
  return admin.storage().bucket();
}
const setPaths = (documentStoragePaths: Record<string, string>) =>
  db.collection('taxi_vehicles').doc(vehicleId).set({ vehicleId, ownerUid: owner, documentStoragePaths }, { merge: true });

beforeAll(async () => {
  await Promise.all([
    db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' }),
    db.collection('admin_users').doc(SAFE).set({ role: 'SAFETY_OFFICER', isActive: true, status: 'ACTIVE' }),
    db.collection('admin_users').doc(SUP).set({ role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' }),
    db.collection('admin_users').doc(FIN).set({ role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' }),
  ]);
  const b = await bucket();
  await b.file(paths.licenceDisc).save(PNG, { contentType: 'image/png' });
  await b.file(paths.roadworthy).save(PDF, { contentType: 'application/pdf' });
  await b.file(paths.ownership).save(Buffer.from('this is not a png at all'), { contentType: 'image/png' });
  await b.file(paths.operatingAuthority).save(Buffer.from('<script>alert(1)</script>'), { contentType: 'text/html' });
  await b.file(extra.empty).save(Buffer.alloc(0), { contentType: 'image/png' });
  await b.file(extra.huge).save(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(10 * 1024 * 1024 + 10)]), { contentType: 'application/pdf' });
  await b.file(extra.foreign).save(PNG, { contentType: 'image/png' });
  await setPaths(paths);
});

afterAll(async () => {
  const b = await bucket();
  for (const p of [...Object.values(paths), extra.empty, extra.huge, extra.foreign]) await b.file(p).delete().catch(() => undefined);
  await db.collection('taxi_vehicles').doc(vehicleId).delete();
  for (const id of [OPS, SAFE, SUP, FIN]) await db.collection('admin_users').doc(id).delete();
  const logs = await db.collection('admin_audit_logs').where('targetId', '==', vehicleId).get();
  await Promise.all(logs.docs.map((d) => d.ref.delete()));
});

describe('bytesMatchDeclaredType', () => {
  it('accepts real signatures and rejects mismatches', () => {
    expect(bytesMatchDeclaredType(PNG, 'image/png')).toBe(true);
    expect(bytesMatchDeclaredType(PDF, 'application/pdf')).toBe(true);
    expect(bytesMatchDeclaredType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'image/jpeg')).toBe(true);
    expect(bytesMatchDeclaredType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]), 'image/webp')).toBe(true);
    expect(bytesMatchDeclaredType(Buffer.from('plain text'), 'image/png')).toBe(false);
    expect(bytesMatchDeclaredType(PNG, 'application/pdf')).toBe(false);
    expect(bytesMatchDeclaredType(Buffer.from('<html>'), 'image/jpeg')).toBe(false);
  });
});

describe('GET /taxi/admin/vehicles/:vehicleId/documents/:kind/file', () => {
  it('returns the real image bytes inline with no-store and sandbox headers', async () => {
    const r = await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE)).buffer(true).parse(rawParse);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/image\/png/);
    expect(r.headers['content-disposition']).toMatch(/^inline/);
    expect(r.headers['cache-control']).toMatch(/no-store/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
    expect(Buffer.compare(r.body as Buffer, PNG)).toBe(0);
  });

  it('returns a PDF inline', async () => {
    const r = await request(app).get(url(vehicleId, 'roadworthy')).set(auth(OPS)).buffer(true).parse(rawParse);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/application\/pdf/);
    expect(Buffer.compare(r.body as Buffer, PDF)).toBe(0);
  });

  it('serves an unsupported type only as a download', async () => {
    const r = await request(app).get(url(vehicleId, 'operatingAuthority')).set(auth(SAFE));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/octet-stream/);
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('refuses a corrupt file (declared PNG, bytes are not a PNG) with a clear message', async () => {
    const r = await request(app).get(url(vehicleId, 'ownership')).set(auth(SAFE));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('FILE_CORRUPT');
  });

  it('refuses an empty file, an oversize file and a file that is not in storage', async () => {
    await setPaths({ ...paths, licenceDisc: extra.empty });
    const empty = await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE));
    expect([empty.status, empty.body.code]).toEqual([422, 'FILE_EMPTY']);

    await setPaths({ ...paths, licenceDisc: extra.huge });
    const huge = await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE));
    expect([huge.status, huge.body.code]).toEqual([413, 'FILE_TOO_LARGE']);

    await setPaths({ ...paths, licenceDisc: extra.missing });
    const missing = await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE));
    expect([missing.status, missing.body.code]).toEqual([404, 'FILE_MISSING']);
    await setPaths(paths);
  });

  it("refuses a recorded path outside this vehicle owner's folder, traversal, and remote URLs", async () => {
    await setPaths({ ...paths, licenceDisc: extra.foreign });
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE))).body.code).toBe('PATH_NOT_ALLOWED');
    await setPaths({ ...paths, licenceDisc: `${base}/../../${intruder}/x.png` });
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE))).status).toBe(400);
    await setPaths({ ...paths, licenceDisc: 'https://example.com/x.png' });
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE))).status).toBe(400);
    await setPaths(paths);
  });

  it('validates the kind and the vehicle, and reports a document with no file on record', async () => {
    expect((await request(app).get(url(vehicleId, 'identity')).set(auth(SAFE))).body.code).toBe('INVALID_KIND');
    expect((await request(app).get(url(`${run}-novehicle`, 'licenceDisc')).set(auth(SAFE))).status).toBe(404);
    await db.collection('taxi_vehicles').doc(vehicleId).update({ documentStoragePaths: { roadworthy: paths.roadworthy } });
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SAFE))).body.code).toBe('NO_FILE_ON_RECORD');
    await setPaths(paths);
  });

  it('refuses support, finance, the vehicle owner and anonymous callers', async () => {
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(SUP))).status).toBe(403);
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(FIN))).status).toBe(403);
    expect((await request(app).get(url(vehicleId, 'licenceDisc')).set(auth(owner))).status).toBe(403);
    expect((await request(app).get(url(vehicleId, 'licenceDisc'))).status).toBe(401);
  });

  it('writes an audit row for each successful view, with no bytes in it', async () => {
    const logs = await db.collection('admin_audit_logs').where('targetId', '==', vehicleId).get();
    const rows = logs.docs.map((d) => d.data()).filter((d) => d.action === 'VEHICLE_DOCUMENT_FILE_VIEWED');
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const disc = rows.find((r) => r.details.kind === 'licenceDisc');
    expect(disc).toMatchObject({ adminUid: SAFE });
    expect(disc!.details.path).toBe(paths.licenceDisc);
    expect(JSON.stringify(rows)).not.toContain(PNG.toString('base64'));
    // Refused reads (corrupt, empty, missing) write no "viewed" row.
    expect(rows.some((r) => r.details.kind === 'ownership')).toBe(false);
  });
});
