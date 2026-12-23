/**
 * Complete, cursor-paginated reads for callers that must NOT treat a capped page as the whole answer
 * (duplicate detection, reconciliation totals, compliance dashboards, risk scans).
 *
 * - Pages of `pageSize` documents, continued with `startAfter(lastSnapshot)` until the query is exhausted.
 * - A hard ceiling turns "this is unexpectedly huge" into a loud error instead of a silent partial result.
 * - Never retries after a Firestore error (RESOURCE_EXHAUSTED must propagate).
 * - If the query uses select(), include every field used in where()/orderBy(): the cursor snapshot needs them.
 * - Use `countOf` for totals so no documents are downloaded just to be counted.
 */
import type { Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';

export const SCAN_PAGE_SIZE = 500;
export const SCAN_CEILING = 50000;

export class ScanCeilingExceeded extends Error {
  constructor(public readonly label: string, public readonly ceiling: number) {
    super(`SCAN_CEILING_EXCEEDED:${label}:${ceiling}`);
    this.name = 'ScanCeilingExceeded';
  }
}

export interface ScanOptions {
  pageSize?: number;
  ceiling?: number;
  /** Used in the error if the ceiling is hit. */
  label?: string;
}

/** Visit every document of the query, one page at a time (bounded memory). Returns how many were visited. */
export async function scanAll(
  query: Query,
  visit: (doc: QueryDocumentSnapshot) => void | Promise<void>,
  opts: ScanOptions = {}
): Promise<number> {
  const pageSize = Math.max(1, Math.min(opts.pageSize ?? SCAN_PAGE_SIZE, 1000));
  const ceiling = opts.ceiling ?? SCAN_CEILING;
  let visited = 0;
  let cursor: QueryDocumentSnapshot | undefined;
  for (;;) {
    let page = query.limit(pageSize);
    if (cursor) page = page.startAfter(cursor);
    const snap = await page.get();
    for (const doc of snap.docs) {
      visited += 1;
      if (visited > ceiling) throw new ScanCeilingExceeded(opts.label ?? 'scan', ceiling);
      await visit(doc);
    }
    if (snap.docs.length < pageSize) return visited;
    cursor = snap.docs[snap.docs.length - 1];
  }
}

/** Every document of the query in memory. Prefer scanAll when the result can be reduced as it streams. */
export async function collectAll(query: Query, opts: ScanOptions = {}): Promise<QueryDocumentSnapshot[]> {
  const out: QueryDocumentSnapshot[] = [];
  await scanAll(query, (d) => void out.push(d), opts);
  return out;
}

/** Exact count via a server-side aggregation (no documents downloaded). */
export async function countOf(query: Query): Promise<number> {
  const snap = await query.count().get();
  return snap.data().count;
}
