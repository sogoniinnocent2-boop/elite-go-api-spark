/**
 * Driver / operator document bytes owned by the Railway API.
 *
 * Staging Firebase Storage cannot be provisioned while the GCP billing account
 * is closed, so registration and renewal files are stored in Firestore through
 * the Admin SDK. Clients never read or write these collections directly.
 */

import { createHash } from 'crypto';
import { db } from '../config/firebase';
import { isAllowedDriverDocumentPath } from './registrationPolicy';
import { isPostgresBackend } from '../db/backendMode';
import { privateFileMeta, putPrivateFile, readPrivateFile } from '../db/privateFiles';

export const DRIVER_DOCUMENT_MEDIA = 'driver_document_media';
export const DRIVER_DOCUMENT_MEDIA_CHUNKS = 'chunks';

const MAX_DOC_BYTES = 5 * 1024 * 1024;
const CHUNK_BYTES = 700_000;
const FILE_NAME_RULE = /^[A-Za-z0-9._-]+$/;

export type DriverDocumentContentType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'application/pdf';

export function detectDriverDocumentContentType(bytes: Buffer): DriverDocumentContentType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === '%PDF') {
    return 'application/pdf';
  }
  return null;
}

function mediaDocId(storagePath: string): string {
  return createHash('sha256').update(storagePath).digest('hex');
}

function extensionFor(contentType: DriverDocumentContentType): string {
  if (contentType === 'image/png') return 'png';
  if (contentType === 'image/webp') return 'webp';
  if (contentType === 'application/pdf') return 'pdf';
  return 'jpg';
}

export function resolveDriverDocumentFileName(params: {
  docType?: string | null;
  fileName?: string | null;
  contentType: DriverDocumentContentType;
}): string {
  const ext = extensionFor(params.contentType);
  const requested = String(params.fileName || '').trim();
  if (requested) {
    if (!FILE_NAME_RULE.test(requested) || requested.includes('..')) {
      throw Object.assign(new Error('Document file name is not allowed.'), {
        status: 400,
        code: 'DOCUMENT_NAME_INVALID',
      });
    }
    return requested;
  }
  const cleanDocType = String(params.docType || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]/g, '_');
  if (!cleanDocType) {
    throw Object.assign(new Error('docType or fileName is required.'), {
      status: 400,
      code: 'DOCUMENT_TYPE_REQUIRED',
    });
  }
  return `${cleanDocType}.${ext}`;
}

export async function storeDriverDocument(params: {
  uid: string;
  bytes: Buffer;
  docType?: string | null;
  fileName?: string | null;
  contentTypeHint?: string | null;
}): Promise<{ storagePath: string; bytes: number; contentType: string }> {
  const bytes = params.bytes;
  if (!params.uid) {
    throw Object.assign(new Error('Sign in again before uploading a document.'), {
      status: 401,
      code: 'UNAUTHENTICATED',
    });
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw Object.assign(new Error('The document file is empty. Choose it again.'), {
      status: 400,
      code: 'DOCUMENT_EMPTY',
    });
  }
  if (bytes.length > MAX_DOC_BYTES) {
    throw Object.assign(new Error('Document file size exceeds the 5MB maximum limit.'), {
      status: 400,
      code: 'DOCUMENT_TOO_LARGE',
    });
  }
  const detected = detectDriverDocumentContentType(bytes);
  if (!detected) {
    throw Object.assign(new Error('Allowed formats are JPEG, PNG, WebP, and PDF.'), {
      status: 400,
      code: 'DOCUMENT_TYPE_INVALID',
    });
  }

  const fileName = resolveDriverDocumentFileName({
    docType: params.docType,
    fileName: params.fileName,
    contentType: detected,
  });
  const storagePath = `driver_documents/${params.uid}/${fileName}`;
  if (!isAllowedDriverDocumentPath(params.uid, storagePath)) {
    throw Object.assign(new Error('Document path is not allowed.'), {
      status: 400,
      code: 'INVALID_DOCUMENT_PATH',
    });
  }

  if (isPostgresBackend()) {
    await putPrivateFile(storagePath, params.uid, bytes);
    return { storagePath, bytes: bytes.length, contentType: detected };
  }

  const id = mediaDocId(storagePath);
  const chunkCount = Math.ceil(bytes.length / CHUNK_BYTES);
  const batch = db.batch();
  const mediaRef = db.collection(DRIVER_DOCUMENT_MEDIA).doc(id);
  batch.set(mediaRef, {
    uid: params.uid,
    storagePath,
    contentType: detected,
    contentTypeHint: params.contentTypeHint ? String(params.contentTypeHint).slice(0, 64) : null,
    byteLength: bytes.length,
    chunkCount,
    createdAt: Date.now(),
    purpose: 'driver_document',
  });
  for (let i = 0; i < chunkCount; i += 1) {
    const slice = bytes.subarray(i * CHUNK_BYTES, Math.min(bytes.length, (i + 1) * CHUNK_BYTES));
    batch.set(mediaRef.collection(DRIVER_DOCUMENT_MEDIA_CHUNKS).doc(String(i)), {
      index: i,
      data: slice,
    });
  }
  await batch.commit();
  return { storagePath, bytes: bytes.length, contentType: detected };
}

export async function driverDocumentMediaExists(uid: string, storagePath: string): Promise<boolean> {
  if (!isAllowedDriverDocumentPath(uid, storagePath)) return false;
  if (isPostgresBackend()) return (await privateFileMeta(storagePath))?.ownerUid === uid;
  const snap = await db.collection(DRIVER_DOCUMENT_MEDIA).doc(mediaDocId(storagePath)).get();
  if (!snap.exists) return false;
  const row = snap.data() || {};
  return row.uid === uid && row.storagePath === storagePath && Number(row.byteLength || 0) > 0;
}

export async function readDriverDocumentMedia(
  storagePath: string
): Promise<{ bytes: Buffer; contentType: string; uid: string } | null> {
  const path = String(storagePath || '').trim();
  if (!path) return null;
  if (isPostgresBackend()) {
    const file = await readPrivateFile(path);
    return file ? { bytes: file.bytes, contentType: file.contentType, uid: file.ownerUid } : null;
  }
  const snap = await db.collection(DRIVER_DOCUMENT_MEDIA).doc(mediaDocId(path)).get();
  if (!snap.exists) return null;
  const row = snap.data() || {};
  if (String(row.storagePath || '') !== path) return null;
  const chunkCount = Number(row.chunkCount || 0);
  if (!chunkCount) return null;
  const parts: Buffer[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const chunk = await snap.ref.collection(DRIVER_DOCUMENT_MEDIA_CHUNKS).doc(String(i)).get();
    const data = chunk.data()?.data;
    if (!data) return null;
    parts.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== Number(row.byteLength || 0)) return null;
  return {
    bytes,
    contentType: String(row.contentType || 'application/octet-stream'),
    uid: String(row.uid || ''),
  };
}

export async function storageDriverDocumentExists(storagePath: string): Promise<boolean> {
  if (isPostgresBackend()) return !!(await privateFileMeta(storagePath));
  try {
    const { admin } = await import('../config/firebase');
    const projectId = process.env.FIREBASE_PROJECT_ID;
    if (!projectId) return false;
    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`;
    const [exists] = await admin.storage().bucket(bucketName).file(storagePath).exists();
    return exists === true;
  } catch {
    return false;
  }
}

export async function assertDriverDocumentPresent(uid: string, storagePath: string): Promise<void> {
  if (!isAllowedDriverDocumentPath(uid, storagePath)) {
    throw Object.assign(new Error('Document path is not allowed.'), {
      status: 400,
      code: 'INVALID_DOCUMENT_PATH',
    });
  }
  if (await driverDocumentMediaExists(uid, storagePath)) return;
  if (await storageDriverDocumentExists(storagePath)) return;
  throw Object.assign(new Error('The document did not reach Elite Go. Upload it again.'), {
    status: 400,
    code: 'DOCUMENT_OBJECT_MISSING',
  });
}
