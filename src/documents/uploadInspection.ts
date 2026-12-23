/**
 * Structural inspection of an uploaded document file (bytes only).
 *
 * What this does: detects the REAL file type from magic bytes (not the name or declared MIME), empty / truncated /
 * corrupt / encrypted files, resolution, page count, active content, signs of re-saving or editing tools, and duplicate
 * uploads.
 *
 * What this does NOT do: it never approves anything, never claims a file is genuine, and performs NO OCR. Content is
 * never "read": a human reviewer (or a real, configured provider) must still decide. `automaticallyApproved` is the
 * literal `false` by construction.
 */
import crypto from 'crypto';
import { db } from '../config/firebase';

export type DetectedType = 'PDF' | 'JPEG' | 'PNG' | 'WEBP' | 'HEIC' | 'GIF' | 'UNKNOWN';
export type IssueSeverity = 'BLOCKING' | 'REVIEW' | 'INFO';
export type IssueCode =
  | 'EMPTY_FILE'
  | 'TOO_LARGE'
  | 'TOO_SMALL'
  | 'UNSUPPORTED_TYPE'
  | 'TYPE_MISMATCH'
  | 'TRUNCATED_OR_CORRUPT'
  | 'ENCRYPTED_PDF'
  | 'NO_PAGES'
  | 'TOO_MANY_PAGES'
  | 'LOW_RESOLUTION'
  | 'UNREADABLE_DIMENSIONS'
  | 'ACTIVE_CONTENT'
  | 'EDITING_TOOL_METADATA'
  | 'MULTIPLE_REVISIONS'
  | 'DATA_AFTER_END'
  | 'DUPLICATE_SAME_OWNER'
  | 'DUPLICATE_OTHER_OWNER';

export interface InspectionIssue {
  code: IssueCode;
  severity: IssueSeverity;
  message: string;
}

export type InspectionVerdict = 'READY_FOR_MANUAL_REVIEW' | 'NEEDS_ATTENTION_BEFORE_REVIEW' | 'UNUSABLE';

export interface InspectionResult {
  verdict: InspectionVerdict;
  /** Always false: an upload is never automatically genuine or approved. */
  automaticallyApproved: false;
  /** Always NOT_PERFORMED: there is no OCR provider. */
  ocr: 'NOT_PERFORMED';
  detectedType: DetectedType;
  sizeBytes: number;
  sha256: string;
  pageCount: number | null;
  pageCountIsApproximate: boolean;
  width: number | null;
  height: number | null;
  issues: InspectionIssue[];
  userMessage: string;
}

export const UPLOAD_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  minBytes: 4 * 1024,
  maxPdfPages: 30,
  minLongSidePx: 1000,
  minShortSidePx: 600,
};

const MIME_FOR: Record<DetectedType, string[]> = {
  PDF: ['application/pdf'],
  JPEG: ['image/jpeg', 'image/jpg'],
  PNG: ['image/png'],
  WEBP: ['image/webp'],
  HEIC: ['image/heic', 'image/heif'],
  GIF: ['image/gif'],
  UNKNOWN: [],
};
const EXT_FOR: Record<DetectedType, string[]> = { PDF: ['pdf'], JPEG: ['jpg', 'jpeg'], PNG: ['png'], WEBP: ['webp'], HEIC: ['heic', 'heif'], GIF: ['gif'], UNKNOWN: [] };
const ACCEPTED: DetectedType[] = ['PDF', 'JPEG', 'PNG'];

export function detectType(b: Buffer): DetectedType {
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'PDF';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'JPEG';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'PNG';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'WEBP';
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|heim|heis)/.test(b.subarray(8, 12).toString('latin1'))) return 'HEIC';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'GIF';
  return 'UNKNOWN';
}

function jpegInfo(b: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      i += marker === 0xff ? 1 : 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

function pngInfo(b: Buffer): { width: number; height: number; hasIend: boolean } | null {
  if (b.length < 33 || b.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  const tail = b.subarray(Math.max(0, b.length - 16)).toString('latin1');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), hasIend: tail.includes('IEND') };
}

function jpegComplete(b: Buffer): boolean {
  let end = b.length;
  while (end > 2 && b[end - 1] === 0x00) end -= 1; // tolerate zero padding
  return end >= 2 && b[end - 2] === 0xff && b[end - 1] === 0xd9;
}

const EDITING_TOOLS = /Photoshop|GIMP|Paint\.NET|Canva|Pixlr|Illustrator|Sejda|iLovePDF|Smallpdf|PDFescape|Foxit|Acrobat Pro|Affinity/i;

export function inspectUpload(bytes: Buffer, declared: { mimeType?: string | null; fileName?: string | null } = {}): InspectionResult {
  const issues: InspectionIssue[] = [];
  const add = (code: IssueCode, severity: IssueSeverity, message: string) => issues.push({ code, severity, message });
  const sizeBytes = bytes.length;
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  let detected: DetectedType = 'UNKNOWN';
  let pageCount: number | null = null;
  let approx = false;
  let width: number | null = null;
  let height: number | null = null;

  if (sizeBytes === 0) {
    add('EMPTY_FILE', 'BLOCKING', 'The file is empty. Please upload the document again.');
  } else {
    if (sizeBytes > UPLOAD_LIMITS.maxBytes) add('TOO_LARGE', 'BLOCKING', `The file is larger than ${UPLOAD_LIMITS.maxBytes / 1024 / 1024} MB. Please upload a smaller file or a clearer photo.`);
    if (sizeBytes < UPLOAD_LIMITS.minBytes) add('TOO_SMALL', 'BLOCKING', 'The file is too small to be a readable document. Please upload it again.');
    detected = detectType(bytes);
    if (!ACCEPTED.includes(detected)) {
      add(
        'UNSUPPORTED_TYPE',
        'BLOCKING',
        detected === 'UNKNOWN' ? 'This is not a PDF, JPEG or PNG file. Please upload one of those.' : `${detected} files are not accepted here. Please upload a PDF, JPEG or PNG.`
      );
    }
    // Misleading type: declared MIME or extension disagrees with what the bytes really are.
    const mime = String(declared.mimeType ?? '').toLowerCase().split(';')[0].trim();
    const ext = String(declared.fileName ?? '').toLowerCase().split('.').pop() ?? '';
    const mimeBad = mime && detected !== 'UNKNOWN' && !MIME_FOR[detected].includes(mime);
    const extBad = ext && declared.fileName?.includes('.') && detected !== 'UNKNOWN' && !EXT_FOR[detected].includes(ext);
    if (mimeBad || extBad || (detected === 'UNKNOWN' && (mime || ext))) {
      if (detected !== 'UNKNOWN' || (mime && mime !== 'application/octet-stream')) {
        add('TYPE_MISMATCH', 'REVIEW', `The file says it is ${mime || ext} but its contents are ${detected === 'UNKNOWN' ? 'not a recognised document type' : detected}.`);
      }
    }

    if (detected === 'PDF') {
      const s = bytes.toString('latin1');
      const tail = s.slice(-2048);
      if (!tail.includes('%%EOF') || !s.includes('startxref')) add('TRUNCATED_OR_CORRUPT', 'BLOCKING', 'The PDF appears incomplete or damaged (the upload may have been interrupted). Please upload it again.');
      if (/\/Encrypt\b/.test(s)) add('ENCRYPTED_PDF', 'BLOCKING', 'The PDF is password-protected. Please upload an unprotected copy.');
      // Page count: count /Type /Page objects (not /Pages). Approximate for compressed object streams.
      const pages = s.match(/\/Type\s*\/Page(?![s\w])/g);
      const declaredCount = [...s.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
      pageCount = pages ? pages.length : declaredCount.length ? Math.max(...declaredCount) : null;
      approx = !pages;
      if (pageCount === null || pageCount === 0) add('NO_PAGES', 'REVIEW', 'We could not find any pages in this PDF. A reviewer will check it.');
      else if (pageCount > UPLOAD_LIMITS.maxPdfPages) add('TOO_MANY_PAGES', 'REVIEW', `The PDF has ${pageCount} pages. Documents are normally shorter, so a reviewer will check it.`);
      if (/\/(JavaScript|JS|Launch|EmbeddedFile)\b/.test(s)) add('ACTIVE_CONTENT', 'REVIEW', 'The PDF contains scripts or embedded files. Reviewers should open it with care.');
      if ((s.match(/%%EOF/g) ?? []).length > 1) add('MULTIPLE_REVISIONS', 'INFO', 'The PDF was saved with later changes added on top of the original. This can be normal, but a reviewer should compare it carefully.');
      const producer = /\/(Producer|Creator)\s*\(([^)]*)\)/g;
      for (const m of s.matchAll(producer)) {
        if (EDITING_TOOLS.test(m[2])) {
          add('EDITING_TOOL_METADATA', 'REVIEW', 'The file records that an editing tool was used. This is not proof of tampering; a reviewer will check it.');
          break;
        }
      }
    } else if (detected === 'JPEG') {
      if (!jpegComplete(bytes)) add('TRUNCATED_OR_CORRUPT', 'BLOCKING', 'The photo appears cut off (the upload may have been interrupted). Please upload it again.');
      const info = jpegInfo(bytes);
      if (info) ({ width, height } = info);
      else add('UNREADABLE_DIMENSIONS', 'BLOCKING', 'The photo could not be read. Please take it again.');
      if (EDITING_TOOLS.test(bytes.subarray(0, 65536).toString('latin1'))) add('EDITING_TOOL_METADATA', 'REVIEW', 'The photo records that an editing tool was used. This is not proof of tampering; a reviewer will check it.');
    } else if (detected === 'PNG') {
      const info = pngInfo(bytes);
      if (!info) add('UNREADABLE_DIMENSIONS', 'BLOCKING', 'The image could not be read. Please upload it again.');
      else {
        width = info.width;
        height = info.height;
        if (!info.hasIend) add('TRUNCATED_OR_CORRUPT', 'BLOCKING', 'The image appears cut off (the upload may have been interrupted). Please upload it again.');
      }
    }

    if (width !== null && height !== null) {
      const long = Math.max(width, height);
      const short = Math.min(width, height);
      if (long < UPLOAD_LIMITS.minLongSidePx || short < UPLOAD_LIMITS.minShortSidePx) {
        add('LOW_RESOLUTION', 'REVIEW', `The photo is small (${width}×${height}). Text may be hard to read, so please retake it closer, in good light, if the reviewer asks.`);
      }
    }
  }

  const blocking = issues.some((i) => i.severity === 'BLOCKING');
  const review = issues.some((i) => i.severity === 'REVIEW');
  const verdict: InspectionVerdict = blocking ? 'UNUSABLE' : review ? 'NEEDS_ATTENTION_BEFORE_REVIEW' : 'READY_FOR_MANUAL_REVIEW';
  const userMessage = blocking
    ? issues.find((i) => i.severity === 'BLOCKING')!.message
    : review
      ? 'The file was received. A reviewer will look at a few points before deciding.'
      : 'The file was received and is ready for an Elite Go reviewer. It is not approved until a reviewer approves it.';
  return { verdict, automaticallyApproved: false, ocr: 'NOT_PERFORMED', detectedType: detected, sizeBytes, sha256, pageCount, pageCountIsApproximate: approx, width, height, issues, userMessage };
}

/* ------------------------------------------------------------------ duplicate detection (flags, never auto-rejects) */

export const UPLOAD_FINGERPRINTS = 'upload_fingerprints';

/**
 * Records the file hash for an owner+document type and reports whether the same bytes were seen before. A duplicate
 * only adds a review flag. Only the hash is stored, never the file.
 */
export async function registerUploadFingerprint(ownerUid: string, documentType: string, sha256: string, nowMs = Date.now()): Promise<InspectionIssue[]> {
  const ref = db.collection(UPLOAD_FINGERPRINTS).doc(sha256);
  const flags: InspectionIssue[] = [];
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const owners: Record<string, { documentType: string; firstSeenMs: number }> = snap.exists ? (snap.get('owners') ?? {}) : {};
    const others = Object.keys(owners).filter((o) => o !== ownerUid);
    if (others.length) flags.push({ code: 'DUPLICATE_OTHER_OWNER', severity: 'REVIEW', message: 'This exact file was already uploaded on a different account. A reviewer must check that it genuinely belongs to this person or vehicle.' });
    if (owners[ownerUid]) flags.push({ code: 'DUPLICATE_SAME_OWNER', severity: 'INFO', message: 'You already uploaded this exact file before.' });
    else owners[ownerUid] = { documentType, firstSeenMs: nowMs };
    tx.set(ref, { sha256, owners, updatedAtMs: nowMs }, { merge: true });
  });
  return flags;
}

/** Full pipeline: structural inspection + duplicate flags merged into one result. */
export async function inspectAndRegister(ownerUid: string, documentType: string, bytes: Buffer, declared: { mimeType?: string | null; fileName?: string | null } = {}): Promise<InspectionResult> {
  const result = inspectUpload(bytes, declared);
  if (result.verdict === 'UNUSABLE') return result;
  const flags = await registerUploadFingerprint(ownerUid, documentType, result.sha256);
  if (!flags.length) return result;
  const issues = [...result.issues, ...flags];
  const review = issues.some((i) => i.severity === 'REVIEW' || i.severity === 'BLOCKING');
  return { ...result, issues, verdict: review ? 'NEEDS_ATTENTION_BEFORE_REVIEW' : result.verdict };
}
