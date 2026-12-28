/**
 * One-off, read-only import from Firebase into PostgreSQL.
 *   node dist/migration/runFirebaseImport.js            (dry run)
 *   node dist/migration/runFirebaseImport.js --apply
 * Firebase is never modified.
 */
import type { LegacyDocument, LegacyFile, LegacySource, LegacyUser } from './firebaseImport';

const NESTED_PARENTS = new Set([
  'users',
  'trips',
  'user_notifications',
  'elite_send_deliveries',
  'driverSafetyCheckIns',
  'company_trip_financials',
  'driver_document_media',
  'identity_shield_media',
  'booking_conversations',
]);
const SKIP_ROOTS = new Set(['schedulerRuns', 'schedulerLeases', 'identity_shield_media_tokens', '_quota_probes']);

function firebaseSource(deep: boolean): LegacySource {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const admin = require('firebase-admin');
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is required for the import.');
  const sa = JSON.parse(raw);
  const projectId = String(sa.project_id || sa.projectId || '');
  const expected = String(process.env.STAGING_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '');
  if (!projectId || projectId !== expected) throw new Error('Service account project does not match the configured Firebase project.');
  const app = admin.initializeApp(
    { credential: admin.credential.cert({ projectId, clientEmail: sa.client_email || sa.clientEmail, privateKey: sa.private_key || sa.privateKey }), projectId },
    'elite-go-import'
  );
  const db = app.firestore();

  async function* walk(col: any): AsyncIterable<LegacyDocument> {
    const seen = new Set<string>();
    let cursor: any = null;
    for (;;) {
      let q = col.orderBy(admin.firestore.FieldPath.documentId()).limit(300);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      for (const d of snap.docs) {
        seen.add(d.id);
        yield { path: d.ref.path, data: d.data() };
        if (deep || NESTED_PARENTS.has(col.id)) {
          for (const sub of await d.ref.listCollections()) yield* walk(sub);
        }
      }
      if (snap.size < 300) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    // Parents that only hold subcollections have no document of their own.
    if (deep || NESTED_PARENTS.has(col.id)) {
      for (const ref of await col.listDocuments()) {
        if (seen.has(ref.id)) continue;
        for (const sub of await ref.listCollections()) yield* walk(sub);
      }
    }
  }

  return {
    projectId,
    async *users(): AsyncIterable<LegacyUser> {
      let token: string | undefined;
      do {
        const page = await app.auth().listUsers(1000, token);
        for (const u of page.users) {
          yield {
            uid: u.uid,
            email: u.email,
            displayName: u.displayName,
            phoneNumber: u.phoneNumber,
            emailVerified: u.emailVerified,
            disabled: u.disabled,
            customClaims: u.customClaims,
            createdAt: u.metadata?.creationTime,
          };
        }
        token = page.pageToken;
      } while (token);
    },
    async *documents() {
      for (const col of await db.listCollections()) {
        if (SKIP_ROOTS.has(col.id)) continue;
        yield* walk(col);
      }
    },
    async *files(): AsyncIterable<LegacyFile> {
      const bucket = app.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app`);
      let list: any[];
      try {
        [list] = await bucket.getFiles();
      } catch (err: any) {
        if (err?.code === 404 || err?.code === 403) {
          console.warn(JSON.stringify({ event: 'firebase_storage_unavailable', code: err.code }));
          return;
        }
        throw err;
      }
      for (const f of list) {
        const [bytes] = await f.download();
        yield { key: f.name, bytes };
      }
    },
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const deep = process.argv.includes('--deep');
  // The import always targets PostgreSQL, even while the API still serves from Firebase.
  process.env.ELITE_DATA_BACKEND = 'postgres';
  if (String(process.env.FILE_ENCRYPTION_KEY || '').length < 32) throw new Error('FILE_ENCRYPTION_KEY is required for the import.');
  const { runMigrations } = await import('../db/migrate');
  const { closeDatabase } = await import('../db/postgres');
  const { importFromFirebase } = await import('./firebaseImport');
  await runMigrations();
  const report = await importFromFirebase(firebaseSource(deep), { dryRun: !apply });
  console.log(JSON.stringify(report, null, 2));
  await closeDatabase();
  process.exit(report.status === 'COMPLETED' || report.status === 'DRY_RUN' ? 0 : 2);
}

main().catch((err) => {
  console.error(JSON.stringify({ event: 'firebase_import_failed', error: String(err?.message || err).slice(0, 300) }));
  process.exit(1);
});
