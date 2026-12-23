/**
 * Audited, admin-only reader for a driver's own compliance document files.
 *
 * Why this exists: the Admin desk previously showed only the storage path string for a document, so a reviewer
 * could approve or reject a licence, PrDP or disc without ever seeing it. This reads the bytes server-side
 * (no signed URL is ever issued, so nothing can be forwarded), scopes the read to the named driver's own folder
 * and records who looked at what.
 */
import { db } from '../config/firebase';
import { logAdminAction } from '../audit/auditLogger';

/** Folders a driver uploads their own evidence into (see storage.rules). Nothing else can be read here. */
export const DRIVER_DOCUMENT_FOLDERS = ['driver_documents', 'verification_studio', 'vault', 'driver_docs'] as const;

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._\- ]{0,119}$/;
const UID = /^[A-Za-z0-9_\-]{6,128}$/;
export const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
export const MAX_OPERATOR_UPLOAD_BYTES = 5 * 1024 * 1024;
const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

export class DocumentFileError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/** Returns the exact object path, or throws. Rejects traversal, other folders and another driver's folder. */
export function resolveDriverDocumentPath(driverUid: string, rawPath: unknown): string {
  if (typeof driverUid !== 'string' || !UID.test(driverUid)) {
    throw new DocumentFileError(400, 'INVALID_DRIVER', 'A valid driver id is required.');
  }
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new DocumentFileError(400, 'PATH_REQUIRED', 'A document path is required.');
  }
  let path = rawPath.trim();
  if (path.startsWith('gs://')) {
    const rest = path.slice('gs://'.length);
    const slash = rest.indexOf('/');
    path = slash >= 0 ? rest.slice(slash + 1) : '';
  }
  if (/^[a-z]+:\/\//i.test(path) || path.includes('\\') || path.includes('%') || path.includes('..')) {
    throw new DocumentFileError(400, 'PATH_NOT_ALLOWED', 'That path is not an Elite Go driver document.');
  }
  const parts = path.split('/');
  if (parts.length !== 3) {
    throw new DocumentFileError(400, 'PATH_NOT_ALLOWED', 'That path is not an Elite Go driver document.');
  }
  const [folder, owner, name] = parts;
  if (!(DRIVER_DOCUMENT_FOLDERS as readonly string[]).includes(folder) || !FILE_NAME.test(name)) {
    throw new DocumentFileError(400, 'PATH_NOT_ALLOWED', 'That path is not an Elite Go driver document.');
  }
  if (owner !== driverUid) {
    throw new DocumentFileError(403, 'DRIVER_MISMATCH', 'That file does not belong to this driver.');
  }
  return path;
}

export type DocumentSlot = 'licence' | 'prdp' | 'vehicle';

/** The path the driver's own record holds for a slot (the Admin list deliberately never sends paths). */
export function pathForSlot(user: Record<string, any>, slot: unknown): string {
  if (slot !== 'licence' && slot !== 'prdp' && slot !== 'vehicle') {
    throw new DocumentFileError(400, 'INVALID_SLOT', 'doc must be licence, prdp or vehicle.');
  }
  const review = user.documentReview?.[slot]?.storagePath;
  const info = user.licenceInfo ?? {};
  const fallback = slot === 'licence' ? info.licenceDocumentPath : slot === 'prdp' ? info.prdpDocumentPath : undefined;
  const found = typeof review === 'string' && review ? review : fallback;
  if (typeof found !== 'string' || !found) {
    throw new DocumentFileError(404, 'NO_FILE_ON_RECORD', 'No file is recorded for that document.');
  }
  return found;
}

export interface DocumentFile {
  bytes: Buffer;
  contentType: string;
  inline: boolean;
  path: string;
  fileName: string;
}

/** The bytes must look like what the upload declared. A mismatch is a corrupt or disguised file, never shown inline. */
export function bytesMatchDeclaredType(bytes: Buffer, declared: string): boolean {
  switch (declared) {
    case 'application/pdf':
      return bytes.subarray(0, 1024).toString('latin1').includes('%PDF-');
    case 'image/png':
      return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/webp':
      return bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
    default:
      return true; // not an inline type: it is only ever offered as a download
  }
}

/**
 * Reads one storage object for an Admin preview. Handles: missing file, empty file, oversize file, a file whose bytes
 * do not match its declared type (corrupt / disguised), and types that must be download-only.
 */
async function loadPreviewableBytes(path: string, whose: 'driver' | 'owner' | 'operator'): Promise<{ bytes: Buffer; inline: boolean; declared: string }> {
  const admin = await import('firebase-admin');
  // The app's configured default bucket is where the Android/Web uploads go; only fall back to a derived name.
  let bucket;
  try {
    bucket = admin.storage().bucket();
  } catch {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error('FIREBASE_PROJECT_ID is required to resolve the Storage bucket. Refusing to guess a project.');
    }
    bucket = admin.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`);
  }
  const file = bucket.file(path);
  const [exists] = await file.exists();
  if (!exists) {
    throw new DocumentFileError(404, 'FILE_MISSING', `The file is not in storage. Ask the ${whose} to upload it again.`);
  }
  const [meta] = await file.getMetadata().catch(() => [null as any]);
  const size = Number(meta?.size ?? 0);
  if (size > MAX_PREVIEW_BYTES) {
    throw new DocumentFileError(413, 'FILE_TOO_LARGE', 'The file is too large to preview.');
  }
  const [bytes] = await file.download();
  if (bytes.length === 0) {
    throw new DocumentFileError(422, 'FILE_EMPTY', `The uploaded file is empty. Ask the ${whose} to upload it again.`);
  }
  const declared = String(meta?.contentType ?? '').toLowerCase().split(';')[0].trim();
  const inline = INLINE_TYPES.has(declared);
  if (inline && !bytesMatchDeclaredType(bytes, declared)) {
    throw new DocumentFileError(422, 'FILE_CORRUPT', `The file does not open as a valid ${declared.split('/')[1].toUpperCase()}. Ask the ${whose} to upload it again.`);
  }
  return { bytes, inline, declared };
}

export const VEHICLE_DOCUMENT_KINDS = ['licenceDisc', 'roadworthy', 'ownership', 'operatingAuthority'] as const;
export type VehicleDocumentKind = (typeof VEHICLE_DOCUMENT_KINDS)[number];

/**
 * Admin preview of a Taxi / Fleet vehicle compliance document (licence disc, roadworthy, ownership, operating authority).
 * The client names only the vehicle and the document kind; the path comes from the vehicle's own record and must sit in
 * the owner's own folder (`fleet_vehicles/{ownerUid}/{vehicleId}/`). Bytes are read server-side, never a signed URL. Audited.
 */
export async function readVehicleDocumentFile(params: {
  adminUid: string;
  adminRole?: string;
  vehicleId: string;
  kind: unknown;
  vehicle: Record<string, any> | null;
  reason?: string;
}): Promise<DocumentFile> {
  if (typeof params.vehicleId !== 'string' || !UID.test(params.vehicleId)) {
    throw new DocumentFileError(400, 'INVALID_VEHICLE', 'A valid vehicle id is required.');
  }
  if (typeof params.kind !== 'string' || !(VEHICLE_DOCUMENT_KINDS as readonly string[]).includes(params.kind)) {
    throw new DocumentFileError(400, 'INVALID_KIND', `kind must be one of ${VEHICLE_DOCUMENT_KINDS.join(', ')}.`);
  }
  const vehicle = params.vehicle;
  if (!vehicle) throw new DocumentFileError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  const ownerUid = String(vehicle.ownerUid ?? '');
  if (!UID.test(ownerUid)) throw new DocumentFileError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  const recorded = vehicle.documentStoragePaths?.[params.kind];
  if (typeof recorded !== 'string' || !recorded.trim()) {
    throw new DocumentFileError(404, 'NO_FILE_ON_RECORD', 'No file is recorded for that document.');
  }
  let path = recorded.trim();
  if (path.includes('\\') || path.includes('%') || path.includes('..') || /^[a-z]+:\/\//i.test(path)) {
    throw new DocumentFileError(400, 'PATH_NOT_ALLOWED', 'That path is not an Elite Go vehicle document.');
  }
  const parts = path.split('/');
  if (parts.length !== 4 || parts[0] !== 'fleet_vehicles' || parts[1] !== ownerUid || parts[2] !== params.vehicleId || !FILE_NAME.test(parts[3])) {
    throw new DocumentFileError(403, 'PATH_NOT_ALLOWED', 'That file is not in this vehicle owner\'s folder.');
  }
  path = parts.join('/');
  const { bytes, inline, declared } = await loadPreviewableBytes(path, 'owner');

  await logAdminAction(params.adminUid, 'VEHICLE_DOCUMENT_FILE_VIEWED', 'taxi_vehicles', params.vehicleId, {
    kind: params.kind,
    path,
    contentType: inline ? declared : 'other',
    byteSize: bytes.length,
    adminRole: params.adminRole ?? null,
    reason: typeof params.reason === 'string' ? params.reason.slice(0, 200) : null,
  });

  return { bytes, contentType: inline ? declared : 'application/octet-stream', inline, path, fileName: parts[3] };
}

export async function readDriverDocumentFile(params: {
  adminUid: string;
  adminRole?: string;
  driverUid: string;
  path?: unknown;
  doc?: unknown;
  reason?: string;
}): Promise<DocumentFile> {
  if (typeof params.driverUid !== 'string' || !UID.test(params.driverUid)) {
    throw new DocumentFileError(400, 'INVALID_DRIVER', 'A valid driver id is required.');
  }
  const driver = await db.collection('users').doc(params.driverUid).get();
  if (!driver.exists || driver.data()?.role !== 'DRIVER') {
    throw new DocumentFileError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');
  }
  const rawPath = params.doc !== undefined && params.doc !== '' ? pathForSlot(driver.data() ?? {}, params.doc) : params.path;
  const path = resolveDriverDocumentPath(params.driverUid, rawPath);

  const { bytes, inline, declared } = await loadPreviewableBytes(path, 'driver');

  await logAdminAction(params.adminUid, 'DRIVER_DOCUMENT_FILE_VIEWED', 'users', params.driverUid, {
    path,
    contentType: inline ? declared : 'other',
    byteSize: bytes.length,
    adminRole: params.adminRole ?? null,
    reason: typeof params.reason === 'string' ? params.reason.slice(0, 200) : null,
  });

  return {
    bytes,
    contentType: inline ? declared : 'application/octet-stream',
    inline,
    path,
    fileName: path.split('/')[2],
  };
}

export const OPERATOR_DOCUMENT_KINDS = ['identity', 'drivingLicence', 'prdp', 'operatingLicence', 'association', 'businessRegistration'] as const;
export type OperatorDocumentKind = (typeof OPERATOR_DOCUMENT_KINDS)[number];

function resolveOperatorDocumentPath(operatorId: string, kind: unknown, operator: Record<string, any> | null): { path: string; fileName: string } {
  if (typeof operatorId !== 'string' || !UID.test(operatorId)) {
    throw new DocumentFileError(400, 'INVALID_OPERATOR', 'A valid operator id is required.');
  }
  if (typeof kind !== 'string' || !(OPERATOR_DOCUMENT_KINDS as readonly string[]).includes(kind)) {
    throw new DocumentFileError(400, 'INVALID_KIND', `kind must be one of ${OPERATOR_DOCUMENT_KINDS.join(', ')}.`);
  }
  if (!operator) throw new DocumentFileError(404, 'OPERATOR_NOT_FOUND', 'Operator not found.');
  const recorded = operator.documentStoragePaths?.[kind];
  if (typeof recorded !== 'string' || !recorded.trim()) {
    throw new DocumentFileError(404, 'NO_FILE_ON_RECORD', 'No file is recorded for that document.');
  }
  const trimmed = recorded.trim();
  if (trimmed.includes('\\') || trimmed.includes('%') || trimmed.includes('..') || /^[a-z]+:\/\//i.test(trimmed)) {
    throw new DocumentFileError(400, 'PATH_NOT_ALLOWED', 'That path is not an Elite Go operator document.');
  }
  const parts = trimmed.split('/');
  if (parts.length !== 3 || (parts[0] !== 'taxi_documents' && parts[0] !== 'driver_documents') || parts[1] !== operatorId || !FILE_NAME.test(parts[2])) {
    throw new DocumentFileError(403, 'PATH_NOT_ALLOWED', "That file is not in this operator's document folder.");
  }
  return { path: parts.join('/'), fileName: parts[2] };
}

export async function readOperatorDocumentFile(params: {
  adminUid: string;
  adminRole?: string;
  operatorId: string;
  kind: unknown;
  operator: Record<string, any> | null;
  reason?: string;
}): Promise<DocumentFile> {
  const { path, fileName } = resolveOperatorDocumentPath(params.operatorId, params.kind, params.operator);
  const { bytes, inline, declared } = await loadPreviewableBytes(path, 'operator');

  await logAdminAction(params.adminUid, 'OPERATOR_DOCUMENT_FILE_VIEWED', 'taxi_operators', params.operatorId, {
    kind: params.kind,
    path,
    contentType: inline ? declared : 'other',
    byteSize: bytes.length,
    adminRole: params.adminRole ?? null,
    reason: typeof params.reason === 'string' ? params.reason.slice(0, 200) : null,
  });

  return { bytes, contentType: inline ? declared : 'application/octet-stream', inline, path, fileName };
}

/**
 * Owner-only server-streamed preview of a Taxi / Fleet operator's own compliance document.
 * Strictly scoped to the authenticated operator's own uid; never exposes a public URL.
 */
export async function readOwnOperatorDocumentFile(params: {
  requesterUid: string;
  kind: unknown;
  operator: Record<string, any> | null;
}): Promise<DocumentFile> {
  if (!params.operator || String(params.operator.uid || params.operator.operatorId || '') !== params.requesterUid) {
    throw new DocumentFileError(403, 'NOT_YOUR_DOCUMENT', 'You can only preview your own compliance documents.');
  }
  const { path, fileName } = resolveOperatorDocumentPath(params.requesterUid, params.kind, params.operator);
  const { bytes, inline, declared } = await loadPreviewableBytes(path, 'operator');
  return { bytes, contentType: inline ? declared : 'application/octet-stream', inline, path, fileName };
}

/**
 * Verifies that an operator compliance document actually exists in private Firebase Storage,
 * obeys the 5 MB operator upload cap, has an approved MIME type (JPEG/PNG/WEBP/PDF), and
 * passes binary magic-byte inspection before the API records the document as SUBMITTED.
 */
export async function verifyStoredOperatorDocument(path: string): Promise<{ contentType: string; sizeBytes: number }> {
  const { bytes, inline, declared } = await loadPreviewableBytes(path, 'operator');
  if (bytes.length > MAX_OPERATOR_UPLOAD_BYTES) {
    throw new DocumentFileError(413, 'FILE_TOO_LARGE', 'Operator compliance documents must be 5 MB or smaller.');
  }
  if (!inline) {
    throw new DocumentFileError(415, 'UNSUPPORTED_FILE_TYPE', 'Only JPEG, PNG, WEBP, and PDF compliance documents are accepted.');
  }
  return { contentType: declared, sizeBytes: bytes.length };
}

