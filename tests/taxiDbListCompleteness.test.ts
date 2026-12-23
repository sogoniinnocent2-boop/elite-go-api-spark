/**
 * TaxiDb.list must never hand a caller a silently truncated page.
 * Runs against the real Firestore adapter on the emulator with more than 300 (and more than one 500-row page of) records.
 */
import { createFirestoreTaxiDb } from '../src/taxi/firestoreDb';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { COL } from '../src/taxi/engine';
import { db as firestore } from '../src/config/firebase';

const run = `lc${Date.now().toString(36)}`;
const col = `taxi_listcheck_${run}`;

async function seed(n: number, make: (i: number) => { id: string; data: Record<string, any> }) {
  let batch = firestore.batch();
  let pending = 0;
  for (let i = 0; i < n; i++) {
    const { id, data } = make(i);
    batch.set(firestore.collection(col).doc(id), data);
    if (++pending === 400) {
      await batch.commit();
      batch = firestore.batch();
      pending = 0;
    }
  }
  if (pending) await batch.commit();
}

describe('TaxiDb.list completeness (Firestore adapter, emulator)', () => {
  const fdb = createFirestoreTaxiDb();

  beforeAll(async () => {
    // 1,200 rows: three pages of 500. The one we look for sorts LAST by id, after every filler row.
    await seed(1200, (i) => ({
      id: `a${String(i).padStart(5, '0')}`,
      data: { owner: i === 1199 ? 'needle-owner' : `other-${i % 7}`, kind: i % 2 ? 'ODD' : 'EVEN', n: i },
    }));
  }, 120000);

  afterAll(async () => {
    const snap = await firestore.collection(col).get();
    let batch = firestore.batch();
    let n = 0;
    for (const d of snap.docs) {
      batch.delete(d.ref);
      if (++n % 400 === 0) {
        await batch.commit();
        batch = firestore.batch();
      }
    }
    await batch.commit();
  }, 120000);

  it('an unfiltered list returns every row, not the first 300 or the first page', async () => {
    const rows = await fdb.list(col);
    expect(rows).toHaveLength(1200);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1200);
  });

  it('finds a matching record that sorts after the first 300 (and after the first 1,000)', async () => {
    const all = await fdb.list(col);
    expect(all.find((r) => r.data.owner === 'needle-owner')).toBeDefined();
    const scoped = await fdb.list(col, { field: 'owner', value: 'needle-owner' });
    expect(scoped).toHaveLength(1);
    expect(scoped[0].data.n).toBe(1199);
  });

  it('supports several equality conditions at once', async () => {
    const rows = await fdb.list(col, [{ field: 'owner', value: 'other-3' }, { field: 'kind', value: 'ODD' }]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.data.owner === 'other-3' && r.data.kind === 'ODD')).toBe(true);
  });

  it('empty results, an undefined condition value and pagination boundaries behave', async () => {
    expect(await fdb.list(col, { field: 'owner', value: 'nobody' })).toEqual([]);
    expect(await fdb.list(col, { field: 'owner', value: undefined })).toEqual([]);
    // Exactly one full page (500) must not stop early or loop forever.
    const exact = `${col}_exact`;
    let batch = firestore.batch();
    for (let i = 0; i < 500; i++) batch.set(firestore.collection(exact).doc(`e${String(i).padStart(4, '0')}`), { i });
    await batch.commit();
    expect(await fdb.list(exact)).toHaveLength(500);
    const snap = await firestore.collection(exact).get();
    batch = firestore.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }, 60000);

  it('returns a stable, repeatable order (cursor by document id) and tolerates insertions between calls', async () => {
    const first = (await fdb.list(col)).map((r) => r.id);
    await firestore.collection(col).doc('a99999').set({ owner: 'late', kind: 'EVEN', n: 99999 });
    const second = (await fdb.list(col)).map((r) => r.id);
    expect(second).toHaveLength(first.length + 1);
    expect(second.slice(0, first.length)).toEqual(first);
    const sorted = [...second].sort();
    expect(second).toEqual(sorted);
  }, 60000);
});

describe('memory db mirrors the where semantics', () => {
  it('filters by one or several conditions and treats undefined as no match', async () => {
    const m = createMemoryDb();
    await m.set('c', '1', { a: 1, b: 'x' });
    await m.set('c', '2', { a: 1, b: 'y' });
    await m.set('c', '3', { a: 2, b: 'x' });
    expect((await m.list('c', { field: 'a', value: 1 })).map((r) => r.id).sort()).toEqual(['1', '2']);
    expect((await m.list('c', [{ field: 'a', value: 1 }, { field: 'b', value: 'x' }])).map((r) => r.id)).toEqual(['1']);
    expect(await m.list('c', { field: 'a', value: undefined })).toEqual([]);
  });
});

describe('Taxi duplicate-plate detection with >300 vehicles already stored', () => {
  it('still returns the existing vehicle for the same owner and plate (real Firestore adapter)', async () => {
    const fdb = createFirestoreTaxiDb();
    // 350 vehicles of other owners whose ids sort before anything a real registration could create.
    const filler = firestore.batch();
    const fillerIds: string[] = [];
    for (let i = 0; i < 350; i++) {
      const id = `0000-${run}-${String(i).padStart(3, '0')}`;
      fillerIds.push(id);
      filler.set(firestore.collection(COL.vehicles).doc(id), {
        vehicleId: id,
        ownerUid: `filler-${run}-${i}`,
        registration: `ZZ${String(i).padStart(4, '0')}GP`,
        operatingStatus: 'ACTIVE',
      });
    }
    await filler.commit();
    try {
      const owner = `owner-${run}`;
      await fdb.set(COL.operators, owner, { uid: owner, ownerUid: owner, accountStatus: 'ACTIVE' });
      await fdb.set(COL.operators, `other-${run}`, { uid: `other-${run}`, ownerUid: `other-${run}`, accountStatus: 'ACTIVE' });
      const body = { registration: `LC${run.slice(-4).toUpperCase()}GP`, make: 'Toyota', model: 'Quantum', year: '2018', capacity: 15 };
      const first = await taxi.addVehicle(fdb, owner, body, { minDriverYear: 2006, minTaxiYear: 2010 });
      const second = await taxi.addVehicle(fdb, owner, body, { minDriverYear: 2006, minTaxiYear: 2010 });
      expect(second.vehicleId).toBe(first.vehicleId);
      expect(second.replayed).toBe(true);
      // A different owner may register the same plate independently (ownership isolation is by owner).
      const other = await taxi.addVehicle(fdb, `other-${run}`, body, { minDriverYear: 2006, minTaxiYear: 2010 });
      expect(other.ownerUid).toBe(`other-${run}`);
      await firestore.collection(COL.vehicles).doc(first.vehicleId).delete();
      await firestore.collection(COL.vehicles).doc(other.vehicleId).delete();
      await firestore.collection(COL.operators).doc(owner).delete();
      await firestore.collection(COL.operators).doc(`other-${run}`).delete();
    } finally {
      const cleanup = firestore.batch();
      fillerIds.forEach((id) => cleanup.delete(firestore.collection(COL.vehicles).doc(id)));
      await cleanup.commit();
    }
  }, 120000);
});
