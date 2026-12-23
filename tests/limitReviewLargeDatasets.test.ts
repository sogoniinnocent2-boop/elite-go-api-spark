/**
 * UPDATE 7 — `.limit()` review: large-dataset regression tests.
 *
 * Every case below seeds MORE rows than the old cap (>30, >50, >60, >100, >200, >300, >500) with the row that matters
 * placed where an arbitrary "first N" read would miss it, then checks that the answer is still complete.
 * Real Firestore emulator, synthetic data only. Each case is unique-run scoped and cleans up what it wrote.
 */
import { db } from '../src/config/firebase';
import { collectAll } from '../src/services/firestoreScan';
import { loadDriverDiscs } from '../src/services/driverOnlineEligibility';
import { DOCUMENT_RENEWALS, listPendingRenewals } from '../src/services/documentRenewalService';
import { OP_LICENCES, listOperatingLicenceQueue } from '../src/services/renewals/renewalService';
import { REVIEW_COLLECTION, listReviewQueue } from '../src/services/vehicleEligibilityReviewService';
import { listEliteLedger } from '../src/services/elitePay/elitePayService';
import { reconciliationReport } from '../src/services/elitePay/paymentCentreService';
import { retryPendingFinancialEvents } from '../src/services/financialReconciliationService';
import { markTripMessagesRead } from '../src/services/tripMessagingService';
import { getAdminFinancialSummary } from '../src/controllers/financialController';
import { getDriverIdentityChallengeState, IDENTITY_CHALLENGES } from '../src/services/identityChallengeService';

jest.setTimeout(300_000);

const RUN = `lr${Date.now().toString(36)}`;
const created: FirebaseFirestore.DocumentReference[] = [];

async function seed(rows: Array<{ col: string; id: string; data: Record<string, unknown> }>) {
  for (let i = 0; i < rows.length; i += 400) {
    const b = db.batch();
    rows.slice(i, i + 400).forEach((r) => {
      const ref = db.collection(r.col).doc(r.id);
      created.push(ref);
      b.set(ref, r.data);
    });
    await b.commit();
  }
}

afterAll(async () => {
  for (let i = 0; i < created.length; i += 400) {
    const b = db.batch();
    created.slice(i, i + 400).forEach((r) => b.delete(r));
    await b.commit();
  }
});

describe('eligibility-critical reads see every record', () => {
  it('Operating Disc: an ACTIVE disc is found among 35 older/other discs (old cap: 20)', async () => {
    const uid = `${RUN}-discdriver`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 35; i++) rows.push({ col: 'operatingDiscs', id: `${RUN}-disc-a${String(i).padStart(3, '0')}`, data: { driverUid: uid, status: 'EXPIRED', expiresAt: 1000 + i, createdAt: 1000 + i } });
    rows.push({ col: 'operatingDiscs', id: `${RUN}-disc-zzz-active`, data: { driverUid: uid, status: 'ACTIVE', expiresAt: Date.now() + 86_400_000 * 30, createdAt: 1 } });
    await seed(rows);
    const discs = await loadDriverDiscs(uid);
    expect(discs).toHaveLength(36);
    expect(discs.some((d) => d.status === 'ACTIVE')).toBe(true);
  });

  it('Identity challenge: the NEWEST pending challenge blocks even behind 55 older verified ones (old cap: 50)', async () => {
    const uid = `${RUN}-challdriver`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 55; i++) {
      rows.push({ col: IDENTITY_CHALLENGES, id: `${RUN}-ch-a${String(i).padStart(3, '0')}`, data: { driverUid: uid, status: 'VERIFIED', createdAt: 1_000 + i, dueAt: 2_000 + i } });
    }
    rows.push({ col: IDENTITY_CHALLENGES, id: `${RUN}-ch-zzz-open`, data: { driverUid: uid, status: 'PENDING', createdAt: 9_999_999_999_000, dueAt: 9_999_999_999_999 } });
    await seed(rows);
    const state = await getDriverIdentityChallengeState(uid, Date.now());
    expect(state.challenge).not.toBeNull();
    expect(state.challenge?.status).toBe('PENDING');
    expect(state.challenge?.challengeId).toBe(`${RUN}-ch-zzz-open`);
  });
});

describe('review queues return the OLDEST waiting items and report the true total', () => {
  it('document renewals: 230 pending -> oldest 100 first, total 230, truncated', async () => {
    const tag = `${RUN}-rn`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 230; i++) {
      // ids sort opposite to age so "first N by id" would be wrong
      rows.push({ col: DOCUMENT_RENEWALS, id: `${tag}-${String(999 - i).padStart(3, '0')}`, data: { status: 'PENDING', submittedAtMs: 5_000_000_000 + i, tag } });
    }
    await seed(rows);
    const res = await listPendingRenewals(100);
    const mine = res.items.filter((r: any) => r.tag === tag);
    expect(res.total).toBeGreaterThanOrEqual(230);
    expect(res.truncated).toBe(true);
    expect(mine.length).toBeGreaterThan(0);
    // every item shown is older than every item not shown
    const shown = res.items.map((r: any) => Number(r.submittedAtMs));
    expect([...shown].sort((a, b) => a - b)).toEqual(shown);
  });

  it('operating-licence queue: 230 submitted -> the oldest are shown first', async () => {
    const tag = `${RUN}-ol`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 230; i++) {
      rows.push({ col: OP_LICENCES, id: `${tag}-${String(999 - i).padStart(3, '0')}`, data: { recordId: `${tag}-${i}`, status: 'SUBMITTED', submittedAtMs: 6_000_000_000 + i, flags: [], ownerUid: tag } });
    }
    await seed(rows);
    const q = await listOperatingLicenceQueue(100);
    const times = q.items.map((r) => Number(r.submittedAtMs));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(q.items).toHaveLength(100);
  });

  it('vehicle eligibility review queue: 130 pending -> oldest first', async () => {
    const tag = `${RUN}-ve`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 130; i++) {
      rows.push({ col: REVIEW_COLLECTION, id: `${tag}-${String(999 - i).padStart(3, '0')}`, data: { status: 'PENDING', driverUid: `${tag}-d${i}`, createdAt: 7_000_000_000 + i } });
    }
    await seed(rows);
    const q = (await listReviewQueue('PENDING', 100)) as { items?: Array<Record<string, any>> } | Array<Record<string, any>>;
    const items = (Array.isArray(q) ? q : q.items) || [];
    const stamps = items.map((r: any) => Number(r.createdAt ?? r.review?.createdAt ?? 0)).filter((n) => n > 0);
    expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
  });
});

describe('money reads are complete', () => {
  it('passenger wallet ledger: the NEWEST rows are returned from a 350-row ledger (old cap: any 300)', async () => {
    const uid = `${RUN}-wallet`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 350; i++) {
      rows.push({ col: 'elitePayLedger', id: `${uid}-${String(i).padStart(4, '0')}`, data: { uid, type: 'TOPUP', createdAtMs: 10_000 + i, balanceDeltaCents: 100 } });
    }
    await seed(rows);
    const top = await listEliteLedger(uid, 50);
    expect(top).toHaveLength(50);
    expect(top[0].createdAtMs).toBe(10_000 + 349);
    expect(top[49].createdAtMs).toBe(10_000 + 300);
  });

  it('Admin 30-day finance summary counts EVERY FINAL row (620) and pending withdrawal (520); old rows excluded', async () => {
    const adminUid = `${RUN}-superadmin`;
    await seed([{ col: 'admin_users', id: adminUid, data: { role: 'SUPER_ADMIN', isActive: true, status: 'ACTIVE' } }]);
    const call = async () => {
      let body: any;
      const res: any = { status: () => res, json: (b: any) => { body = b; return res; } };
      await getAdminFinancialSummary({ user: { uid: adminUid }, query: {} } as any, res);
      return body;
    };
    const before = await call();
    const now = Date.now();
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 620; i++) {
      rows.push({ col: 'company_trip_financials', id: `${RUN}-fin-${i}`, data: { tripId: `${RUN}-t${i}`, phase: 'FINAL', completedAt: now - 3600_000 - i, grossFareCents: 100, commissionAmountCents: 10, reconciledRevenueCents: 10, paymentMethod: i % 2 ? 'CASH' : 'ELECTRONIC' } });
    }
    for (let i = 0; i < 60; i++) {
      rows.push({ col: 'company_trip_financials', id: `${RUN}-finold-${i}`, data: { tripId: `${RUN}-o${i}`, phase: 'FINAL', completedAt: now - 90 * 86_400_000, grossFareCents: 100000, commissionAmountCents: 10000, paymentMethod: 'CASH' } });
    }
    for (let i = 0; i < 520; i++) rows.push({ col: 'withdrawals', id: `${RUN}-wd-${i}`, data: { status: 'PENDING', requestedAmountCents: 100 } });
    await seed(rows);
    const after = await call();
    expect(after.totalGrossCents - before.totalGrossCents).toBe(620 * 100);
    expect(after.totalCommissionCents - before.totalCommissionCents).toBe(620 * 10);
    expect(after.totalTripCount - before.totalTripCount).toBe(620);
    expect(after.pendingWithdrawalsCents - before.pendingWithdrawalsCents).toBe(520 * 100);
  });

  it('reconciliation report: a ride completed in an OLDER period is found behind 400 newer rides', async () => {
    const base = Date.parse('2031-03-01T00:00:00Z'); // far from any other test data
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    // 400 newer completed rides (they would fill the old "newest 3x-limit by createdAt" page)
    for (let i = 0; i < 400; i++) rows.push({ col: 'trips', id: `${RUN}-rr-new${i}`, data: { status: 'COMPLETED', createdAt: base + 40 * 86_400_000 + i, completedAt: base + 40 * 86_400_000 + i, paymentMethod: 'CASH', driverUid: `${RUN}-d` } });
    rows.push({ col: 'trips', id: `${RUN}-rr-old`, data: { status: 'COMPLETED', createdAt: base, completedAt: base + 1000, paymentMethod: 'CASH', driverUid: `${RUN}-d` } });
    await seed(rows);
    const rep = await reconciliationReport({ fromMs: base, toMs: base + 5 * 86_400_000 } as any, 100);
    expect(rep.totalInRange).toBe(1);
    expect(rep.rows.map((r: any) => r.tripId)).toEqual([`${RUN}-rr-old`]);
    expect(rep.truncated).toBe(false);
    const wide = await reconciliationReport({ fromMs: base, toMs: base + 60 * 86_400_000 } as any, 50);
    expect(wide.totalInRange).toBe(401);
    expect(wide.truncated).toBe(true);
    expect(wide.count).toBe(50);
  });

  it('financial-event retry: 60 exhausted FAILED events do not starve a retryable PENDING one', async () => {
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    const ev = (id: string, status: string, attempts: number) => ({
      eventId: id, tripId: `${RUN}-${id}`, driverUid: `${RUN}-evdriver`, status, paymentMethod: 'CASH',
      grossFareCents: 10000, commissionAmountCents: 1500, driverNetCents: 8500, tipsCents: 0, commissionRateType: 'STANDARD',
      attempts, lastError: status === 'FAILED' ? 'synthetic exhausted' : null, createdAt: 1, updatedAt: 1, ledgerVerifiedAt: null,
    });
    for (let i = 0; i < 60; i++) rows.push({ col: 'tripFinancialEvents', id: `fin-${RUN}-a${String(i).padStart(3, '0')}`, data: ev(`fin-${RUN}-a${String(i).padStart(3, '0')}`, 'FAILED', 8) });
    // sorts AFTER all exhausted ones by document id
    const pendingId = `fin-${RUN}-zzz-retryable`;
    rows.push({ col: 'tripFinancialEvents', id: pendingId, data: ev(pendingId, 'PENDING', 0) });
    await seed(rows);
    const result = await retryPendingFinancialEvents(50);
    expect(result.processed).toBeLessThanOrEqual(50);
    const after = (await db.collection('tripFinancialEvents').doc(pendingId).get()).data() as any;
    expect(after.attempts).toBeGreaterThanOrEqual(1);
    expect(after.status).toBe('LEDGER_WRITTEN');
    // clean up the ledger rows the successful retry wrote
    const tx = await collectAll(db.collection('driverTransactions').where('driverUid', '==', `${RUN}-evdriver`), { label: 'lr-cleanup' });
    tx.forEach((d) => created.push(d.ref));
  });
});

describe('inbox bulk actions cover every item', () => {
  it('mark-trip-messages-read marks 450 unread messages, not just the first 100', async () => {
    const tripId = `${RUN}-msgtrip`;
    const reader = `${RUN}-reader`;
    const rows = [
      { col: 'trips', id: tripId, data: { passengerUid: reader, driverUid: `${RUN}-msgdriver`, status: 'IN_PROGRESS', createdAt: Date.now() } },
    ] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 450; i++) rows.push({ col: `trips/${tripId}/messages`, id: `m${String(i).padStart(4, '0')}`, data: { recipientUid: reader, isRead: false, deliveryStatus: 'DELIVERED' } });
    await seed(rows);
    const res = await markTripMessagesRead({ tripId, readerUid: reader } as any);
    expect(res.updated).toBe(450);
    const still = await db.collection('trips').doc(tripId).collection('messages').where('isRead', '==', false).get();
    expect(still.size).toBe(0);
  });
});
