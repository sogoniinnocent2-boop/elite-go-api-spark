/**
 * Mission 8 defect: `GET /trips/share` was registered AFTER `GET /trips/:tripId`, so Express handled "share" as a trip id
 * and the passenger's share list (used by the Android TripSharingRepository) was unreachable.
 * Regression test: the share list is served by its own handler, scoped to the caller only.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';

jest.setTimeout(60_000);

const run = `tsl${Date.now().toString(36)}`;
const A = `${run}-a`;
const B = `${run}-b`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const refs: FirebaseFirestore.DocumentReference[] = [];

beforeAll(async () => {
  const mk = async (id: string, passengerUid: string, tripId: string) => {
    const ref = db.collection('trip_shares').doc(id);
    await ref.set({ shareId: id, passengerUid, tripId, contactName: 'Synthetic Contact', expiresAt: Date.now() + 3_600_000, revoked: false });
    refs.push(ref);
  };
  await mk(`${run}-s1`, A, `${run}-trip1`);
  await mk(`${run}-s2`, A, `${run}-trip2`);
  await mk(`${run}-s3`, B, `${run}-trip3`);
});
afterAll(async () => {
  await Promise.all(refs.map((r) => r.delete()));
});

describe('GET /trips/share', () => {
  it('is served by the share-list handler, not the trip lookup', async () => {
    const r = await request(app).get('/api/v1/trips/share').set(auth(A));
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.shares)).toBe(true);
    expect(r.body.shares.map((s: any) => s.shareId).sort()).toEqual([`${run}-s1`, `${run}-s2`]);
  });

  it("never returns another passenger's shares", async () => {
    const r = await request(app).get('/api/v1/trips/share').set(auth(B));
    expect(r.status).toBe(200);
    expect(r.body.shares.map((s: any) => s.shareId)).toEqual([`${run}-s3`]);
  });

  it('filters by trip and requires authentication', async () => {
    const r = await request(app).get('/api/v1/trips/share').query({ tripId: `${run}-trip2` }).set(auth(A));
    expect(r.body.shares.map((s: any) => s.shareId)).toEqual([`${run}-s2`]);
    expect((await request(app).get('/api/v1/trips/share')).status).toBe(401);
  });

  it('a real trip id still resolves through the trip lookup (no regression)', async () => {
    const r = await request(app).get(`/api/v1/trips/${run}-no-such-trip`).set(auth(A));
    expect([403, 404]).toContain(r.status);
  });
});
