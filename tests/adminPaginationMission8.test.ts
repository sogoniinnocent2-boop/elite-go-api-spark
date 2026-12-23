/**
 * MISSION 8 — the 30 `.limit()` sites that used to silently truncate Admin lists, counts and scans.
 * Every case seeds MORE records than the old hard limit and proves the new code reaches all of them.
 * Synthetic data only, unique per run, cleaned up at the end. Emulator Firestore.
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { CursorError, decodeCursor, encodeCursor, parsePageRequest, readPage } from '../src/services/adminPagination';
import {
  adminListDisputes,
  adminListFounderMessages,
  adminListReservations,
  founderInboxMetrics,
} from '../src/services/driverExcellenceService';
import { adminListInspections } from '../src/services/driverExperienceService';
import { adminIntelligenceOverview, adminListSafetyCheckIns } from '../src/services/driverIntelligenceService';
import { adminListSupportCases } from '../src/services/driverPortalService';
import { adminListAssistanceApplications } from '../src/services/growth/driverCareService';
import { adminDriverClubDistribution } from '../src/services/eliteDriverClubService';
import { getDailyChallengeNotificationAdminReport } from '../src/services/elitePlay/dailyChallengeNotificationService';
import { adminEliteSendOverview } from '../src/services/eliteSendService';
import { collectFraudInputs } from '../src/services/fraudSignalService';

jest.setTimeout(240_000);

const run = `pg8${Date.now().toString(36)}`;
const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
const OPS = `${run}-ops`;
const created: Array<FirebaseFirestore.DocumentReference> = [];

async function seed(col: string, count: number, make: (i: number) => Record<string, unknown>, idOf?: (i: number) => string) {
  let batch = db.batch();
  let n = 0;
  for (let i = 0; i < count; i++) {
    const ref = db.collection(col).doc(idOf ? idOf(i) : `${run}-${String(i).padStart(5, '0')}`);
    batch.set(ref, make(i));
    created.push(ref);
    if (++n === 450) {
      await batch.commit();
      batch = db.batch();
      n = 0;
    }
  }
  if (n) await batch.commit();
}

async function walk<T>(first: (cursor: string | null) => Promise<{ rows: T[]; hasMore: boolean; nextCursor: string | null }>) {
  const all: T[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const p = await first(cursor);
    all.push(...p.rows);
    pages += 1;
    if (!p.hasMore) {
      expect(p.nextCursor).toBeNull();
      return { all, pages };
    }
    expect(p.nextCursor).toBeTruthy();
    cursor = p.nextCursor;
    if (pages > 200) throw new Error('pagination did not terminate');
  }
}

beforeAll(async () => {
  await db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
  created.push(db.collection('admin_users').doc(OPS));
});

afterAll(async () => {
  for (let i = 0; i < created.length; i += 400) {
    const batch = db.batch();
    created.slice(i, i + 400).forEach((r) => batch.delete(r));
    await batch.commit();
  }
});

describe('cursor helper (readPage) — boundary sizes', () => {
  const col = `pgtest_${run}`;
  beforeAll(async () => {
    // One separate set per boundary size (an equality filter selects it; range filters are not combinable with the id tie-break).
    for (const size of [1, 299, 300, 301, 500, 501, 1000]) {
      await seed(col, size, (i) => ({ n: i, set: size, tag: run }), (i) => `${run}-s${size}-${String(i).padStart(5, '0')}`);
    }
    await seed(col, 250, (i) => ({ n: i, set: 250, tag: run }), (i) => `${run}-s250-${String(i).padStart(5, '0')}`);
  });

  const sizes = [0, 1, 299, 300, 301, 500, 501, 1000];
  it.each(sizes)('returns exactly %i records, each once, by id order and by field order', async (size) => {
    for (const limit of [100, 300]) {
      const byId = await walk(async (cursor) => {
        const p = await readPage(db.collection(col).where('set', '==', size), { limit, cursor });
        return { rows: p.docs.map((d) => d.id), hasMore: p.hasMore, nextCursor: p.nextCursor };
      });
      expect(byId.all.length).toBe(size);
      expect(new Set(byId.all).size).toBe(size);
      expect(byId.pages).toBe(Math.max(1, Math.ceil(size / limit)));

      const byField = await walk(async (cursor) => {
        const p = await readPage(db.collection(col).where('set', '==', size), { limit, cursor }, { orderField: 'n', direction: 'desc' });
        return { rows: p.docs.map((d) => d.get('n') as number), hasMore: p.hasMore, nextCursor: p.nextCursor };
      });
      expect(byField.all.length).toBe(size);
      expect(byField.all).toEqual([...Array(size).keys()].reverse());
    }
  });

  it('hasMore is exact at the page boundary (300 records, page 300 => no extra page)', async () => {
    const p = await readPage(db.collection(col).where('set', '==', 300), { limit: 300, cursor: null });
    expect(p.docs.length).toBe(300);
    expect(p.hasMore).toBe(false);
    const q = await readPage(db.collection(col).where('set', '==', 301), { limit: 300, cursor: null });
    expect(q.hasMore).toBe(true);
  });

  it('a record deleted or edited between two pages neither breaks the cursor nor duplicates/skips a record', async () => {
    const base = () => db.collection(col).where('set', '==', 250);
    const first = await readPage(base(), { limit: 100, cursor: null }, { orderField: 'n', direction: 'asc' });
    const lastOfFirst = first.docs[first.docs.length - 1];
    await lastOfFirst.ref.delete(); // the cursor record itself disappears
    await db.collection(col).doc(first.docs[0].id).update({ tag: 'edited' }); // an earlier record is edited
    const second = await readPage(base(), { limit: 100, cursor: first.nextCursor }, { orderField: 'n', direction: 'asc' });
    const third = await readPage(base(), { limit: 100, cursor: second.nextCursor }, { orderField: 'n', direction: 'asc' });
    const seen = [...first.docs, ...second.docs, ...third.docs].map((d) => d.get('n') as number);
    expect(new Set(seen).size).toBe(seen.length); // no duplicates
    expect(seen).toEqual([...Array(250).keys()]); // none skipped (the deleted one was already delivered on page 1)
    await db.collection(col).doc(lastOfFirst.id).set({ n: lastOfFirst.get('n'), tag: run }); // restore for later tests
  });

  it('rejects malformed or foreign cursors instead of restarting from the top', async () => {
    await expect(readPage(db.collection(col), { limit: 10, cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(CursorError);
    await expect(
      readPage(db.collection(col), { limit: 10, cursor: encodeCursor({ o: null, i: 'x' }) }, { orderField: 'n' })
    ).rejects.toBeInstanceOf(CursorError);
    expect(() => decodeCursor(Buffer.from('{"i":1}').toString('base64url'))).toThrow(CursorError);
  });

  it('clamps the page size', () => {
    expect(parsePageRequest({ limit: '100000' }).limit).toBe(500);
    expect(parsePageRequest({ limit: '-4' }, { limit: 70 }).limit).toBe(70);
    expect(parsePageRequest({ limit: 'abc' }).limit).toBe(100);
    expect(parsePageRequest({ limit: '25', cursor: ' abc ' })).toEqual({ limit: 25, cursor: 'abc' });
  });
});

describe('Admin lists reach every record (old caps: disputes 100, reservations 50, inspections 100, ...)', () => {
  it('driver disputes (old cap 100) — complete across pages, no duplicates', async () => {
    await seed('driverDisputes', 130, (i) => ({ disputeId: `${run}-d${i}`, status: 'OPEN', createdAt: 1_700_000_000_000 + i, driverUid: `${run}-drv` }));
    const { all } = await walk(async (cursor) => adminListDisputes({ limit: 50, cursor }));
    const mine = all.filter((r: any) => String(r.disputeId).startsWith(`${run}-d`));
    expect(mine.length).toBe(130);
    expect(new Set(mine.map((r: any) => r.disputeId)).size).toBe(130);
  });

  it('vehicle inspections: the status filter is applied by the database, so matching rows beyond the first page are found', async () => {
    const status = `S_${run}`;
    await seed('vehicleInspections', 120, (i) => ({ inspectionId: `${run}-i${i}`, status: i < 3 ? status : 'PASSED', createdAt: 1_700_000_000_000 + i }));
    const filtered = await adminListInspections(status, { limit: 100, cursor: null });
    expect(filtered.rows.length).toBe(3);
    expect(filtered.hasMore).toBe(false);
    const { all } = await walk(async (cursor) => adminListInspections('PASSED', { limit: 40, cursor }));
    expect(all.filter((r: any) => String(r.inspectionId).startsWith(`${run}-i`)).length).toBe(117);
  });

  it('support cases (old cap 100) with a status filter', async () => {
    const status = `S_${run}`;
    await seed('support_cases', 130, (i) => ({ caseId: `${run}-c${i}`, status, updatedAt: 1_700_000_000_000 + i }));
    const { all } = await walk(async (cursor) => adminListSupportCases(status, { limit: 60, cursor }));
    expect(all.length).toBe(130);
  });

  it('emergency assistance applications (old cap 100)', async () => {
    const status = `S_${run}`;
    await seed('growthAssistanceApplications', 125, (i) => ({ applicationId: `${run}-a${i}`, status, createdAt: 1_700_000_000_000 + i }));
    const { all } = await walk(async (cursor) => adminListAssistanceApplications(status, { limit: 50, cursor }));
    expect(all.length).toBe(125);
  });

  it('safety check-ins (old cap 100)', async () => {
    await seed('driverSafetyCheckIns', 120, (i) => ({ checkInId: `${run}-s${i}`, driverUid: `${run}-drv`, status: 'ACTIVE' }));
    const { all } = await walk(async (cursor) => adminListSafetyCheckIns({ limit: 50, cursor }));
    expect(all.filter((r: any) => String(r.checkInId).startsWith(`${run}-s`)).length).toBe(120);
  });

  it('reservations (old cap 50)', async () => {
    await seed('trips', 60, (i) => ({ reservationStatus: 'RESERVED', reservedByUid: `${run}-r${i}`, status: 'REQUESTED' }));
    const { all } = await walk(async (cursor) => adminListReservations({ limit: 25, cursor }));
    expect(all.filter((r: any) => String(r.reservedByUid).startsWith(`${run}-r`)).length).toBe(60);
  });

  it('founder messages (old cap 150): paged listing, and a text search that looks at EVERY message', async () => {
    await seed('founderMessages', 160, (i) => ({
      messageId: `${run}-m${i}`,
      referenceNumber: i === 159 ? `NEEDLE-${run}` : `REF-${i}`,
      subject: 'Synthetic subject',
      driverUid: `${run}-drv`,
      status: 'OPEN',
      createdAt: 1_700_000_000_000 + i,
      updatedAt: 1_700_000_000_000 + i,
    }));
    const { all } = await walk(async (cursor) => adminListFounderMessages({ page: { limit: 70, cursor } }));
    expect(all.filter((r: any) => String(r.messageId).startsWith(`${run}-m`)).length).toBe(160);
    const search = await adminListFounderMessages({ q: `needle-${run}` });
    expect(search.rows.map((r: any) => r.messageId)).toEqual([`${run}-m159`]);
    expect(search.hasMore).toBe(false);
  });

  it('driver fuel purchases/fairness list over HTTP (old cap 100) respects the cursor and the role gate', async () => {
    await db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    const ids = new Set<string>();
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const res: any = await request(app)
        .get('/api/v1/driver/admin/fairness-disputes')
        .query({ limit: 60, ...(cursor ? { cursor } : {}) })
        .set(auth(OPS));
      expect(res.status).toBe(200);
      for (const d of res.body.disputes) ids.add(String(d.disputeId));
      if (!res.body.hasMore) break;
      cursor = res.body.nextCursor;
    }
    for (let i = 0; i < 130; i++) expect(ids.has(`${run}-d${i}`)).toBe(true);
    const bad = await request(app).get('/api/v1/driver/admin/fairness-disputes').query({ cursor: 'garbage' }).set(auth(OPS));
    expect(bad.status).toBe(400);
    const anon = await request(app).get('/api/v1/driver/admin/fairness-disputes');
    expect([401, 403]).toContain(anon.status);
  });
});

describe('aggregations count the WHOLE collection (old caps 50 / 200 / 500)', () => {
  it('founder inbox metrics: totals and per-status counts are exact beyond 200', async () => {
    const before = await founderInboxMetrics();
    await seed('founderMessages', 210, (i) => ({
      messageId: `${run}-fm${i}`,
      status: 'IN_PROGRESS',
      createdAt: 1_700_000_000_000,
      firstRepliedAt: 1_700_000_001_000,
      subject: 'x',
      driverUid: `${run}-drv`,
      updatedAt: 1,
    }), (i) => `${run}-fm${i}`);
    const after = await founderInboxMetrics();
    expect(after.total - before.total).toBe(210);
    expect(after.byStatus.IN_PROGRESS - before.byStatus.IN_PROGRESS).toBe(210);
    expect(after.avgFirstReplyMs).not.toBeNull();
  });

  it('driver intelligence overview counts every open dispute / active check-in (old cap 50)', async () => {
    const before = await adminIntelligenceOverview();
    await seed('driverDisputes', 60, (i) => ({ disputeId: `${run}-o${i}`, status: 'OPEN', createdAt: 1 }), (i) => `${run}-o${i}`);
    await seed('driverSafetyCheckIns', 60, (i) => ({ checkInId: `${run}-ac${i}`, status: 'ACTIVE' }), (i) => `${run}-ac${i}`);
    const after = await adminIntelligenceOverview();
    expect(after.openDisputes - before.openDisputes).toBe(60);
    expect(after.activeCheckIns - before.activeCheckIns).toBe(60);
  });

  it('driver club distribution counts every membership (old cap 200)', async () => {
    const before = await adminDriverClubDistribution();
    await seed('eliteDriverClubMemberships', 250, () => ({ level: 'PLATINUM' }), (i) => `${run}-club${i}`);
    const after = await adminDriverClubDistribution();
    expect(after.counts.PLATINUM - before.counts.PLATINUM).toBe(250);
    expect(after.sampled - before.sampled).toBe(250);
    expect(after.complete).toBe(true);
  });

  it('daily challenge notification report counts every delivery of the day (old cap 500)', async () => {
    const date = `2099-01-${String(Math.floor(Math.random() * 27) + 1).padStart(2, '0')}`;
    await seed('elitePlayDailyNotifDeliveries', 560, (i) => ({ date, status: i % 2 ? 'SENT' : 'SKIPPED' }), (i) => `${run}-n${i}`);
    const report = await getDailyChallengeNotificationAdminReport(date);
    expect(report.totalRecords).toBe(560);
    expect(report.byStatus).toEqual({ SENT: 280, SKIPPED: 280 });
  });

  it('Elite Send / Courier overview counts every delivery (old cap 200)', async () => {
    const before = await adminEliteSendOverview({ serviceLine: 'ALL' });
    await seed('elite_send_deliveries', 230, () => ({ status: 'DELIVERED', serviceLine: 'ELITE_SEND' }), (i) => `${run}-es${i}`);
    const after = await adminEliteSendOverview({ serviceLine: 'ALL' });
    expect(after.counts.completed - before.counts.completed).toBe(230);
    const sendOnly = await adminEliteSendOverview({ serviceLine: 'ELITE_SEND' });
    expect(sendOnly.counts.completed).toBeGreaterThanOrEqual(230);
  });

  it('fraud scan sees every OTP event in the window and every account (old cap 500)', async () => {
    const now = Date.now();
    await seed('auth_otp_events', 520, (i) => ({ type: 'OTP_ISSUED', uid: `${run}-u${i % 5}`, createdAt: now - 1000 - i }), (i) => `${run}-ev${i}`);
    await seed('users', 520, (i) => ({ role: 'PASSENGER', phone: `+2770${String(1000000 + i)}`, createdAt: now }), (i) => `${run}-acc${i}`);
    const inputs = await collectFraudInputs(now);
    expect(inputs.otpEvents.filter((e) => String(e.uid).startsWith(run)).length).toBe(520);
    expect(inputs.accounts.filter((a) => a.uid.startsWith(`${run}-acc`)).length).toBe(520);
  });
});

describe('Admin live board shows every driver and active trip (old caps 500 / 400)', () => {
  it('returns all seeded drivers and active trips with complete=true', async () => {
    await seed('users', 520, (i) => ({ role: 'DRIVER', fullName: `Synthetic ${i}`, isOnline: i % 2 === 0 }), (i) => `${run}-ld${i}`);
    await seed('trips', 410, () => ({ status: 'IN_PROGRESS', passengerUid: `${run}-p` }), (i) => `${run}-lt${i}`);
    const res = await request(app).get('/api/v1/admin/live-ops').set(auth(OPS));
    expect(res.status).toBe(200);
    expect(res.body.complete).toBe(true);
    expect(res.body.drivers.filter((d: any) => String(d.uid).startsWith(`${run}-ld`)).length).toBe(520);
    expect(res.body.activeTrips.filter((t: any) => String(t.tripId).startsWith(`${run}-lt`)).length).toBe(410);
    expect(res.body.driversTotal).toBe(res.body.drivers.length);
  });

  it('cursor on the pickup reminder monitor works and bad cursors are 400', async () => {
    await seed('pickupReminderDeliveries', 130, (i) => ({ tripId: `${run}-trip`, claimedAt: 1_700_000_000_000 + i }), (i) => `${run}-pr${i}`);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res: any = await request(app)
        .get('/api/v1/admin/pickup-reminders')
        .query({ tripId: `${run}-trip`, limit: 50, ...(cursor ? { cursor } : {}) })
        .set(auth(OPS));
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((x: any) => x.deliveryId));
      if (!res.body.hasMore) break;
      cursor = res.body.nextCursor;
    }
    expect(new Set(seen).size).toBe(130);
    const bad = await request(app).get('/api/v1/admin/pickup-reminders').query({ cursor: '###' }).set(auth(OPS));
    expect(bad.status).toBe(400);
  });
});
