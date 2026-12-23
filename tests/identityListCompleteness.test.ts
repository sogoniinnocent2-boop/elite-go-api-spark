/**
 * Admin identity queues must not hide records once there are more than one page:
 * - the recovery-case queue is oldest-first, so the OLDEST cases must be the ones returned;
 * - the claims list is deterministic and every claim is reachable through the cursor.
 */
import { db } from '../src/config/firebase';
import { ID_CASES, ID_CLAIMS, listCases, listClaims } from '../src/services/identityRegistry';

jest.setTimeout(120_000);

describe('identity admin lists are complete', () => {
  const run = `il${Date.now().toString(36)}`;

  it('recovery cases: with 130 open cases the 100 OLDEST are returned, oldest first', async () => {
    const status = `TEST_${run}`;
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 130; i++) {
      // Document ids sort in the opposite order to age, so an arbitrary "first 100 by id" would be wrong.
      const id = `${run}-case-${String(1000 - i).padStart(4, '0')}`;
      writes.push(db.collection(ID_CASES).doc(id).set({ caseId: id, reference: id, status, createdAt: 1_000_000 + i, approvals: [], history: [] }));
    }
    await Promise.all(writes);
    const rows = await listCases('admin-test', status);
    expect(rows).toHaveLength(100);
    expect(rows[0].createdAt).toBe(1_000_000);
    expect(rows[99].createdAt).toBe(1_000_099);
    const created = rows.map((r: any) => r.createdAt);
    expect([...created].sort((a, b) => a - b)).toEqual(created);
  });

  it('claims: pages are deterministic and the cursor reaches every claim exactly once', async () => {
    const category = 'PASSENGER';
    const ownerUid = `${run}-owner`;
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 45; i++) {
      writes.push(db.collection(ID_CLAIMS).doc(`${run}-claim-${String(i).padStart(3, '0')}`).set({ shortRef: `R${i}`, category, state: 'ACTIVE', ownerUid }));
    }
    await Promise.all(writes);
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const page = await listClaims('admin-test', { ownerUid, category, limit: 20, after });
      seen.push(...page.map((c: any) => c.claimRef));
      after = (page as any).nextAfter ?? undefined;
      pages += 1;
    } while (after && pages < 10);
    expect(new Set(seen).size).toBe(45);
    expect(seen).toHaveLength(45);
    expect(pages).toBe(3);
  });
});
