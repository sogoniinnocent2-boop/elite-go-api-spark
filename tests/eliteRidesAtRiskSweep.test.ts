/**
 * markUnconfirmedJourneysAtRisk — bounded, resumable, idempotent sweep (emulator).
 * Uses a SYNTHETIC clock (options.now) far in the future so only this suite's journeys are in each window and
 * results can be asserted exactly even on a shared, polluted emulator.
 */
import { db } from '../src/config/firebase';
import {
  AT_RISK_CURSOR_DOC,
  ELITE_RIDES_CONFIG,
  markUnconfirmedJourneysAtRisk,
} from '../src/services/driverJourneyService';

const hasEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;
const maybe = hasEmulator ? describe : describe.skip;

const RUN = `sweep${Date.now().toString(36)}`;
const DAY = 24 * 60 * 60 * 1000;
const TEN_HOURS = 10 * 60 * 60 * 1000;
const MIN = 60 * 1000;
let testNo = 0;

/**
 * A fresh, isolated synthetic "now" per test (windows never overlap), AND per RUN: each run picks a random
 * 30-day slot so journeys left unmarked by earlier runs on a shared emulator (non-due / truncated / crash tests)
 * can never fall inside this run's windows.
 */
const RUN_SLOT_DAYS = 700 + Math.floor(Math.random() * 100000) * 30;
function clock() {
  testNo += 1;
  return Date.now() + RUN_SLOT_DAYS * DAY + testNo * TEN_HOURS;
}

type Seeded = { ids: string[]; passengers: string[]; drivers: string[] };

async function seed(
  now: number,
  count: number,
  opts: { withBooking?: boolean; status?: string; offsetMin?: number; tag?: string } = {}
): Promise<Seeded> {
  const ids: string[] = [];
  const passengers: string[] = [];
  const drivers: string[] = [];
  const tag = opts.tag ?? `t${testNo}`;
  for (let start = 0; start < count; start += 150) {
    const batch = db.batch();
    for (let i = start; i < Math.min(count, start + 150); i += 1) {
      const id = `${RUN}-${tag}-j${String(i).padStart(4, '0')}`;
      const driver = `${RUN}-${tag}-drv${i}`;
      const pax = `${RUN}-${tag}-pax${i}`;
      ids.push(id);
      drivers.push(driver);
      passengers.push(pax);
      batch.set(db.collection('driver_journeys').doc(id), {
        driverUid: driver,
        status: opts.status ?? 'BOOKING_OPEN',
        departureAt: now + (opts.offsetMin ?? 20) * MIN + i * 1000,
        bookingReference: `EG-J-${id}`,
        totalSeats: 3,
        seatsAvailable: 2,
        atRisk: false,
        createdAt: now,
      });
      if (opts.withBooking) {
        batch.set(db.collection('journey_bookings').doc(`${id}-b1`), {
          journeyId: id,
          passengerUid: pax,
          driverUid: driver,
          status: 'ACCEPTED',
          bookingReference: `EG-B-${id}`,
          seatsRequested: 1,
          createdAt: now,
        });
        batch.set(db.collection('journey_bookings').doc(`${id}-b2`), {
          journeyId: id,
          passengerUid: `${pax}-held`,
          driverUid: driver,
          status: 'SEAT_HELD',
          bookingReference: `EG-H-${id}`,
          seatsRequested: 1,
          createdAt: now,
        });
      }
    }
    await batch.commit();
  }
  return { ids, passengers, drivers };
}

async function atRiskCount(ids: string[]) {
  const snaps = await db.getAll(...ids.map((id) => db.collection('driver_journeys').doc(id)));
  return snaps.filter((s) => s.data()?.atRisk === true).length;
}

async function notifCount(uid: string) {
  return (await db.collection('user_notifications').doc(uid).collection('items').get()).size;
}

async function clearCursor() {
  await db.doc(AT_RISK_CURSOR_DOC).delete();
}

maybe('markUnconfirmedJourneysAtRisk sweep', () => {
  beforeEach(clearCursor);
  afterAll(clearCursor);

  it('1 journey: marked, driver notified once', async () => {
    const now = clock();
    const s = await seed(now, 1);
    const r = await markUnconfirmedJourneysAtRisk(40, { now });
    expect(r).toMatchObject({ journeysMarked: 1, scanned: 1, pages: 1, truncated: false, failed: 0 });
    expect(await atRiskCount(s.ids)).toBe(1);
    expect(await notifCount(s.drivers[0])).toBe(1);
  });

  it('40 journeys (exactly one full page): all marked', async () => {
    const now = clock();
    const s = await seed(now, 40);
    const r = await markUnconfirmedJourneysAtRisk(40, { now });
    expect(r.journeysMarked).toBe(40);
    expect(r.truncated).toBe(false);
    expect(await atRiskCount(s.ids)).toBe(40);
  });

  it('41 journeys: the 41st is NOT skipped (previously stranded behind the limit)', async () => {
    const now = clock();
    const s = await seed(now, 41);
    const r = await markUnconfirmedJourneysAtRisk(40, { now });
    expect(r.journeysMarked).toBe(41);
    expect(r.pages).toBeGreaterThanOrEqual(2);
    expect(await atRiskCount(s.ids)).toBe(41);
    expect((await db.collection('driver_journeys').doc(s.ids[40]).get()).data()!.atRisk).toBe(true);
  });

  it('100 journeys with accepted bookings: every journey and booking handled exactly once', async () => {
    const now = clock();
    const s = await seed(now, 100, { withBooking: true });
    const r = await markUnconfirmedJourneysAtRisk(40, { now });
    expect(r).toMatchObject({ journeysMarked: 100, bookingsMarked: 100, truncated: false, failed: 0 });
    expect(await atRiskCount(s.ids)).toBe(100);
    const b = (await db.collection('journey_bookings').doc(`${s.ids[99]}-b1`).get()).data()!;
    expect(b).toMatchObject({ status: 'AT_RISK', atRiskFrom: 'ACCEPTED' });
    // pending holds are never mutated by the sweep
    const held = (await db.collection('journey_bookings').doc(`${s.ids[99]}-b2`).get()).data()!;
    expect(held.status).toBe('SEAT_HELD');
    expect(await notifCount(s.passengers[99])).toBe(1);
    expect(await notifCount(s.passengers[0])).toBe(1);
  }, 60_000);

  it('multiple small batches (pageSize 7 over 50) cover everything in a bounded number of reads', async () => {
    const now = clock();
    const s = await seed(now, 50);
    const r = await markUnconfirmedJourneysAtRisk(7, { now });
    expect(r.journeysMarked).toBe(50);
    expect(r.pages).toBe(8); // 7 full pages + 1 partial
    expect(r.scanned).toBe(50);
    expect(await atRiskCount(s.ids)).toBe(50);
  });

  it('the page budget bounds reads: maxPages=1 stops, reports truncated and persists a cursor', async () => {
    const now = clock();
    const s = await seed(now, 30);
    const r = await markUnconfirmedJourneysAtRisk(10, { now, maxPages: 1 });
    expect(r).toMatchObject({ pages: 1, truncated: true, journeysMarked: 10 });
    expect(await atRiskCount(s.ids)).toBe(10);
    const cursor = (await db.doc(AT_RISK_CURSOR_DOC).get()).data()!;
    expect(cursor.id).toBe(s.ids[9]);
  });

  it('interrupted by budget, then resumed: no journey skipped, none marked or notified twice', async () => {
    const now = clock();
    const s = await seed(now, 23, { withBooking: true });
    const first = await markUnconfirmedJourneysAtRisk(5, { now, maxPages: 2 });
    expect(first).toMatchObject({ truncated: true, journeysMarked: 10 });
    expect(await atRiskCount(s.ids)).toBe(10);
    const second = await markUnconfirmedJourneysAtRisk(5, { now });
    expect(second.truncated).toBe(false);
    expect(first.journeysMarked + second.journeysMarked).toBe(23);
    expect(first.bookingsMarked + second.bookingsMarked).toBe(23);
    expect(await atRiskCount(s.ids)).toBe(23);
    expect((await db.doc(AT_RISK_CURSOR_DOC).get()).exists).toBe(false);
    for (const uid of [...s.drivers, ...s.passengers]) expect(await notifCount(uid)).toBe(1);
  }, 60_000);

  it('process crash mid-run: recovery completes the rest with no duplicate notifications', async () => {
    const now = clock();
    const s = await seed(now, 20, { withBooking: true });
    await expect(
      markUnconfirmedJourneysAtRisk(5, {
        now,
        hooks: {
          afterPage: (page) => {
            if (page === 2) throw new Error('SIMULATED_PROCESS_CRASH');
          },
        },
      })
    ).rejects.toThrow('SIMULATED_PROCESS_CRASH');
    const partial = await atRiskCount(s.ids);
    expect(partial).toBeGreaterThanOrEqual(10);
    expect(partial).toBeLessThan(20);
    const recovered = await markUnconfirmedJourneysAtRisk(5, { now });
    expect(recovered.truncated).toBe(false);
    expect(await atRiskCount(s.ids)).toBe(20);
    for (const uid of [...s.drivers, ...s.passengers]) expect(await notifCount(uid)).toBe(1);
  }, 60_000);

  it('a crash in the middle of a journey leaves it either fully applied or untouched (transactional)', async () => {
    const now = clock();
    const s = await seed(now, 6, { withBooking: true });
    await expect(
      markUnconfirmedJourneysAtRisk(3, {
        now,
        hooks: {
          beforeJourney: (id) => {
            if (id === s.ids[4]) throw new Error('SIMULATED_CRASH_BEFORE_JOURNEY');
          },
        },
      })
    ).rejects.toThrow('SIMULATED_CRASH_BEFORE_JOURNEY');
    const j = (await db.collection('driver_journeys').doc(s.ids[4]).get()).data()!;
    const b = (await db.collection('journey_bookings').doc(`${s.ids[4]}-b1`).get()).data()!;
    expect(j.atRisk).toBe(false);
    expect(b.status).toBe('ACCEPTED');
    const r = await markUnconfirmedJourneysAtRisk(3, { now });
    expect(await atRiskCount(s.ids)).toBe(6);
    expect(r.failed).toBe(0);
  });

  it('concurrent workers: 3 sweeps at once mark and notify each journey/booking exactly once', async () => {
    const now = clock();
    const s = await seed(now, 30, { withBooking: true });
    const runs = await Promise.all([
      markUnconfirmedJourneysAtRisk(8, { now, resume: false }),
      markUnconfirmedJourneysAtRisk(8, { now, resume: false }),
      markUnconfirmedJourneysAtRisk(8, { now, resume: false }),
    ]);
    expect(runs.reduce((n, r) => n + r.journeysMarked, 0)).toBe(30);
    expect(runs.reduce((n, r) => n + r.bookingsMarked, 0)).toBe(30);
    expect(runs.every((r) => r.failed === 0)).toBe(true);
    expect(await atRiskCount(s.ids)).toBe(30);
    for (const uid of [...s.drivers, ...s.passengers]) expect(await notifCount(uid)).toBe(1);
  }, 60_000);

  it('repeated execution is idempotent', async () => {
    const now = clock();
    const s = await seed(now, 12, { withBooking: true });
    const a = await markUnconfirmedJourneysAtRisk(5, { now });
    const b = await markUnconfirmedJourneysAtRisk(5, { now });
    const c = await markUnconfirmedJourneysAtRisk(5, { now });
    expect(a.journeysMarked).toBe(12);
    expect([b.journeysMarked, b.bookingsMarked, c.journeysMarked, c.bookingsMarked]).toEqual([0, 0, 0, 0]);
    for (const uid of [...s.drivers, ...s.passengers]) expect(await notifCount(uid)).toBe(1);
  });

  it('a journey that becomes due BEHIND a saved cursor is still picked up (wrap-around)', async () => {
    const now = clock();
    const s = await seed(now, 12, { offsetMin: 60, tag: 'late' });
    const first = await markUnconfirmedJourneysAtRisk(4, { now, maxPages: 1 });
    expect(first.truncated).toBe(true);
    // a journey published later with an EARLIER departure (inside the window, behind the cursor)
    const early = await seed(now, 1, { offsetMin: 5, tag: 'early' });
    const second = await markUnconfirmedJourneysAtRisk(4, { now });
    expect(second.truncated).toBe(false);
    expect(await atRiskCount([...s.ids, ...early.ids])).toBe(13);
  });

  it('RESOURCE_EXHAUSTED: stops at once, never retries, keeps a resume cursor', async () => {
    const now = clock();
    const s = await seed(now, 12);
    let calls = 0;
    const r = await markUnconfirmedJourneysAtRisk(4, {
      now,
      hooks: {
        afterPage: () => {
          calls += 1;
          throw Object.assign(new Error('8 RESOURCE_EXHAUSTED: quota'), { code: 8 });
        },
      },
    });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ aborted: 'RESOURCE_EXHAUSTED', truncated: true });
    expect((await db.doc(AT_RISK_CURSOR_DOC).get()).exists).toBe(true);
    const next = await markUnconfirmedJourneysAtRisk(4, { now });
    expect(next.aborted).toBeUndefined();
    expect(await atRiskCount(s.ids)).toBe(12);
  });

  it('leaves non-due journeys alone: reconfirmed, not open, outside the window', async () => {
    const now = clock();
    const open = await seed(now, 2, { tag: 'open' });
    const cancelled = await seed(now, 2, { tag: 'cancelled', status: 'CANCELLED' });
    const later = await seed(now, 2, { tag: 'later', offsetMin: 3 * 60 });
    await db.collection('driver_journeys').doc(open.ids[1]).update({ reconfirmedAt: now - 1 });
    const r = await markUnconfirmedJourneysAtRisk(40, { now });
    expect(r.journeysMarked).toBe(1);
    expect(await atRiskCount(open.ids)).toBe(1);
    expect(await atRiskCount(cancelled.ids)).toBe(0);
    expect(await atRiskCount(later.ids)).toBe(0);
    expect(ELITE_RIDES_CONFIG.reconfirmLeadMs).toBe(2 * 60 * 60 * 1000);
  });
});
