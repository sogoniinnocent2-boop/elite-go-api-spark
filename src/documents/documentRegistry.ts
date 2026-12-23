/**
 * Registry of official Elite Go documents (PDFs) for authenticity checks.
 *
 * What a verification result means (and does NOT mean):
 *  - "Issued by Elite Go": a record exists that THIS platform created, with that reference and version.
 *  - The SHA-256 check proves a file is byte-identical to the one issued. It is NOT proof of anyone's identity,
 *    NOT proof that the content is correct, and NOT a legal approval or a government endorsement.
 *
 * Privacy: the public view reveals the reference, document kind, issue date, version and status only. No names, no
 * ID numbers, no amounts, no vehicle details, no user ids. Tokens are random (192-bit) and only their hash is stored.
 */
import crypto from 'crypto';
import { db } from '../config/firebase';

export const ISSUED_DOCUMENTS = 'issued_documents';
export const DOCUMENT_ACCESS_EVENTS = 'document_access_events';
export const DOCUMENT_SHARE_LINKS = 'document_share_links';
export const DOCUMENT_AUDIT = 'document_audit_events';

export type DocumentKind = 'STATEMENT' | 'OPERATING_DISC' | 'RECEIPT' | 'INVOICE' | 'RENEWAL_CONFIRMATION' | 'VERIFICATION_REPORT' | 'GUIDE' | 'OTHER';
export type DocumentStatus = 'PENDING_VERIFICATION' | 'ISSUED' | 'SUPERSEDED' | 'REVOKED';
/** Approval meaning carried by the document itself. Only APPROVED may ever show an approval mark. */
export type ApprovalState = 'NOT_APPLICABLE' | 'PENDING' | 'APPROVED' | 'REJECTED';

export const KIND_LABEL: Record<DocumentKind, string> = {
  STATEMENT: 'Earnings statement',
  OPERATING_DISC: 'Elite Go operating disc',
  RECEIPT: 'Receipt',
  INVOICE: 'Invoice',
  RENEWAL_CONFIRMATION: 'Renewal submission confirmation',
  VERIFICATION_REPORT: 'Verification report',
  GUIDE: 'Guide',
  OTHER: 'Document',
};

export class DocumentError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const sha256 = (v: crypto.BinaryLike) => crypto.createHash('sha256').update(v).digest('hex');

export function publicVerifyBaseUrl(): string {
  const base = (process.env.PUBLIC_VERIFY_BASE_URL || process.env.API_BASE_URL || 'http://localhost:3001').replace(/\/+$/, '');
  return base;
}

export function verifyUrlFor(token: string): string {
  return `${publicVerifyBaseUrl()}/api/v1/documents/verify/${token}`;
}

export interface IssuedDocumentRecord {
  docId: string;
  reference: string;
  kind: DocumentKind;
  title: string;
  ownerUid: string;
  version: number;
  status: DocumentStatus;
  approval: ApprovalState;
  tokenHash: string;
  sha256: string | null;
  issuedAtMs: number;
  supersedesDocId: string | null;
  supersededByDocId: string | null;
  supersededAtMs: number | null;
  revokedAtMs: number | null;
  revokedBy: string | null;
  revokedReason: string | null;
  /** Where the bytes live, so authorised download/share can load them. Never exposed publicly. */
  source: { collection: string; id: string; field: string } | null;
}

export interface Reservation {
  docId: string;
  reference: string;
  token: string;
  verifyUrl: string;
  version: number;
  issuedAtMs: number;
}

function newReference(kind: DocumentKind, nowMs: number): string {
  const d = new Date(nowMs);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `EG-${kind.slice(0, 3)}-${ymd}-${code}`;
}

/**
 * Phase 1: reserve the reference + verification token BEFORE rendering, because the QR code (inside the PDF) carries
 * the token. The record stays PENDING_VERIFICATION until `finaliseDocument` stores the hash of the final bytes.
 */
export async function reserveDocument(input: {
  kind: DocumentKind;
  title: string;
  ownerUid: string;
  approval?: ApprovalState;
  supersedesDocId?: string | null;
  source?: IssuedDocumentRecord['source'];
  nowMs?: number;
}): Promise<Reservation> {
  const nowMs = input.nowMs ?? Date.now();
  const token = crypto.randomBytes(24).toString('base64url');
  const docId = crypto.randomBytes(12).toString('hex');
  let version = 1;
  if (input.supersedesDocId) {
    const prev = await db.collection(ISSUED_DOCUMENTS).doc(input.supersedesDocId).get();
    if (prev.exists) {
      if (prev.get('ownerUid') !== input.ownerUid) throw new DocumentError(403, 'NOT_OWNER', 'A document can only supersede one belonging to the same owner.');
      version = Number(prev.get('version') || 1) + 1;
    }
  }
  const record: IssuedDocumentRecord = {
    docId,
    reference: newReference(input.kind, nowMs),
    kind: input.kind,
    title: input.title.slice(0, 120),
    ownerUid: input.ownerUid,
    version,
    status: 'PENDING_VERIFICATION',
    approval: input.approval ?? 'NOT_APPLICABLE',
    tokenHash: sha256(token),
    sha256: null,
    issuedAtMs: nowMs,
    supersedesDocId: input.supersedesDocId ?? null,
    supersededByDocId: null,
    supersededAtMs: null,
    revokedAtMs: null,
    revokedBy: null,
    revokedReason: null,
    source: input.source ?? null,
  };
  await db.collection(ISSUED_DOCUMENTS).doc(docId).set(record);
  return { docId, reference: record.reference, token, verifyUrl: verifyUrlFor(token), version, issuedAtMs: nowMs };
}

/** Phase 2: bind the final bytes. Marks the previous version SUPERSEDED. A document cannot be finalised twice. */
export async function finaliseDocument(docId: string, bytes: Buffer, nowMs = Date.now()): Promise<IssuedDocumentRecord> {
  const ref = db.collection(ISSUED_DOCUMENTS).doc(docId);
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new DocumentError(404, 'NOT_FOUND', 'Document not found.');
    const rec = snap.data() as IssuedDocumentRecord;
    if (rec.sha256) throw new DocumentError(409, 'ALREADY_FINALISED', 'This document has already been issued and cannot be changed.');
    let prevRef: FirebaseFirestore.DocumentReference | null = null;
    if (rec.supersedesDocId) {
      prevRef = db.collection(ISSUED_DOCUMENTS).doc(rec.supersedesDocId);
      const prev = await tx.get(prevRef);
      if (!prev.exists) prevRef = null;
    }
    const next: IssuedDocumentRecord = { ...rec, sha256: sha256(bytes), status: 'ISSUED' };
    tx.set(ref, next);
    if (prevRef) tx.set(prevRef, { status: 'SUPERSEDED', supersededByDocId: docId, supersededAtMs: nowMs }, { merge: true });
    return next;
  });
  await audit('ISSUED', docId, 'system', { reference: out.reference, version: out.version, kind: out.kind });
  return out;
}

async function audit(action: string, docId: string, actor: string, detail: Record<string, unknown> = {}) {
  await db.collection(DOCUMENT_AUDIT).add({ docId, action, actor, detail, atMs: Date.now() });
}

export type VerificationOutcome = 'GENUINE_CURRENT' | 'GENUINE_SUPERSEDED' | 'REVOKED' | 'AWAITING_VERIFICATION' | 'NOT_FOUND';

export interface PublicVerification {
  outcome: VerificationOutcome;
  message: string;
  reference?: string;
  kindLabel?: string;
  version?: number;
  issuedDate?: string;
  /** What this page does NOT establish; always shown. */
  notice: string;
}

const NOTICE =
  'This page only confirms whether Elite Go issued a document with this reference. It does not confirm anyone’s identity, and it is not a government or regulatory approval.';

export async function verifyByToken(token: string): Promise<PublicVerification> {
  const t = String(token || '');
  if (t.length < 20 || t.length > 80 || !/^[A-Za-z0-9_-]+$/.test(t)) {
    return { outcome: 'NOT_FOUND', message: 'No Elite Go document matches this code.', notice: NOTICE };
  }
  const snap = await db.collection(ISSUED_DOCUMENTS).where('tokenHash', '==', sha256(t)).limit(1).get();
  if (snap.empty) return { outcome: 'NOT_FOUND', message: 'No Elite Go document matches this code.', notice: NOTICE };
  const r = snap.docs[0].data() as IssuedDocumentRecord;
  const base = {
    reference: r.reference,
    kindLabel: KIND_LABEL[r.kind] ?? 'Document',
    version: r.version,
    issuedDate: new Date(r.issuedAtMs).toISOString().slice(0, 10),
    notice: NOTICE,
  };
  if (r.status === 'REVOKED') return { outcome: 'REVOKED', message: 'This document was issued by Elite Go but has been withdrawn. Do not rely on it.', ...base };
  if (r.status === 'SUPERSEDED') return { outcome: 'GENUINE_SUPERSEDED', message: 'Elite Go issued this document, but a newer version has replaced it. Ask for the current version.', ...base };
  if (r.status === 'PENDING_VERIFICATION' || !r.sha256) return { outcome: 'AWAITING_VERIFICATION', message: 'This document reference exists but issue has not been completed.', ...base };
  return { outcome: 'GENUINE_CURRENT', message: 'Elite Go issued this document and it is the current version.', ...base };
}

/** Compares a file hash against the issued hash. Reveals only match / no match. */
export async function checkFileIntegrity(token: string, fileSha256: string): Promise<PublicVerification & { fileMatchesIssued: boolean | null }> {
  const base = await verifyByToken(token);
  const hex = String(fileSha256 || '').trim().toLowerCase();
  if (base.outcome === 'NOT_FOUND' || !/^[0-9a-f]{64}$/.test(hex)) return { ...base, fileMatchesIssued: null };
  const snap = await db.collection(ISSUED_DOCUMENTS).where('tokenHash', '==', sha256(token)).limit(1).get();
  const stored = snap.empty ? null : (snap.docs[0].data() as IssuedDocumentRecord).sha256;
  if (!stored) return { ...base, fileMatchesIssued: null };
  const match = crypto.timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(hex, 'hex'));
  return {
    ...base,
    fileMatchesIssued: match,
    message: match ? `${base.message} The file you checked is identical to the one issued.` : `${base.message} WARNING: the file you checked is NOT identical to the one issued. It may have been modified.`,
  };
}

export const REVOKE_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'COMPLIANCE_ADMIN'];

export async function revokeDocument(adminUid: string, docId: string, reason: string, nowMs = Date.now()) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw new DocumentError(400, 'REASON_REQUIRED', 'A reason is required to withdraw a document.');
  const ref = db.collection(ISSUED_DOCUMENTS).doc(docId);
  const snap = await ref.get();
  if (!snap.exists) throw new DocumentError(404, 'NOT_FOUND', 'Document not found.');
  if (snap.get('status') === 'REVOKED') return { replayed: true };
  await ref.set({ status: 'REVOKED', revokedAtMs: nowMs, revokedBy: adminUid, revokedReason: why.slice(0, 300) }, { merge: true });
  // Any active share link for a revoked document stops working at the next resolve (checked there too).
  await audit('REVOKED', docId, adminUid, { reason: why.slice(0, 300) });
  return { replayed: false };
}

/** Records who opened/downloaded a document. Never stores the file or the IP. */
export async function recordDocumentAccess(docId: string, actorUid: string, action: 'DOWNLOAD' | 'VIEW' | 'SHARE_LINK_CREATED' | 'SHARE_LINK_OPENED', nowMs = Date.now()) {
  await db.collection(DOCUMENT_ACCESS_EVENTS).add({ docId, actorUid, action, atMs: nowMs });
}

export async function listOwnDocuments(ownerUid: string, limit = 100) {
  const snap = await db.collection(ISSUED_DOCUMENTS).where('ownerUid', '==', ownerUid).limit(Math.min(limit, 200)).get();
  return snap.docs
    .map((d) => d.data() as IssuedDocumentRecord)
    .sort((a, b) => b.issuedAtMs - a.issuedAtMs)
    .map((r) => ({
      docId: r.docId,
      reference: r.reference,
      kind: r.kind,
      kindLabel: KIND_LABEL[r.kind],
      title: r.title,
      version: r.version,
      status: r.status,
      statusLabel: STATUS_LABEL[r.status],
      approval: r.approval,
      issuedAtMs: r.issuedAtMs,
      current: r.status === 'ISSUED',
      downloadable: r.status === 'ISSUED' || r.status === 'SUPERSEDED',
    }));
}

export const STATUS_LABEL: Record<DocumentStatus, string> = {
  PENDING_VERIFICATION: 'Being prepared',
  ISSUED: 'Current',
  SUPERSEDED: 'Replaced by a newer version',
  REVOKED: 'Withdrawn',
};

export async function getOwnDocument(ownerUid: string, docId: string): Promise<IssuedDocumentRecord> {
  const snap = await db.collection(ISSUED_DOCUMENTS).doc(docId).get();
  // Same answer for "missing" and "someone else's": no enumeration.
  if (!snap.exists || snap.get('ownerUid') !== ownerUid) throw new DocumentError(404, 'NOT_FOUND', 'Document not found.');
  return snap.data() as IssuedDocumentRecord;
}

/** Loads the bytes of a registry document from its source collection. */
export async function loadDocumentBytes(rec: IssuedDocumentRecord): Promise<Buffer> {
  if (!rec.source) throw new DocumentError(404, 'NO_FILE', 'The file for this document is not available.');
  const snap = await db.collection(rec.source.collection).doc(rec.source.id).get();
  const b64 = snap.exists ? snap.get(rec.source.field) : null;
  if (typeof b64 !== 'string' || !b64) throw new DocumentError(404, 'NO_FILE', 'The file for this document is not available.');
  return Buffer.from(b64, 'base64');
}

/** Authorised download: owner only; revoked documents cannot be downloaded; every download is recorded. */
export async function downloadOwnDocument(ownerUid: string, docId: string) {
  const rec = await getOwnDocument(ownerUid, docId);
  if (rec.status === 'REVOKED') throw new DocumentError(410, 'REVOKED', 'This document was withdrawn by Elite Go and can no longer be downloaded.');
  if (rec.status === 'PENDING_VERIFICATION') throw new DocumentError(409, 'NOT_READY', 'This document is still being prepared.');
  const bytes = await loadDocumentBytes(rec);
  if (rec.sha256 && sha256(bytes) !== rec.sha256) {
    await audit('INTEGRITY_MISMATCH_ON_DOWNLOAD', docId, ownerUid);
    throw new DocumentError(500, 'INTEGRITY_FAILED', 'This document failed an integrity check and was not sent. Please contact support.');
  }
  await recordDocumentAccess(docId, ownerUid, 'DOWNLOAD');
  return { bytes, reference: rec.reference, version: rec.version };
}

/* ---------------------------------------------------------------- secure sharing */

export const SHARE_TTL_MS = { min: 5 * 60_000, max: 7 * 86_400_000, default: 24 * 3_600_000 };

/** Expiring, revocable, purpose-limited link. Only the hash of the token is stored; the file is never made public. */
export async function createShareLink(ownerUid: string, docId: string, ttlMs?: number, nowMs = Date.now()) {
  const rec = await getOwnDocument(ownerUid, docId);
  if (rec.status !== 'ISSUED') throw new DocumentError(409, 'NOT_SHAREABLE', 'Only the current version of a document can be shared.');
  const ttl = Math.min(Math.max(Number(ttlMs) || SHARE_TTL_MS.default, SHARE_TTL_MS.min), SHARE_TTL_MS.max);
  const token = crypto.randomBytes(24).toString('base64url');
  const linkId = crypto.randomBytes(8).toString('hex');
  await db.collection(DOCUMENT_SHARE_LINKS).doc(linkId).set({ linkId, docId, ownerUid, tokenHash: sha256(token), createdAtMs: nowMs, expiresAtMs: nowMs + ttl, revokedAtMs: null, opens: 0 });
  await recordDocumentAccess(docId, ownerUid, 'SHARE_LINK_CREATED', nowMs);
  return { linkId, token, expiresAtMs: nowMs + ttl, path: `/api/v1/documents/shared/${token}` };
}

export async function revokeShareLink(ownerUid: string, linkId: string, nowMs = Date.now()) {
  const ref = db.collection(DOCUMENT_SHARE_LINKS).doc(linkId);
  const snap = await ref.get();
  if (!snap.exists || snap.get('ownerUid') !== ownerUid) throw new DocumentError(404, 'NOT_FOUND', 'Link not found.');
  await ref.set({ revokedAtMs: nowMs }, { merge: true });
}

export async function openSharedDocument(token: string, nowMs = Date.now()) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(t)) throw new DocumentError(404, 'NOT_FOUND', 'This link is not valid.');
  const snap = await db.collection(DOCUMENT_SHARE_LINKS).where('tokenHash', '==', sha256(t)).limit(1).get();
  if (snap.empty) throw new DocumentError(404, 'NOT_FOUND', 'This link is not valid.');
  const link = snap.docs[0].data();
  if (link.revokedAtMs) throw new DocumentError(410, 'LINK_REVOKED', 'This link has been withdrawn by its owner.');
  if (Number(link.expiresAtMs) <= nowMs) throw new DocumentError(410, 'LINK_EXPIRED', 'This link has expired. Ask the owner for a new one.');
  const docSnap = await db.collection(ISSUED_DOCUMENTS).doc(String(link.docId)).get();
  const rec = docSnap.data() as IssuedDocumentRecord | undefined;
  if (!rec || rec.status !== 'ISSUED') throw new DocumentError(410, 'NOT_AVAILABLE', 'This document is no longer current and cannot be opened from this link.');
  const bytes = await loadDocumentBytes(rec);
  await snap.docs[0].ref.set({ opens: Number(link.opens || 0) + 1, lastOpenedAtMs: nowMs }, { merge: true });
  await recordDocumentAccess(rec.docId, `share:${String(link.linkId)}`, 'SHARE_LINK_OPENED', nowMs);
  return { bytes, reference: rec.reference };
}

/* ---------------------------------------------------------------- signatures (records, never fake images) */

export const SIGNATURES = 'document_signatures';
export const SIGNING_ROLES = ['SUPER_ADMIN'];

/**
 * Records that an authenticated, authorised Elite Go representative signed a SPECIFIC version of a document, for a
 * stated purpose. This is an audit record of an electronic signature action. It does NOT claim to be an "advanced
 * electronic signature" under the South African ECT Act: where a law demands one, an accredited provider is required
 * (BLOCKED for legal/owner decision).
 */
export async function recordSignature(input: { signerUid: string; docId: string; purpose: string; signerRole: string; nowMs?: number }) {
  const purpose = String(input.purpose || '').trim();
  if (purpose.length < 5) throw new DocumentError(400, 'PURPOSE_REQUIRED', 'State what this signature is for.');
  if (!SIGNING_ROLES.includes(input.signerRole)) throw new DocumentError(403, 'NOT_AUTHORISED_SIGNER', 'You are not authorised to sign Elite Go documents.');
  const doc = await db.collection(ISSUED_DOCUMENTS).doc(input.docId).get();
  if (!doc.exists) throw new DocumentError(404, 'NOT_FOUND', 'Document not found.');
  const rec = doc.data() as IssuedDocumentRecord;
  if (rec.status !== 'ISSUED' || !rec.sha256) throw new DocumentError(409, 'NOT_SIGNABLE', 'Only a current, issued document can be signed.');
  const nowMs = input.nowMs ?? Date.now();
  const id = crypto.randomBytes(10).toString('hex');
  const row = { signatureId: id, docId: rec.docId, reference: rec.reference, version: rec.version, documentSha256: rec.sha256, signerUid: input.signerUid, purpose: purpose.slice(0, 200), method: 'AUTHENTICATED_ELECTRONIC_RECORD', signedAtMs: nowMs, revokedAtMs: null };
  await db.collection(SIGNATURES).doc(id).set(row);
  await audit('SIGNED', rec.docId, input.signerUid, { signatureId: id, version: rec.version });
  return row;
}

/** Signatures that are still valid for the CURRENT bytes of the document (a superseded/revoked version carries none). */
export async function validSignaturesFor(docId: string) {
  const doc = await db.collection(ISSUED_DOCUMENTS).doc(docId).get();
  if (!doc.exists) return [];
  const rec = doc.data() as IssuedDocumentRecord;
  if (rec.status !== 'ISSUED') return [];
  const snap = await db.collection(SIGNATURES).where('docId', '==', docId).get();
  return snap.docs.map((d) => d.data()).filter((s) => !s.revokedAtMs && s.documentSha256 === rec.sha256);
}
