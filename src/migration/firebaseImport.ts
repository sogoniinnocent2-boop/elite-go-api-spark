import crypto from 'crypto';
import { sql } from '../db/postgres';
import { getDocumentStore } from '../db/documentStore';
import { decodeValue, deepEqual, encodeValue } from '../db/documentTypes';
import { parseStorageKey, privateFileMeta, putPrivateFile } from '../db/privateFiles';
import { createAccount, findUserByEmail, findUserByUid, isValidEmail, normalizeEmail } from '../auth/authService';

export interface LegacyUser {
  uid: string;
  email?: string;
  displayName?: string;
  phoneNumber?: string;
  emailVerified?: boolean;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
  createdAt?: string;
}

export interface LegacyDocument {
  path: string;
  data: Record<string, any>;
}

export interface LegacyFile {
  key: string;
  bytes: Buffer;
}

export interface LegacySource {
  projectId: string;
  users(): AsyncIterable<LegacyUser>;
  documents(): AsyncIterable<LegacyDocument>;
  files?(): AsyncIterable<LegacyFile>;
}

const MEDIA: Record<string, { owner: string; key: string }> = {
  driver_document_media: { owner: 'uid', key: 'storagePath' },
  identity_shield_media: { owner: 'driverUid', key: 'selfiePath' },
};

/** Transient records that have no meaning after cutover. */
const SKIPPED = new Set(['schedulerRuns', 'schedulerLeases', 'identity_shield_media_tokens', '_quota_probes']);

const PRIORITY = ['users', 'admin_users', 'taxi_operators', 'taxi_fleets', 'taxi_vehicles', 'trips'];

function category(path: string): string {
  const parts = path.split('/');
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 2) out.push(parts[i]);
  return out.join('/*/');
}

function normalize(value: any): any {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalize);
  const name = value.constructor?.name;
  if (name === 'DocumentReference' && typeof value.path === 'string') return value.path;
  if (name === 'GeoPoint' || (typeof value.latitude === 'number' && typeof value.longitude === 'number' && name !== 'Object')) {
    return { __eg: 'geo', lat: value.latitude, lng: value.longitude };
  }
  if (typeof value.toMillis === 'function' || Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof Date) return value;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = normalize(v);
  return out;
}

function canonical(data: Record<string, any>) {
  return decodeValue(JSON.parse(JSON.stringify(encodeValue(normalize(data)))));
}

type Counter = { source: number; imported: number; alreadyPresent: number; verified: number; conflicts: number };
const counter = (): Counter => ({ source: 0, imported: 0, alreadyPresent: 0, verified: 0, conflicts: 0 });

export async function importFromFirebase(source: LegacySource, options: { dryRun?: boolean } = {}) {
  const dryRun = options.dryRun !== false;
  const store = getDocumentStore();
  const report = {
    projectId: source.projectId,
    dryRun,
    identities: { source: 0, imported: 0, alreadyPresent: 0, withoutEmail: [] as string[], duplicates: [] as string[], needPasswordReset: 0 },
    collections: {} as Record<string, Counter>,
    skipped: {} as Record<string, number>,
    files: { source: 0, imported: 0, alreadyPresent: 0, verified: 0, failed: [] as Array<{ key: string; reason: string }> },
    orphanProfiles: [] as string[],
    conflicts: [] as string[],
    projectionFailures: 0,
    status: 'RUNNING',
  };
  const runId = dryRun
    ? null
    : (await sql<{ id: string }>(`INSERT INTO firebase_migration_runs(status) VALUES ('RUNNING') RETURNING id`)).rows[0].id;

  try {
    const known = new Set<string>();
    const emails = new Set<string>();
    for await (const u of source.users()) {
      report.identities.source += 1;
      const email = normalizeEmail(u.email);
      if (!isValidEmail(email)) {
        report.identities.withoutEmail.push(u.uid);
        continue;
      }
      const existing = await findUserByUid(u.uid);
      if (existing) {
        known.add(u.uid);
        report.identities.alreadyPresent += 1;
        continue;
      }
      if (emails.has(email) || (await findUserByEmail(email))) {
        report.identities.duplicates.push(u.uid);
        continue;
      }
      emails.add(email);
      known.add(u.uid);
      report.identities.needPasswordReset += 1;
      if (dryRun) continue;
      const user = await createAccount({
        uid: u.uid,
        firebaseUid: u.uid,
        email,
        displayName: u.displayName,
        emailVerified: !!u.emailVerified,
        disabled: !!u.disabled,
      });
      const created = u.createdAt ? new Date(u.createdAt) : null;
      await sql(
        `UPDATE users SET custom_claims = $2::jsonb, phone = $3, created_at = COALESCE($4, created_at) WHERE id = $1`,
        [user.id, JSON.stringify(u.customClaims || {}), u.phoneNumber || null, created && !isNaN(created.getTime()) ? created : null]
      );
      report.identities.imported += 1;
    }

    const docs: LegacyDocument[] = [];
    const media = new Map<string, { meta?: Record<string, any>; chunks: Map<number, Buffer>; kind: string }>();
    for await (const doc of source.documents()) {
      const parts = doc.path.split('/');
      const root = parts[0];
      if (SKIPPED.has(root) || (root === 'users' && parts[2] === 'deviceTokens')) {
        const cat = category(doc.path);
        report.skipped[cat] = (report.skipped[cat] || 0) + 1;
        continue;
      }
      if (MEDIA[root]) {
        const id = `${root}/${parts[1]}`;
        const entry = media.get(id) || { chunks: new Map<number, Buffer>(), kind: root };
        if (parts.length === 2) entry.meta = doc.data;
        else if (parts[2] === 'chunks' && doc.data.data) entry.chunks.set(Number(parts[3]), Buffer.from(doc.data.data));
        media.set(id, entry);
        continue;
      }
      docs.push({ path: doc.path, data: canonical(doc.data) });
    }

    const rankOf = (p: string) => {
      const parts = p.split('/');
      const i = PRIORITY.indexOf(parts[0]);
      return parts.length === 2 && i >= 0 ? i : PRIORITY.length + parts.length;
    };
    docs.sort((a, b) => rankOf(a.path) - rankOf(b.path) || (a.path < b.path ? -1 : 1));

    for (const doc of docs) {
      const cat = category(doc.path);
      const c = (report.collections[cat] ||= counter());
      c.source += 1;
      const id = doc.path.split('/')[1];
      if ((cat === 'users' || cat === 'admin_users') && !known.has(id) && !(await findUserByUid(id))) {
        report.orphanProfiles.push(doc.path);
      }
      const ref = store.doc(doc.path);
      const existing = await ref.get();
      if (existing.exists) {
        if (deepEqual(existing.raw(), doc.data)) {
          c.alreadyPresent += 1;
          c.verified += 1;
        } else {
          c.conflicts += 1;
          report.conflicts.push(doc.path);
        }
        continue;
      }
      if (dryRun) continue;
      await ref.create(doc.data);
      c.imported += 1;
      if (deepEqual((await ref.get()).raw(), doc.data)) c.verified += 1;
      else report.conflicts.push(doc.path);
    }

    const importFile = async (key: string, owner: string, bytes: Buffer) => {
      report.files.source += 1;
      try {
        const parsed = parseStorageKey(key);
        if (parsed.owner !== owner) throw new Error('OWNER_MISMATCH');
        const sha = crypto.createHash('sha256').update(bytes).digest('hex');
        const existing = await privateFileMeta(key);
        if (existing) {
          if (existing.sha256 !== sha) throw new Error('CONFLICT');
          report.files.alreadyPresent += 1;
          report.files.verified += 1;
          return;
        }
        if (dryRun) return;
        await putPrivateFile(key, owner, bytes);
        report.files.imported += 1;
        if ((await privateFileMeta(key))?.sha256 === sha) report.files.verified += 1;
      } catch (err: any) {
        report.files.failed.push({ key, reason: String(err?.code || err?.message || 'FAILED') });
      }
    };

    for (const [id, entry] of media) {
      const spec = MEDIA[entry.kind];
      const meta = entry.meta;
      const count = Number(meta?.chunkCount || 0);
      const parts: Buffer[] = [];
      for (let i = 0; i < count; i++) if (entry.chunks.has(i)) parts.push(entry.chunks.get(i)!);
      const bytes = Buffer.concat(parts);
      if (!meta || !count || parts.length !== count || bytes.length !== Number(meta.byteLength)) {
        report.files.source += 1;
        report.files.failed.push({ key: String(meta?.[spec.key] || id), reason: 'INCOMPLETE_CHUNKS' });
        continue;
      }
      await importFile(String(meta[spec.key]), String(meta[spec.owner]), bytes);
    }
    if (source.files) {
      for await (const f of source.files()) await importFile(f.key, f.key.split('/')[1] || '', f.bytes);
    }

    report.projectionFailures = Number((await sql('SELECT count(*)::int AS c FROM projection_failures')).rows[0].c);
    const problems =
      report.conflicts.length + report.files.failed.length + report.identities.duplicates.length + report.projectionFailures;
    report.status = dryRun ? 'DRY_RUN' : problems ? 'COMPLETED_WITH_ISSUES' : 'COMPLETED';
  } catch (err: any) {
    report.status = 'FAILED';
    (report as any).error = String(err?.code || err?.message || 'FAILED').slice(0, 200);
    throw err;
  } finally {
    if (runId) {
      await sql('UPDATE firebase_migration_runs SET status = $2, report = $3::jsonb, finished_at = now() WHERE id = $1', [
        runId,
        report.status,
        JSON.stringify(report),
      ]);
    }
  }
  return report;
}
