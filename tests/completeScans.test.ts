/**
 * Totals, duplicate detection and compliance dashboards must read EVERY record, never a capped first page.
 * Each test seeds more rows than the old cap and asserts on the DELTA it caused, so pre-existing emulator data does not matter.
 */
import { db } from '../src/config/firebase';
import { scanAll, collectAll, countOf, ScanCeilingExceeded } from '../src/services/firestoreScan';
import { buildReconciliationReport } from '../src/services/financialReconciliationService';
import { getGrowthLiabilitiesReport } from '../src/services/growth/growthProgramService';
import { listFraudAlerts, FRAUD_CATEGORIES } from '../src/services/fraudSignalService';
import { adminOperatingLicenceOverview, fleetOperatingLicenceOverview } from '../src/services/renewals/renewalService';

const run = `cs${Date.now().toString(36)}`;
const created: FirebaseFirestore.DocumentReference[] = [];

async function bulkSet(col: string, n: number, make: (i: number) => { id: string; data: Record<string, any> }) {
  let batch = db.batch();
  let pending = 0;
  for (let i = 0; i < n; i++) {
    const { id, data } = make(i);
    const ref = db.collection(col).doc(id);
    created.push(ref);
    batch.set(ref, data);
    if (++pending === 400) {
      await batch.commit();
      batch = db.batch();
      pending = 0;
    }
  }
  if (pending) await batch.commit();
}

afterAll(async () => {
  for (let i = 0; i < created.length; i += 400) {
    const batch = db.batch();
    created.slice(i, i + 400).forEach((r) => batch.delete(r));
    await batch.commit();
  }
}, 180000);

describe('firestoreScan helpers', () => {
  const col = `scan_${run}`;
  beforeAll(async () => {
    await bulkSet(col, 1203, (i) => ({ id: `s${String(i).padStart(5, '0')}`, data: { i, bucket: i % 3 } }));
  }, 120000);

  it('scanAll visits every document exactly once across several pages', async () => {
    const seen = new Set<string>();
    const n = await scanAll(db.collection(col), (d) => void seen.add(d.id), { pageSize: 500 });
    expect(n).toBe(1203);
    expect(seen.size).toBe(1203);
  });

  it('works with a filtered, ordered query and with an exact multiple of the page size', async () => {
    const rows = await collectAll(db.collection(col).where('bucket', '==', 0), { pageSize: 100 });
    expect(rows).toHaveLength(401);
    const ordered = await collectAll(db.collection(col).orderBy('i', 'desc'), { pageSize: 401 });
    expect(ordered).toHaveLength(1203);
    expect(ordered[0].get('i')).toBe(1202);
  });

  it('countOf is exact and a ceiling is a loud error, never a partial result', async () => {
    expect(await countOf(db.collection(col))).toBe(1203);
    await expect(collectAll(db.collection(col), { ceiling: 1000, label: 't' })).rejects.toBeInstanceOf(ScanCeilingExceeded);
  });

  it('an empty query returns nothing and does not loop', async () => {
    expect(await collectAll(db.collection(col).where('bucket', '==', 99))).toEqual([]);
  });
});

describe('financial reconciliation totals are not sampled', () => {
  it('counts every wallet, every pending withdrawal and every completed trip in the window', async () => {
    const before = await buildReconciliationReport();
    await bulkSet('driverWallets', 450, (i) => ({ id: `${run}-w${i}`, data: { cashCommissionOwedCents: 3 } }));
    await bulkSet('withdrawals', 620, (i) => ({ id: `${run}-wd${i}`, data: { status: 'PENDING', driverUid: `${run}-d`, requestedAt: Date.now() } }));
    await bulkSet('driverTransactions', 3, (i) => ({
      id: `${run}-dup${i}`,
      data: { tripId: `${run}-trip`, type: 'TRIP_EARNING', amountCents: 1, driverUid: `${run}-d`, createdAt: Date.now() },
    }));
    const after = await buildReconciliationReport();
    expect(after.cashCommissionOutstandingCents - before.cashCommissionOutstandingCents).toBe(450 * 3);
    expect(after.withdrawalsPending - before.withdrawalsPending).toBe(620);
    expect(after.withdrawalsPendingSampleTruncated).toBe(false);
    expect(after.duplicateLedgerHints.find((h) => h.tripId === `${run}-trip` && h.type === 'TRIP_EARNING')?.count).toBe(3);
  }, 180000);
});

describe('growth liabilities cover every wallet and transaction', () => {
  it('adds up more than 1,000 wallets and 1,000 transactions', async () => {
    const before = await getGrowthLiabilitiesReport();
    await bulkSet('growthDriverWallets', 1100, (i) => ({ id: `${run}-gw${i}`, data: { rewardWalletBalanceCents: 2, fuelWalletBalanceCents: 1 } }));
    await bulkSet('growthTransactions', 1100, (i) => ({
      id: `${run}-gt${i}`,
      data: { type: `TEST_${run}`, amountCents: 5, createdAt: Date.now(), uid: `${run}-u` },
    }));
    const after = await getGrowthLiabilitiesReport();
    expect(after.driverRewardWalletLiabilitiesCents - before.driverRewardWalletLiabilitiesCents).toBe(2200);
    expect(after.driverFuelWalletLiabilitiesCents - before.driverFuelWalletLiabilitiesCents).toBe(1100);
    expect(after.transactionsByType[`TEST_${run}`]).toEqual({ count: 1100, totalCents: 5500 });
  }, 180000);
});

describe('fraud alerts and renewal dashboards are complete', () => {
  it('open fraud totals include findings beyond the first 500 documents', async () => {
    const before = await listFraudAlerts({ limit: 5 });
    const cat = FRAUD_CATEGORIES[0];
    await bulkSet('elite_shield_findings', 650, (i) => ({
      id: `${run}-f${i}`,
      data: { category: cat, severity: 'LOW', resolutionStatus: 'OPEN', reason: 'x', detectedAt: Date.now() },
    }));
    const after = await listFraudAlerts({ limit: 5 });
    expect((after.openByCategory[cat] ?? 0) - (before.openByCategory[cat] ?? 0)).toBe(650);
  }, 180000);

  it('a fleet overview summarises all of a large owner\'s vehicles', async () => {
    const owner = `${run}-fleet`;
    await bulkSet('taxi_vehicles', 520, (i) => ({
      id: `${run}-v${i}`,
      data: { ownerUid: owner, registration: `CS${i}${run.slice(-3)}`.toUpperCase(), operatingStatus: 'ACTIVE' },
    }));
    const ov = await fleetOperatingLicenceOverview(owner);
    expect(ov.summary.total).toBe(520);
    expect(ov.rows).toHaveLength(520);
    const admin = await adminOperatingLicenceOverview({ ownerUid: owner, limit: 10 });
    expect(admin.summary.total).toBe(520); // summary is complete even when the returned rows are trimmed
    expect(admin.rows).toHaveLength(10);
  }, 180000);
});
