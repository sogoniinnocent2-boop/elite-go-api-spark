/**
 * UPDATE 7 §3 follow-up: queues a reviewer works from must not silently stop at an arbitrary number.
 *  - the pending driver document review queue returned only the first 50 rows;
 *  - the document file preview is audited and scoped (covered in adminDocumentFile.test.ts).
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';

jest.setTimeout(120_000);

const run = `ls3${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const OPS = `${run}-ops`;
const N = 64;
const ids = Array.from({ length: N }, (_, i) => `${run}-d${i}`);

beforeAll(async () => {
  await db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
  for (let i = 0; i < ids.length; i += 20) {
    await Promise.all(
      ids.slice(i, i + 20).map((id) =>
        db.collection('users').doc(id).set({
          role: 'DRIVER',
          fullName: `Synthetic ${id}`,
          documentReview: { overallStatus: 'PENDING_REVIEW', licence: { status: 'PENDING_REVIEW', storagePath: `driver_documents/${id}/l.png` } },
        }),
      ),
    );
  }
});

afterAll(async () => {
  await db.collection('admin_users').doc(OPS).delete();
  await Promise.all(ids.map((id) => db.collection('users').doc(id).delete()));
});

describe('pending driver document reviews are complete', () => {
  it(`returns all ${N} pending drivers (was cut at 50) and never sends a storage path`, async () => {
    const r = await request(app).get('/api/v1/driver/admin/document-reviews').set(auth(OPS));
    expect(r.status).toBe(200);
    const mine = (r.body.reviews as Array<{ driverUid: string }>).filter((x) => x.driverUid.startsWith(run));
    expect(mine).toHaveLength(N);
    expect(JSON.stringify(r.body)).not.toContain('driver_documents/');
  });
});
