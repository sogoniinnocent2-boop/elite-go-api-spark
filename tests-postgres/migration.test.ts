import { importFromFirebase, LegacySource } from '../src/migration/firebaseImport';
import { getDocumentStore } from '../src/db/documentStore';
import { findUserByUid } from '../src/auth/authService';
import { readPrivateFile } from '../src/db/privateFiles';
import { runRetentionCleanup } from '../src/db/retention';
import { sql } from '../src/db/postgres';

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);

function source(): LegacySource {
  const legacyTs = { seconds: 1700000000, nanoseconds: 0, toMillis: () => 1700000000000 };
  return {
    projectId: 'elitego-staging',
    async *users() {
      yield { uid: 'legacyAdmin', email: 'Admin@Example.com', emailVerified: true, customClaims: { admin: true, role: 'FOUNDER' }, createdAt: '2025-01-01T00:00:00Z' };
      yield { uid: 'legacyPax', email: 'pax@example.com', emailVerified: true };
      yield { uid: 'anon' };
    },
    async *documents() {
      yield { path: 'trips/t1', data: { tripId: 't1', passengerUid: 'legacyPax', status: 'COMPLETED', createdAt: legacyTs } };
      yield { path: 'users/legacyPax', data: { role: 'PASSENGER', fullName: 'Legacy', email: 'pax@example.com', createdAt: legacyTs } };
      yield { path: 'admin_users/legacyAdmin', data: { role: 'FOUNDER', status: 'ACTIVE', isActive: true } };
      yield { path: 'identity_private/legacyPax', data: { number: '9001015009087' } };
      yield { path: 'users/legacyPax/deviceTokens/x', data: { token: 'fcm' } };
      yield { path: 'driver_document_media/m1', data: { uid: 'legacyPax', storagePath: 'driver_documents/legacyPax/id.jpg', byteLength: jpeg.length, chunkCount: 2 } };
      yield { path: 'driver_document_media/m1/chunks/0', data: { index: 0, data: jpeg.subarray(0, 30) } };
      yield { path: 'driver_document_media/m1/chunks/1', data: { index: 1, data: jpeg.subarray(30) } };
    },
  };
}

describe('Firebase import', () => {
  it('dry run writes nothing', async () => {
    const r = await importFromFirebase(source());
    expect(r.status).toBe('DRY_RUN');
    expect(r.identities.source).toBe(3);
    expect(await findUserByUid('legacyPax')).toBeNull();
  });

  it('imports, verifies and is idempotent', async () => {
    const r = await importFromFirebase(source(), { dryRun: false });
    expect(r.status).toBe('COMPLETED');
    expect(r.identities.imported).toBe(2);
    expect(r.identities.withoutEmail).toEqual(['anon']);
    expect(r.files.verified).toBe(1);
    expect(r.skipped['users/*/deviceTokens']).toBe(1);
    const admin = await findUserByUid('legacyAdmin');
    expect(admin?.email).toBe('admin@example.com');
    expect(admin?.custom_claims).toEqual({ admin: true, role: 'FOUNDER' });
    expect((await getDocumentStore().doc('trips/t1').get()).get('createdAt').toMillis()).toBe(1700000000000);
    expect((await readPrivateFile('driver_documents/legacyPax/id.jpg'))?.bytes.equals(jpeg)).toBe(true);
    expect((await sql(`SELECT count(*)::int c FROM trips WHERE firestore_id = 't1'`)).rows[0].c).toBe(1);

    const again = await importFromFirebase(source(), { dryRun: false });
    expect(again.status).toBe('COMPLETED');
    expect(again.collections.trips.alreadyPresent).toBe(1);

    await getDocumentStore().doc('trips/t1').update({ status: 'CANCELLED' });
    const conflict = await importFromFirebase(source(), { dryRun: false });
    expect(conflict.status).toBe('COMPLETED_WITH_ISSUES');
    expect((await getDocumentStore().doc('trips/t1').get()).get('status')).toBe('CANCELLED');
  });

  it('runs retention cleanup', async () => {
    await expect(runRetentionCleanup()).resolves.toBeGreaterThanOrEqual(0);
  });
});
