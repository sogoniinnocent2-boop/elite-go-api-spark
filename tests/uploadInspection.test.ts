/**
 * Uploaded-document inspection: real files (generated PDF, the real brand PNGs, structurally valid JPEG) and
 * deliberately broken ones. Verifies that nothing is ever auto-approved and that no OCR is claimed.
 */
import fs from 'fs';
import { inspectUpload, inspectAndRegister, registerUploadFingerprint, detectType, UPLOAD_LIMITS } from '../src/documents/uploadInspection';
import { renderBrandedPdf } from '../src/documents/pdfBranding';
import { pdfLogoPath, brandAssetManifest } from '../src/documents/brandConfig';
import { db } from '../src/config/firebase';

const codes = (r: ReturnType<typeof inspectUpload>) => r.issues.map((i) => i.code);

function jpeg(width: number, height: number, opts: { truncate?: boolean; padBytes?: number; software?: string } = {}): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x01, 0x01, 0x11, 0x00]);
  const comment = opts.software ? Buffer.from(`\xff\xfe${String.fromCharCode(0, opts.software.length + 2)}${opts.software}`, 'latin1') : Buffer.alloc(0);
  const body = Buffer.alloc(opts.padBytes ?? 8000, 0x11);
  const parts = [Buffer.from([0xff, 0xd8]), app0, comment, sof, Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]), body];
  if (!opts.truncate) parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

describe('inspectUpload (real files)', () => {
  let pdf: Buffer;
  beforeAll(async () => {
    pdf = await renderBrandedPdf({ title: 'Sample', kindLabel: 'Sample', reference: 'EG-OTH-1', version: 1, issuedAtMs: Date.now() }, (d) => {
      d.text('x'.repeat(200));
    });
  });
  const masterPng = () => fs.readFileSync(brandAssetManifest().find((a) => a.role === 'MAIN_LOGO_DARK_BACKGROUND')!.path!);

  it('a valid PDF is only "ready for manual review", with page count, hash, never approved, no OCR', () => {
    const r = inspectUpload(pdf, { mimeType: 'application/pdf', fileName: 'licence.pdf' });
    expect(r.detectedType).toBe('PDF');
    expect(r.verdict).toBe('READY_FOR_MANUAL_REVIEW');
    expect(r.pageCount).toBe(1);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.automaticallyApproved).toBe(false);
    expect(r.ocr).toBe('NOT_PERFORMED');
    expect(r.userMessage).toMatch(/not approved until a reviewer approves/);
    expect(JSON.stringify(r)).not.toMatch(/genuine|authentic|verified/i);
  });
  it('a real PNG at full resolution is accepted for review; a small one is flagged low resolution', () => {
    const big = inspectUpload(masterPng(), { mimeType: 'image/png', fileName: 'x.png' });
    expect(big.detectedType).toBe('PNG');
    expect(big.width).toBeGreaterThanOrEqual(1000);
    expect(codes(big)).not.toContain('LOW_RESOLUTION');
    const small = inspectUpload(fs.readFileSync(pdfLogoPath()!), { mimeType: 'image/png' });
    expect(small.width).toBe(512);
    expect(codes(small)).toContain('LOW_RESOLUTION');
    expect(small.verdict).toBe('NEEDS_ATTENTION_BEFORE_REVIEW');
  });
  it('a structurally valid JPEG is read for dimensions', () => {
    const r = inspectUpload(jpeg(2000, 1500), { mimeType: 'image/jpeg', fileName: 'a.JPG' });
    expect(r).toMatchObject({ detectedType: 'JPEG', width: 2000, height: 1500, verdict: 'READY_FOR_MANUAL_REVIEW' });
  });
  it('empty, tiny and oversize files are unusable with a plain-language reason', () => {
    const empty = inspectUpload(Buffer.alloc(0), { mimeType: 'application/pdf' });
    expect(codes(empty)).toEqual(['EMPTY_FILE']);
    expect(empty.verdict).toBe('UNUSABLE');
    expect(codes(inspectUpload(Buffer.from('%PDF-1.4\n%%EOF'), {}))).toContain('TOO_SMALL');
    expect(codes(inspectUpload(Buffer.concat([jpeg(2000, 1500), Buffer.alloc(UPLOAD_LIMITS.maxBytes)]), {}))).toContain('TOO_LARGE');
  });
  it('a file whose contents do not match its name/MIME is flagged (misleading file type)', () => {
    const r = inspectUpload(pdf, { mimeType: 'image/jpeg', fileName: 'licence.jpg' });
    expect(r.detectedType).toBe('PDF');
    expect(codes(r)).toContain('TYPE_MISMATCH');
    expect(r.verdict).toBe('NEEDS_ATTENTION_BEFORE_REVIEW');
    // An executable renamed to .pdf is unsupported AND mismatched
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(9000, 1)]);
    const e = inspectUpload(exe, { mimeType: 'application/pdf', fileName: 'licence.pdf' });
    expect(e.detectedType).toBe('UNKNOWN');
    expect(e.verdict).toBe('UNUSABLE');
    expect(codes(e)).toEqual(expect.arrayContaining(['UNSUPPORTED_TYPE', 'TYPE_MISMATCH']));
  });
  it('unsupported formats (GIF, WEBP, HEIC) are refused with guidance', () => {
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(9000)]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(9000)]);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(9000)]);
    for (const [b, t] of [[gif, 'GIF'], [webp, 'WEBP'], [heic, 'HEIC']] as const) {
      expect(detectType(b)).toBe(t);
      const r = inspectUpload(b, {});
      expect(r.verdict).toBe('UNUSABLE');
      expect(r.userMessage).toMatch(/PDF, JPEG or PNG/);
    }
  });
  it('corrupt or interrupted uploads are detected: truncated PDF / JPEG / PNG', () => {
    expect(codes(inspectUpload(pdf.subarray(0, Math.floor(pdf.length / 2)), { mimeType: 'application/pdf' }))).toContain('TRUNCATED_OR_CORRUPT');
    expect(codes(inspectUpload(jpeg(2000, 1500, { truncate: true }), { mimeType: 'image/jpeg' }))).toContain('TRUNCATED_OR_CORRUPT');
    const png = masterPng();
    expect(codes(inspectUpload(png.subarray(0, png.length - 200), { mimeType: 'image/png' }))).toContain('TRUNCATED_OR_CORRUPT');
    const garbled = inspectUpload(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(9000, 7)]), {});
    expect(garbled.verdict).toBe('UNUSABLE');
  });
  it('password-protected PDFs are refused; scripts / embedded files and editing tools are flagged for the reviewer', () => {
    const base = pdf.toString('latin1');
    const enc = Buffer.from(base.replace('%%EOF', '/Encrypt 9 0 R\n%%EOF'), 'latin1');
    expect(codes(inspectUpload(enc, {}))).toContain('ENCRYPTED_PDF');
    const js = Buffer.from(base.replace('endobj', '/JS (app.alert(1)) endobj'), 'latin1');
    expect(codes(inspectUpload(js, {}))).toContain('ACTIVE_CONTENT');
    const ed = Buffer.from(base.replace(/\/Producer \([^)]*\)/, '/Producer (Sejda PDF Editor)'), 'latin1');
    // Producer is stored as an indirect string, so append an explicit one for this fixture
    const ed2 = Buffer.concat([ed, Buffer.from('\n1 0 obj << /Producer (Sejda PDF Editor) >> endobj\n%%EOF\n')]);
    const r = inspectUpload(ed2, {});
    expect(codes(r)).toEqual(expect.arrayContaining(['EDITING_TOOL_METADATA', 'MULTIPLE_REVISIONS']));
    expect(r.verdict).toBe('NEEDS_ATTENTION_BEFORE_REVIEW'); // flagged, never auto-rejected, never auto-approved
    expect(codes(inspectUpload(jpeg(2000, 1500, { software: 'Adobe Photoshop 25' }), {}))).toContain('EDITING_TOOL_METADATA');
  });
  it('a PDF with no pages is flagged for review', () => {
    const noPages = Buffer.from('%PDF-1.4\n' + '1 0 obj << /Type /Catalog >> endobj\n'.repeat(200) + 'startxref\n0\n%%EOF\n', 'latin1');
    expect(codes(inspectUpload(noPages, {}))).toContain('NO_PAGES');
  });
});

const maybe = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
maybe('duplicate uploads (emulator)', () => {
  const run = `up${Date.now().toString(36)}`;
  // Unique per run: fingerprints persist in the emulator, so fixed bytes would look like an earlier run's upload.
  const salt = Date.now() % 100_000;
  const file = (n: number) => jpeg(2000, 1500, { padBytes: 9000 + salt * 3 + n });

  it('same owner re-uploading the same file is an INFO flag; a different owner uploading it is a REVIEW flag, never auto-rejected', async () => {
    const f = file(1);
    const a1 = await inspectAndRegister(`${run}-a`, 'DRIVERS_LICENCE', f, { mimeType: 'image/jpeg' });
    expect(a1.issues.map((i) => i.code)).not.toContain('DUPLICATE_SAME_OWNER');
    const a2 = await inspectAndRegister(`${run}-a`, 'DRIVERS_LICENCE', f, { mimeType: 'image/jpeg' });
    expect(a2.issues.map((i) => i.code)).toContain('DUPLICATE_SAME_OWNER');
    expect(a2.verdict).toBe('READY_FOR_MANUAL_REVIEW');
    const b = await inspectAndRegister(`${run}-b`, 'DRIVERS_LICENCE', f, { mimeType: 'image/jpeg' });
    expect(b.issues.map((i) => i.code)).toContain('DUPLICATE_OTHER_OWNER');
    expect(b.verdict).toBe('NEEDS_ATTENTION_BEFORE_REVIEW');
    expect(b.automaticallyApproved).toBe(false);
  });
  it('stores only the hash, never the file, and unusable files are not fingerprinted', async () => {
    const f = file(2);
    const r = await inspectAndRegister(`${run}-c`, 'VEHICLE_REGISTRATION', f, {});
    const stored = (await db.collection('upload_fingerprints').doc(r.sha256).get()).data()!;
    expect(Object.keys(stored).sort()).toEqual(['owners', 'sha256', 'updatedAtMs']);
    const bad = await inspectAndRegister(`${run}-c`, 'X', Buffer.alloc(0), {});
    expect(bad.verdict).toBe('UNUSABLE');
    expect((await db.collection('upload_fingerprints').doc(bad.sha256).get()).exists).toBe(false);
  });
  it('concurrent registration of the same hash does not lose owners', async () => {
    const f = file(3);
    const h = inspectUpload(f).sha256;
    await Promise.all([1, 2, 3].map((n) => registerUploadFingerprint(`${run}-p${n}`, 'T', h)));
    const owners = (await db.collection('upload_fingerprints').doc(h).get()).get('owners');
    expect(Object.keys(owners).sort()).toEqual([`${run}-p1`, `${run}-p2`, `${run}-p3`]);
  });
});
