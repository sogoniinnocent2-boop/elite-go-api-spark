/**
 * UPDATE 7 — large-dataset proof for the automated statement run.
 *
 *  1. More than 500 approved drivers: EVERY one of them receives a weekly statement (a fixed driver cap would
 *     silently leave the later ones without).
 *  2. A busy driver with 650 ledger rows inside the period (plus rows before and after the period): the statement
 *     reports ALL 650 trips. The old read took the newest 500 rows of all time, so rows after the period
 *     crowded the period out and the statement under-reported.
 *  3. Running the tick again does not create duplicate statements.
 *  4. getDriverStatements(type) returns the requested type even when many newer statements of another type exist.
 *
 * Real Firestore emulator, real PDF generation, synthetic data only. Uses a Johannesburg Thursday so the weekly branch runs.
 */
import { db } from '../src/config/firebase';
import { getDriverStatements, runAutomatedStatementsTick } from '../src/services/statementService';
import { collectAll } from '../src/services/firestoreScan';

jest.setTimeout(900_000);

const RUN = `u7s${Date.now().toString(36)}`;
const DRIVER_COUNT = 620;
const BUSY = `${RUN}-busy`;
const THURSDAY_NOW = Date.parse('2026-12-10T10:00:00Z'); // Thursday 12:00 SAST
const OFFSET = 2 * 3600_000;
const todayMidnight = (() => {
  const j = new Date(THURSDAY_NOW + OFFSET);
  return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - OFFSET;
})();
const WEEK_START = todayMidnight - 7 * 86_400_000;
const WEEK_END = todayMidnight;

const driverId = (i: number) => `${RUN}-d${String(i).padStart(4, '0')}`;

async function writeInBatches(items: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }>) {
  for (let i = 0; i < items.length; i += 400) {
    const batch = db.batch();
    items.slice(i, i + 400).forEach((it) => batch.set(it.ref, it.data));
    await batch.commit();
  }
}

const tx = (uid: string, n: number, createdAt: number, type = 'TRIP_EARNING', amountCents = 1000) => ({
  transactionId: `${uid}-tx${n}`,
  driverUid: uid,
  type,
  amountCents,
  currency: 'ZAR',
  tripId: type === 'TRIP_EARNING' ? `${uid}-trip${n}` : null,
  withdrawalId: null,
  relatedTransactionId: null,
  description: 'synthetic test row',
  status: 'CONFIRMED',
  paymentMethod: 'CASH',
  idempotencyKey: `${uid}-tx${n}`,
  createdAt,
  confirmedAt: createdAt,
  auditRef: `TEST-${n}`,
});

describe('statement run over a large dataset', () => {
  let firstRun: Awaited<ReturnType<typeof runAutomatedStatementsTick>>;

  beforeAll(async () => {
    const users: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }> = [];
    for (let i = 0; i < DRIVER_COUNT; i++) {
      const uid = driverId(i);
      users.push({
        ref: db.collection('users').doc(uid),
        data: { role: 'DRIVER', verificationStatus: 'APPROVED', fullName: `Synthetic Driver ${i}`, status: 'ACTIVE' },
      });
    }
    users.push({ ref: db.collection('users').doc(BUSY), data: { role: 'DRIVER', verificationStatus: 'APPROVED', fullName: 'Synthetic Busy Driver', status: 'ACTIVE' } });
    await writeInBatches(users);

    const rows: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }> = [];
    const add = (uid: string, n: number, at: number, type?: string, amt?: number) => {
      const t = tx(uid, n, at, type, amt);
      rows.push({ ref: db.collection('driverTransactions').doc(t.transactionId), data: t });
    };
    // 650 inside the period, 100 before it, 100 AFTER it (these would crowd out a "newest 500" read).
    for (let n = 0; n < 650; n++) add(BUSY, n, WEEK_START + 1000 + n * 60_000);
    for (let n = 0; n < 100; n++) add(BUSY, 1000 + n, WEEK_START - 86_400_000 + n * 1000);
    for (let n = 0; n < 100; n++) add(BUSY, 2000 + n, WEEK_END + 60_000 + n * 1000);
    // A normal driver with a few rows so figures are non-trivial.
    for (let i = 0; i < 20; i++) for (let n = 0; n < 3; n++) add(driverId(i), n, WEEK_START + 5000 + n * 1000);
    await writeInBatches(rows);

    firstRun = await runAutomatedStatementsTick(THURSDAY_NOW);
  });

  afterAll(async () => {
    const del = async (q: FirebaseFirestore.Query) => {
      const docs = await collectAll(q, { label: 'u7-statement-test-cleanup', ceiling: 100000 });
      for (let i = 0; i < docs.length; i += 400) {
        const b = db.batch();
        docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
        await b.commit();
      }
    };
    const uids = [BUSY, ...Array.from({ length: DRIVER_COUNT }, (_, i) => driverId(i))];
    for (let i = 0; i < uids.length; i += 30) {
      const slice = uids.slice(i, i + 30);
      await del(db.collection('driverStatements').where('driverUid', 'in', slice));
      await del(db.collection('driverTransactions').where('driverUid', 'in', slice));
    }
    for (let i = 0; i < uids.length; i += 400) {
      const b = db.batch();
      uids.slice(i, i + 400).forEach((u) => b.delete(db.collection('users').doc(u)));
      await b.commit();
    }
  });

  it('checks every approved driver (more than 500) and fails none', () => {
    expect(DRIVER_COUNT + 1).toBeGreaterThan(500);
    expect(firstRun.driversChecked).toBeGreaterThanOrEqual(DRIVER_COUNT + 1);
    expect(firstRun.weeklyGenerated).toBeGreaterThanOrEqual(DRIVER_COUNT + 1);
    expect(firstRun.failed).toBe(0);
  });

  it('every one of the >500 drivers has exactly one weekly statement for the period', async () => {
    const all = await collectAll(
      db.collection('driverStatements').where('type', '==', 'WEEKLY').where('periodStart', '==', WEEK_START),
      { label: 'u7-weekly-statements', ceiling: 100000 }
    );
    const mine = all.filter((d) => String(d.data().driverUid).startsWith(RUN));
    const perDriver = new Map<string, number>();
    mine.forEach((d) => perDriver.set(d.data().driverUid, (perDriver.get(d.data().driverUid) || 0) + 1));
    expect(perDriver.size).toBe(DRIVER_COUNT + 1);
    expect([...perDriver.values()].every((c) => c === 1)).toBe(true);
    // The very last drivers (by document id) are the ones a cap would have dropped.
    expect(perDriver.has(driverId(DRIVER_COUNT - 1))).toBe(true);
    expect(perDriver.has(driverId(DRIVER_COUNT - 2))).toBe(true);
  });

  it('busy driver: statement counts ALL 650 in-period trips (not the newest 500 rows of all time)', async () => {
    const stmts = await getDriverStatements(BUSY, 'WEEKLY');
    expect(stmts).toHaveLength(1);
    expect(stmts[0].tripCount).toBe(650);
    expect(stmts[0].grossEarningsCents).toBe(650 * 1000);
  });

  it('an ordinary driver statement carries exactly its own three trips', async () => {
    const stmts = await getDriverStatements(driverId(0), 'WEEKLY');
    expect(stmts[0].tripCount).toBe(3);
    expect(stmts[0].grossEarningsCents).toBe(3000);
  });

  it('a second tick creates no duplicate statements', async () => {
    const second = await runAutomatedStatementsTick(THURSDAY_NOW);
    expect(second.failed).toBe(0);
    const all = await collectAll(
      db.collection('driverStatements').where('type', '==', 'WEEKLY').where('periodStart', '==', WEEK_START),
      { label: 'u7-weekly-statements-2', ceiling: 100000 }
    );
    const mine = all.filter((d) => String(d.data().driverUid).startsWith(RUN));
    expect(mine).toHaveLength(DRIVER_COUNT + 1);
    expect(mine.every((d) => !d.data().supersededBy)).toBe(true);
  });

  it('type filter is applied before the page limit (MONTHLY found behind many newer WEEKLY)', async () => {
    const uid = `${RUN}-typed`;
    const rows: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }> = [];
    for (let i = 0; i < 70; i++) {
      const id = `${uid}-w${i}`;
      rows.push({ ref: db.collection('driverStatements').doc(id), data: { statementId: id, driverUid: uid, type: 'WEEKLY', periodStart: 2_000_000 + i, supersededBy: null } });
    }
    rows.push({ ref: db.collection('driverStatements').doc(`${uid}-m`), data: { statementId: `${uid}-m`, driverUid: uid, type: 'MONTHLY', periodStart: 100, supersededBy: null } });
    await writeInBatches(rows);
    try {
      const monthly = await getDriverStatements(uid, 'MONTHLY', 20);
      expect(monthly).toHaveLength(1);
      expect(monthly[0].statementId).toBe(`${uid}-m`);
      const weekly = await getDriverStatements(uid, 'WEEKLY', 20);
      expect(weekly).toHaveLength(20);
      expect(weekly[0].periodStart).toBeGreaterThan(weekly[19].periodStart);
    } finally {
      for (const r of rows) await r.ref.delete();
    }
  });
});
