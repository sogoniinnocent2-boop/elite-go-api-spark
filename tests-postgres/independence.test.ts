import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { FieldValue } from '../src/db/firestoreCompat';
import { sql } from '../src/db/postgres';
import { runMigrations } from '../src/db/migrate';
import { createResetToken, findUserByUid } from '../src/auth/authService';
import { account, passenger, PASSWORD } from './helpers';

describe('PostgreSQL independence', () => {
  test('does not load the Firebase Admin SDK', () => {
    expect(Object.keys(require.cache).some((k) => k.includes('firebase-admin'))).toBe(false);
  });

  test('migrations are idempotent and health reports PostgreSQL', async () => {
    expect(await runMigrations()).toEqual([]);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.dataBackend).toBe('POSTGRESQL');
    expect(res.body.database.connected).toBe(true);
    expect(res.body.database.migrationVersion).toBe('003_relational_projections');
    expect(res.body.liveChargingEnabled).toBe(false);
  });

  test('document store supports writes, queries and transactions', async () => {
    const col = db.collection('store_probe');
    await col.doc('a').set({ n: 1, nested: { x: 1 }, at: FieldValue.serverTimestamp(), tags: ['p'] });
    await col.doc('b').set({ n: 2, nested: { x: 2 } });
    await col.doc('a').update({ 'nested.y': 3, n: FieldValue.increment(4), tags: FieldValue.arrayUnion('q') });
    const a = (await col.doc('a').get()).data()!;
    expect(a.n).toBe(5);
    expect(a.nested).toEqual({ x: 1, y: 3 });
    expect(a.tags).toEqual(['p', 'q']);
    expect(typeof a.at.toMillis()).toBe('number');
    expect((await col.where('n', '>=', 2).orderBy('n', 'desc').get()).docs.map((d) => d.id)).toEqual(['a', 'b']);
    expect((await col.where('nested.x', 'in', [2]).get()).size).toBe(1);
    await expect(col.doc('a').create({})).rejects.toMatchObject({ code: 6 });
    await Promise.all(
      Array.from({ length: 10 }, () =>
        db.runTransaction(async (tx) => {
          const s = await tx.get(col.doc('b'));
          tx.update(col.doc('b'), { n: s.data()!.n + 1 });
        })
      )
    );
    expect((await col.doc('b').get()).data()!.n).toBe(12);
  });

  test('registration, login, refresh rotation and logout', async () => {
    const a = await account('auth');
    const dup = await request(app).post('/api/v1/auth/register').send({ email: a.email.toUpperCase(), password: PASSWORD });
    expect(dup.status).toBe(409);
    const bad = await request(app).post('/api/v1/auth/login').send({ email: a.email, password: 'wrong-password' });
    expect(bad.status).toBe(401);
    const unknown = await request(app).post('/api/v1/auth/login').send({ email: 'nobody@example.com', password: 'wrong-password' });
    expect(unknown.body).toEqual(bad.body);

    const login = await request(app).post('/api/v1/auth/login').send({ email: a.email, password: PASSWORD, deviceName: 'Phone 1' });
    expect(login.status).toBe(200);
    const refreshed = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refreshToken).not.toBe(login.body.refreshToken);
    const auth = { Authorization: `Bearer ${refreshed.body.accessToken}` };
    const sessions = await request(app).get('/api/v1/auth/sessions').set(auth);
    expect(sessions.body.sessions).toHaveLength(2);
    expect(sessions.body.sessions.find((s: any) => s.current).deviceName).toBe('Phone 1');

    await sql(`UPDATE refresh_sessions SET revoked_at = now() - interval '1 minute' WHERE revoked_reason = 'ROTATED'`);
    const reuse = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(reuse.status).toBe(401);
    expect((await request(app).get('/api/v1/auth/me').set(auth)).status).toBe(401);

    await request(app).post('/api/v1/auth/logout').send({ refreshToken: a.refreshToken });
    expect((await request(app).get('/api/v1/auth/me').set(a.auth)).body.code).toBe('SESSION_REVOKED');
  });

  test('password reset revokes sessions and is single use', async () => {
    const a = await account('reset');
    const token = await createResetToken((await findUserByUid(a.uid))!);
    const ok = await request(app).post('/api/v1/auth/password/reset').send({ token, password: 'Another-Pass-1' });
    expect(ok.status).toBe(200);
    expect((await request(app).post('/api/v1/auth/password/reset').send({ token, password: 'Another-Pass-2' })).status).toBe(400);
    expect((await request(app).get('/api/v1/auth/me').set(a.auth)).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/login').send({ email: a.email, password: 'Another-Pass-1' })).status).toBe(200);
  });

  test('brute force is throttled', async () => {
    const a = await account('brute');
    for (let i = 0; i < 8; i++) await request(app).post('/api/v1/auth/login').send({ email: a.email, password: 'nope-nope' });
    const res = await request(app).post('/api/v1/auth/login').send({ email: a.email, password: PASSWORD });
    expect(res.status).toBe(429);
    await sql('DELETE FROM login_attempts');
  });

  test('passenger profile is projected and identity is encrypted', async () => {
    const p = await passenger();
    const me = await request(app).get('/api/v1/auth/me').set(p.auth);
    expect(me.body.user.roles).toEqual(['PASSENGER']);
    expect(me.body.user.permissions).toEqual(['trips.request']);
    const raw = await sql(`SELECT data FROM app_documents WHERE path = $1`, [`identity_private/${p.uid}`]);
    expect(raw.rows[0].data.__sealed).toBeDefined();
    expect((await db.collection('identity_private').doc(p.uid).get()).data()!.number).toHaveLength(13);
    const profile = await request(app).get('/api/v1/users/me').set(p.auth);
    expect(profile.status).toBe(200);
  });

  test('data gateway enforces ownership and field rules', async () => {
    const p = await passenger('g1');
    const q = await passenger('g2');
    expect((await request(app).post('/api/v1/data/get').send({ path: 'config/legal' })).status).toBe(200);
    expect((await request(app).post('/api/v1/data/get').send({ path: `users/${p.uid}` })).status).toBe(403);
    expect((await request(app).post('/api/v1/data/get').set(p.auth).send({ path: `users/${p.uid}` })).body.data.role).toBe('PASSENGER');
    expect((await request(app).post('/api/v1/data/get').set(q.auth).send({ path: `users/${p.uid}` })).status).toBe(403);
    expect((await request(app).post('/api/v1/data/get').set(p.auth).send({ path: `identity_private/${p.uid}` })).status).toBe(403);
    const escalate = await request(app).post('/api/v1/data/commit').set(p.auth).send({ writes: [{ type: 'update', path: `users/${p.uid}`, data: { role: 'DRIVER' } }] });
    expect(escalate.status).toBe(403);
    const rename = await request(app).post('/api/v1/data/commit').set(p.auth).send({ writes: [{ type: 'update', path: `users/${p.uid}`, data: { fullName: 'New Name' } }] });
    expect(rename.status).toBe(200);
    const consent = await request(app).post('/api/v1/data/commit').set(p.auth).send({
      writes: [{ type: 'update', path: `users/${p.uid}`, data: { marketingConsent: { optedIn: true, updatedAt: { __eg: 'serverTimestamp' } } } }],
    });
    expect(consent.status).toBe(200);
    const place = { id: 'HOME', title: 'Home', address: 'Sandton', latitude: -26.1, longitude: 28.05, placeType: 'HOME', createdAt: 1, updatedAt: 1 };
    expect((await request(app).post('/api/v1/data/commit').set(p.auth).send({ writes: [{ type: 'set', path: `users/${p.uid}/savedPlaces/HOME`, data: place }] })).status).toBe(200);
    expect((await request(app).post('/api/v1/data/query').set(p.auth).send({ collection: `users/${p.uid}/savedPlaces` })).body.docs).toHaveLength(1);
    expect((await request(app).post('/api/v1/data/query').set(q.auth).send({ collection: `users/${p.uid}/savedPlaces` })).status).toBe(403);
    expect((await request(app).post('/api/v1/data/query').set(p.auth).send({ collection: 'trips' })).status).toBe(403);
    expect((await sql('SELECT count(*)::int AS c FROM saved_places')).rows[0].c).toBeGreaterThan(0);

    const contactPath = `users/${p.uid}/emergencyContacts/c1`;
    const contact = { contactId: 'c1', name: 'Lerato', phone: '+27821234567', relationship: 'Sister', createdAt: 1 };
    const saveContact = (data: object) => request(app).post('/api/v1/data/commit').set(p.auth).send({ writes: [{ type: 'set', path: contactPath, data }] });
    expect((await saveContact(contact)).status).toBe(200);
    expect((await saveContact({ ...contact, isVerified: true })).status).toBe(403);
    await db.doc(contactPath).set({ isVerified: true, verification: { status: 'VERIFIED', codeHash: 'abc' } }, { merge: true });
    expect((await saveContact({ ...contact, name: 'Lerato M' })).status).toBe(200);
    const shown = (await request(app).post('/api/v1/data/get').set(p.auth).send({ path: contactPath })).body.data;
    expect(shown.isVerified).toBe(true);
    expect(shown.verification).toEqual({ status: 'VERIFIED' });
    expect((await db.doc(contactPath).get()).data()!.verification.codeHash).toBe('abc');
    expect((await saveContact({ ...contact, phone: '+27827654321' })).status).toBe(200);
    expect((await db.doc(contactPath).get()).data()!.isVerified).toBeUndefined();
  });

  test('private files are validated, encrypted and access controlled', async () => {
    const p = await account('f1');
    const q = await account('f2');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('secret-image-bytes')]);
    const path = `passengers/${p.uid}/me.jpg`;
    const up = await request(app).put(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(p.auth).set('Content-Type', 'image/jpeg').send(jpeg);
    expect(up.status).toBe(201);
    const stored = await sql('SELECT cipher FROM private_files WHERE storage_key = $1', [path]);
    expect(Buffer.from(stored.rows[0].cipher).includes(Buffer.from('secret-image-bytes'))).toBe(false);
    const down = await request(app).get(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(p.auth).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(Buffer.compare(down.body, jpeg)).toBe(0);
    expect((await request(app).get(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(q.auth)).status).toBe(403);
    expect((await request(app).put(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(q.auth).set('Content-Type', 'image/jpeg').send(jpeg)).status).toBe(403);
    expect((await request(app).put(`/api/v1/files/object?path=${encodeURIComponent(path)}`).set(p.auth).set('Content-Type', 'image/jpeg').send(Buffer.from('<html>'))).status).toBe(415);
    const link = await request(app).post('/api/v1/files/link').set(p.auth).send({ path });
    expect(link.status).toBe(200);
    const rel = new URL(link.body.url).pathname;
    expect((await request(app).get(rel)).status).toBe(200);
  });

  test('ordinary users cannot reach admin endpoints', async () => {
    const p = await passenger('adm');
    for (const path of ['/api/v1/admin/session', '/api/v1/admin/command-centre', '/api/v1/admin/operations/health', '/api/v1/admin/staging-personas']) {
      const res = await request(app).get(path).set(p.auth);
      expect([401, 403]).toContain(res.status);
    }
  });

  test('no projection failures', async () => {
    expect((await sql('SELECT * FROM projection_failures')).rows).toEqual([]);
  });
});
