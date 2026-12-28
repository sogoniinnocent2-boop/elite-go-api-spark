import crypto from 'crypto';
import { sql } from './postgres';

export class FileError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

type Policy = { depth: number; maxBytes: number; pdf: boolean };
const MB = 1024 * 1024;
const POLICIES: Record<string, Policy> = {
  driver_documents: { depth: 3, maxBytes: 5 * MB, pdf: true },
  verification_studio: { depth: 3, maxBytes: 8 * MB, pdf: true },
  vault: { depth: 3, maxBytes: 8 * MB, pdf: true },
  driver_docs: { depth: 3, maxBytes: 8 * MB, pdf: true },
  founder_attachments: { depth: 3, maxBytes: 8 * MB, pdf: true },
  support_attachments: { depth: 3, maxBytes: 8 * MB, pdf: true },
  driver_expenses: { depth: 3, maxBytes: 8 * MB, pdf: true },
  passengers: { depth: 3, maxBytes: 5 * MB, pdf: false },
  identity_shield: { depth: 3, maxBytes: 5 * MB, pdf: false },
  taxi_documents: { depth: 3, maxBytes: 5 * MB, pdf: true },
  fleet_vehicles: { depth: 4, maxBytes: 5 * MB, pdf: true },
  elite_courier_evidence: { depth: 4, maxBytes: 5 * MB, pdf: false },
};
export const MAX_FILE_BYTES = 8 * MB;

export function parseStorageKey(key: string): { key: string; owner: string; policy: Policy } {
  const parts = String(key || '').split('/');
  const policy = POLICIES[parts[0]];
  if (!policy || parts.length !== policy.depth || parts.some((p) => !/^[A-Za-z0-9._-]{1,160}$/.test(p) || p.includes('..'))) {
    throw new FileError(400, 'INVALID_FILE_PATH', 'This file location is not allowed.');
  }
  return { key: parts.join('/'), owner: parts[1], policy };
}

export function detectContentType(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 5 && b.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

function encryptionKey(): Buffer {
  const raw = String(process.env.FILE_ENCRYPTION_KEY || '');
  if (raw.length < 32) throw new Error('FILE_ENCRYPTION_KEY must be at least 32 characters.');
  return crypto.createHash('sha256').update(raw).digest();
}

export async function putPrivateFile(key: string, ownerUid: string, bytes: Buffer) {
  const { policy, owner } = parseStorageKey(key);
  if (owner !== ownerUid) throw new FileError(403, 'FILE_FORBIDDEN', 'You can only upload to your own folder.');
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new FileError(400, 'FILE_EMPTY', 'The file is empty.');
  if (bytes.length > policy.maxBytes) throw new FileError(413, 'FILE_TOO_LARGE', `The file is larger than ${policy.maxBytes / MB} MB.`);
  const mime = detectContentType(bytes);
  if (!mime || (mime === 'application/pdf' && !policy.pdf)) {
    throw new FileError(415, 'FILE_TYPE_INVALID', policy.pdf ? 'Use a JPEG, PNG, WebP or PDF file.' : 'Use a JPEG, PNG or WebP image.');
  }
  if (mime === 'application/pdf' && /\/(JavaScript|JS|Launch|EmbeddedFile)\b/.test(bytes.toString('latin1'))) {
    throw new FileError(415, 'FILE_UNSAFE', 'This PDF contains active content. Upload a photo or a plain PDF.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(key));
  const enc = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  await sql(
    `INSERT INTO private_files(storage_key, owner_uid, mime_type, byte_size, sha256, cipher, iv, auth_tag)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (storage_key) DO UPDATE SET owner_uid = EXCLUDED.owner_uid, mime_type = EXCLUDED.mime_type,
       byte_size = EXCLUDED.byte_size, sha256 = EXCLUDED.sha256, cipher = EXCLUDED.cipher, iv = EXCLUDED.iv,
       auth_tag = EXCLUDED.auth_tag, updated_at = now()`,
    [key, ownerUid, mime, bytes.length, sha, enc, iv, cipher.getAuthTag()]
  );
  await sql(
    `INSERT INTO file_objects(owner_user_id, storage_key, mime_type, byte_size, private)
     SELECT id, $2, $3, $4, true FROM users WHERE uid = $1
     ON CONFLICT (storage_key) DO UPDATE SET mime_type = EXCLUDED.mime_type, byte_size = EXCLUDED.byte_size`,
    [ownerUid, key, mime, bytes.length]
  );
  return { storagePath: key, contentType: mime, sizeBytes: bytes.length, sha256: sha, status: 'STORED' };
}

export async function privateFileMeta(key: string) {
  const r = await sql<any>(
    'SELECT storage_key, owner_uid, mime_type, byte_size, sha256, created_at, updated_at FROM private_files WHERE storage_key = $1',
    [key]
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    storagePath: row.storage_key as string,
    ownerUid: row.owner_uid as string,
    contentType: row.mime_type as string,
    sizeBytes: Number(row.byte_size),
    sha256: row.sha256 as string,
    createdAt: new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

export async function readPrivateFile(key: string) {
  const r = await sql<any>('SELECT owner_uid, mime_type, cipher, iv, auth_tag FROM private_files WHERE storage_key = $1', [key]);
  const row = r.rows[0];
  if (!row) return null;
  const d = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(row.iv));
  d.setAAD(Buffer.from(key));
  d.setAuthTag(Buffer.from(row.auth_tag));
  const bytes = Buffer.concat([d.update(Buffer.from(row.cipher)), d.final()]);
  return { bytes, contentType: row.mime_type as string, ownerUid: row.owner_uid as string };
}

export async function deletePrivateFile(key: string) {
  await sql('DELETE FROM private_files WHERE storage_key = $1', [key]);
  await sql('DELETE FROM file_objects WHERE storage_key = $1', [key]);
}

export function apiOrigin(): string {
  const fromEnv = String(process.env.PUBLIC_API_BASE_URL || process.env.API_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (fromEnv) return fromEnv.replace(/\/api\/v1$/, '');
  const env = String(process.env.ELITE_ENV || process.env.EG_ENV || '').toUpperCase();
  if (env === 'STAGING') return 'https://api-staging.elitego.co.za';
  if (env === 'PRODUCTION') return 'https://api.elitego.co.za';
  return `http://127.0.0.1:${process.env.PORT || '3001'}`;
}

export async function issueFileAccessUrl(key: string, ttlMs: number): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = Math.min(Math.max(ttlMs, 10_000), 15 * 60_000);
  await sql('DELETE FROM file_access_tokens WHERE expires_at < now()');
  await sql('INSERT INTO file_access_tokens(token_hash, storage_key, expires_at) VALUES ($1, $2, $3)', [
    crypto.createHash('sha256').update(token).digest('hex'),
    key,
    new Date(Date.now() + ttl),
  ]);
  return `${apiOrigin()}/api/v1/files/access/${token}`;
}

export async function readFileByAccessToken(token: string) {
  const r = await sql<{ storage_key: string }>(
    'SELECT storage_key FROM file_access_tokens WHERE token_hash = $1 AND expires_at > now()',
    [crypto.createHash('sha256').update(String(token)).digest('hex')]
  );
  return r.rows[0] ? readPrivateFile(r.rows[0].storage_key) : null;
}

/** Storage adapter for services that previously read from the Firebase bucket. */
export const privateStorage = {
  bucket(_name?: string) {
    return {
      name: 'elite-go-private',
      file(path: string) {
        return {
          name: path,
          async exists(): Promise<[boolean]> {
            return [!!(await privateFileMeta(path))];
          },
          async getMetadata() {
            const m = await privateFileMeta(path);
            if (!m) throw Object.assign(new Error('File not found.'), { code: 404 });
            return [{ contentType: m.contentType, size: m.sizeBytes, name: path }];
          },
          async download(): Promise<[Buffer]> {
            const f = await readPrivateFile(path);
            if (!f) throw Object.assign(new Error('File not found.'), { code: 404 });
            return [f.bytes];
          },
          async getSignedUrl(opts: { expires: number | Date }): Promise<[string]> {
            const exp = opts.expires instanceof Date ? opts.expires.getTime() : Number(opts.expires);
            return [await issueFileAccessUrl(path, exp - Date.now())];
          },
          async delete() {
            await deletePrivateFile(path);
          },
        };
      },
    };
  },
};
