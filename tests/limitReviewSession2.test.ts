/**
 * UPDATE 7 — `.limit()` review, second batch: large-dataset regression tests for identity registry,
 * Elite Shield findings/overview. Each case seeds more rows than the old cap with the decisive row placed
 * where an arbitrary "first N" read would miss it. Real Firestore emulator, synthetic data only.
 */
import { db } from '../src/config/firebase';
import { ID_CLAIMS, getActiveClaimForUid } from '../src/services/identityRegistry';
import {
  SHIELD_DOCUMENTS,
  SHIELD_FINDINGS,
  getShieldOverview,
  listShieldFindings,
  listDocumentRegistry,
} from '../src/services/eliteShieldService';

jest.setTimeout(300_000);

const RUN = `lr2${Date.now().toString(36)}`;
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

describe('identity registry: the ACTIVE claim is found behind many released ones', () => {
  it('getActiveClaimForUid returns the ACTIVE claim among 12 RELEASED claims (old cap: any 5)', async () => {
    const uid = `${RUN}-claimowner`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 12; i++) {
      rows.push({ col: ID_CLAIMS, id: `${RUN}-claim-a${String(i).padStart(2, '0')}`, data: { ownerUid: uid, category: 'DRIVER', state: 'RELEASED', shortRef: `${RUN}-r${i}` } });
    }
    rows.push({ col: ID_CLAIMS, id: `${RUN}-claim-zzz`, data: { ownerUid: uid, category: 'DRIVER', state: 'ACTIVE', shortRef: `${RUN}-active` } });
    await seed(rows);
    const active = await getActiveClaimForUid(uid, 'DRIVER');
    expect(active).not.toBeNull();
    expect(active?.id).toBe(`${RUN}-claim-zzz`);
  });

  it('returns null when every claim is RELEASED (no false active claim)', async () => {
    const uid = `${RUN}-claimowner-none`;
    await seed([
      { col: ID_CLAIMS, id: `${RUN}-claim-n1`, data: { ownerUid: uid, category: 'DRIVER', state: 'RELEASED', shortRef: `${RUN}-n1` } },
    ]);
    expect(await getActiveClaimForUid(uid, 'DRIVER')).toBeNull();
  });
});

describe('Elite Shield: findings and document expiry are complete', () => {
  it('combined status+severity filter finds the one CRITICAL finding behind 230 OPEN LOW ones (old: first 200 only)', async () => {
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    const subject = `${RUN}-subject`;
    for (let i = 0; i < 230; i++) {
      rows.push({ col: SHIELD_FINDINGS, id: `${RUN}-f-a${String(i).padStart(3, '0')}`, data: { subjectUid: subject, resolutionStatus: 'OPEN', severity: 'LOW', category: `${RUN}-cat` } });
    }
    rows.push({ col: SHIELD_FINDINGS, id: `${RUN}-f-zzz`, data: { subjectUid: subject, resolutionStatus: 'OPEN', severity: 'CRITICAL', category: `${RUN}-cat` } });
    await seed(rows);
    const result: any = await listShieldFindings({ status: 'OPEN', severity: 'CRITICAL', category: `${RUN}-cat`, limit: 200 });
    const mine = (result.items as any[]).filter((i) => i.id === `${RUN}-f-zzz`);
    expect(mine).toHaveLength(1);
    expect(result.total).toBeGreaterThanOrEqual(1);
  });

  it('reports truncation honestly when more findings match than the page size', async () => {
    const result: any = await listShieldFindings({ status: 'OPEN', category: `${RUN}-cat`, limit: 50 });
    expect(result.items).toHaveLength(50);
    expect(result.total).toBe(231);
    expect(result.truncated).toBe(true);
  });

  it('document registry listing reports the true total and truncation', async () => {
    const owner = `${RUN}-docowner`;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 90; i++) {
      rows.push({ col: SHIELD_DOCUMENTS, id: `${RUN}-d-a${String(i).padStart(3, '0')}`, data: { ownerUid: owner, category: 'PRDP', expiryDate: '2000-01-01' } });
    }
    await seed(rows);
    const result: any = await listDocumentRegistry({ ownerUid: owner, limit: 80 });
    expect(result.count).toBe(80);
    expect(result.total).toBe(90);
    expect(result.truncated).toBe(true);
  });

  it('overview counts EVERY expired document (>200), not just the first 200', async () => {
    const before: any = await getShieldOverview();
    const baseline = before.queues.documentsExpired as number;
    const rows = [] as Array<{ col: string; id: string; data: Record<string, unknown> }>;
    for (let i = 0; i < 230; i++) {
      rows.push({ col: SHIELD_DOCUMENTS, id: `${RUN}-x-a${String(i).padStart(3, '0')}`, data: { ownerUid: `${RUN}-expowner`, category: 'PRDP', expiryDate: '2001-01-01' } });
    }
    await seed(rows);
    const after: any = await getShieldOverview();
    expect(after.queues.documentsExpired - baseline).toBe(230);
  });
});
