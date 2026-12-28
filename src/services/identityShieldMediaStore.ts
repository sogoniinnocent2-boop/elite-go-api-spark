/**
 * Identity Shield selfie bytes owned by the Railway API.
 *
 * Staging Firebase Storage cannot be provisioned while the GCP billing account
 * is closed, so challenge selfies are stored in Firestore through the Admin SDK.
 * Clients never read or write these collections directly.
 */

import { createHash, randomBytes } from 'crypto';
import { db } from '../config/firebase';
import { resolveEliteEnv } from '../platform/eliteEnvironment';
import { isPostgresBackend } from '../db/backendMode';
import { privateFileMeta, putPrivateFile, readPrivateFile } from '../db/privateFiles';

export const IDENTITY_SHIELD_MEDIA = 'identity_shield_media';
export const IDENTITY_SHIELD_MEDIA_CHUNKS = 'chunks';
export const IDENTITY_SHIELD_MEDIA_TOKENS = 'identity_shield_media_tokens';

const MAX_SELFIE_BYTES = 5 * 1024 * 1024;
const CHUNK_BYTES = 700_000;
const PATH_RULE = /^identity_shield\/([^/]+)\/[A-Za-z0-9._-]+$/;

export function isOwnedIdentityShieldPath(driverUid: string, storagePath: string): boolean {
  const path = String(storagePath || '').trim();
  if (!driverUid || !path || path.includes('..') || path.includes('\\')) return false;
  const match = PATH_RULE.exec(path);
  return Boolean(match && match[1] === driverUid);
}

export function detectImageContentType(bytes: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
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
  return null;
}

function mediaDocId(storagePath: string): string {
  return createHash('sha256').update(storagePath).digest('hex');
}

function tokenDocId(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function publicApiOrigin(): string {
  const fromEnv = String(process.env.PUBLIC_API_BASE_URL || process.env.API_PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/$/, '');
  if (fromEnv) {
    return fromEnv.endsWith('/api/v1') ? fromEnv.slice(0, -'/api/v1'.length) : fromEnv;
  }
  try {
    const env = resolveEliteEnv();
    if (env === 'STAGING') return 'https://api-staging.elitego.co.za';
    if (env === 'PRODUCTION') return 'https://api.elitego.co.za';
  } catch {
    /* origin stays empty when env cannot be resolved */
  }
  const port = process.env.PORT || '3001';
  return `http://127.0.0.1:${port}`;
}

export async function storeIdentityShieldSelfie(params: {
  driverUid: string;
  challengeId: string;
  bytes: Buffer;
  contentTypeHint?: string | null;
}): Promise<{ selfiePath: string; bytes: number; contentType: string }> {
  const bytes = params.bytes;
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw Object.assign(new Error('The selfie is empty. Take it again.'), {
      status: 400,
      code: 'SELFIE_EMPTY',
    });
  }
  if (bytes.length > MAX_SELFIE_BYTES) {
    throw Object.assign(new Error('The selfie is too large. Take it again.'), {
      status: 400,
      code: 'SELFIE_TOO_LARGE',
    });
  }
  const detected = detectImageContentType(bytes);
  if (!detected) {
    throw Object.assign(new Error('Identity Shield accepts a JPEG, PNG, or WebP camera selfie only.'), {
      status: 400,
      code: 'SELFIE_TYPE_INVALID',
    });
  }

  const safeChallenge = String(params.challengeId || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 60);
  if (!safeChallenge) {
    throw Object.assign(new Error('challengeId is required.'), { status: 400, code: 'CHALLENGE_REQUIRED' });
  }

  const ext = detected === 'image/png' ? 'png' : detected === 'image/webp' ? 'webp' : 'jpg';
  const selfiePath = `identity_shield/${params.driverUid}/${safeChallenge}_${Date.now()}.${ext}`;
  if (isPostgresBackend()) {
    await putPrivateFile(selfiePath, params.driverUid, bytes);
    return { selfiePath, bytes: bytes.length, contentType: detected };
  }
  const id = mediaDocId(selfiePath);
  const chunkCount = Math.ceil(bytes.length / CHUNK_BYTES);
  const batch = db.batch();
  const mediaRef = db.collection(IDENTITY_SHIELD_MEDIA).doc(id);
  batch.set(mediaRef, {
    driverUid: params.driverUid,
    challengeId: params.challengeId,
    selfiePath,
    contentType: detected,
    contentTypeHint: params.contentTypeHint ? String(params.contentTypeHint).slice(0, 64) : null,
    byteLength: bytes.length,
    chunkCount,
    createdAt: Date.now(),
    purpose: 'identity_shield_selfie',
  });
  for (let i = 0; i < chunkCount; i += 1) {
    const slice = bytes.subarray(i * CHUNK_BYTES, Math.min(bytes.length, (i + 1) * CHUNK_BYTES));
    batch.set(mediaRef.collection(IDENTITY_SHIELD_MEDIA_CHUNKS).doc(String(i)), {
      index: i,
      data: slice,
    });
  }
  await batch.commit();
  return { selfiePath, bytes: bytes.length, contentType: detected };
}

export async function identityShieldMediaExists(driverUid: string, storagePath: string): Promise<boolean> {
  if (!isOwnedIdentityShieldPath(driverUid, storagePath)) return false;
  if (isPostgresBackend()) return (await privateFileMeta(storagePath))?.ownerUid === driverUid;
  const snap = await db.collection(IDENTITY_SHIELD_MEDIA).doc(mediaDocId(storagePath)).get();
  if (!snap.exists) return false;
  const row = snap.data() || {};
  return row.driverUid === driverUid && row.selfiePath === storagePath && Number(row.byteLength || 0) > 0;
}

export async function readIdentityShieldMedia(
  storagePath: string
): Promise<{ bytes: Buffer; contentType: string; driverUid: string } | null> {
  if (isPostgresBackend()) {
    const file = await readPrivateFile(storagePath);
    return file ? { bytes: file.bytes, contentType: file.contentType, driverUid: file.ownerUid } : null;
  }
  const snap = await db.collection(IDENTITY_SHIELD_MEDIA).doc(mediaDocId(storagePath)).get();
  if (!snap.exists) return null;
  const row = snap.data() || {};
  const chunkCount = Number(row.chunkCount || 0);
  if (!chunkCount) return null;
  const parts: Buffer[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const chunk = await snap.ref.collection(IDENTITY_SHIELD_MEDIA_CHUNKS).doc(String(i)).get();
    const data = chunk.data()?.data;
    if (!data) return null;
    parts.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== Number(row.byteLength || 0)) return null;
  return {
    bytes,
    contentType: String(row.contentType || 'image/jpeg'),
    driverUid: String(row.driverUid || ''),
  };
}

export async function storageObjectExists(storagePath: string): Promise<boolean> {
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

export async function assertSubmittedSelfiePresent(driverUid: string, storagePath: string): Promise<void> {
  if (!isOwnedIdentityShieldPath(driverUid, storagePath)) {
    throw Object.assign(new Error('selfiePath must be the driver-owned Identity Shield path.'), {
      status: 400,
      code: 'SELFIE_PATH_INVALID',
    });
  }
  if (await identityShieldMediaExists(driverUid, storagePath)) return;
  if (await storageObjectExists(storagePath)) return;
  throw Object.assign(new Error('The selfie did not reach Elite Go. Take it again.'), {
    status: 400,
    code: 'SELFIE_OBJECT_MISSING',
  });
}

export async function issueIdentityShieldMediaUrl(params: {
  adminUid: string;
  storagePath: string | null;
  ttlSeconds: number;
}): Promise<string | null> {
  const path = String(params.storagePath || '').trim();
  if (!path || path.startsWith('http://') || path.startsWith('https://')) return null;

  const railway = await readIdentityShieldMedia(path);
  if (railway) {
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + params.ttlSeconds * 1000;
    await db.collection(IDENTITY_SHIELD_MEDIA_TOKENS).doc(tokenDocId(token)).set({
      adminUid: params.adminUid,
      selfiePath: path,
      expiresAt,
      createdAt: Date.now(),
    });
    return `${publicApiOrigin()}/api/v1/identity-shield/media/${token}`;
  }

  if (isPostgresBackend()) return null;
  try {
    const { admin } = await import('../config/firebase');
    const projectId = process.env.FIREBASE_PROJECT_ID;
    if (!projectId) return null;
    let objectPath = path;
    if (objectPath.startsWith('gs://')) {
      const withoutScheme = objectPath.slice('gs://'.length);
      const slash = withoutScheme.indexOf('/');
      objectPath = slash >= 0 ? withoutScheme.slice(slash + 1) : withoutScheme;
    }
    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`;
    const file = admin.storage().bucket(bucketName).file(objectPath);
    const [url] = await file.getSignedUrl({
      action: 'read',
      expires: Date.now() + params.ttlSeconds * 1000,
    });
    return url;
  } catch {
    return null;
  }
}

export async function readIdentityShieldMediaByToken(
  token: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  const raw = String(token || '').trim();
  if (!/^[a-f0-9]{64}$/.test(raw)) return null;
  const snap = await db.collection(IDENTITY_SHIELD_MEDIA_TOKENS).doc(tokenDocId(raw)).get();
  if (!snap.exists) return null;
  const row = snap.data() || {};
  if (Number(row.expiresAt || 0) < Date.now()) return null;
  const media = await readIdentityShieldMedia(String(row.selfiePath || ''));
  if (!media) return null;
  return { bytes: media.bytes, contentType: media.contentType };
}
