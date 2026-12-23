/**
 * Cursor pagination for Admin lists that must be able to reach EVERY record (no silent truncation).
 *
 * - Stable order: an optional `orderField` (descending by default) with the document id as a tie-breaker, or the document id alone.
 *   The cursor stores VALUES (not a document snapshot), so a record that is deleted or edited between two pages can never
 *   break the cursor, and no record is returned twice or skipped because of an unrelated insert.
 * - Opaque cursor (base64url JSON). A malformed cursor is a 400 (CursorError), never "start from the top".
 * - `hasMore` is computed by reading `limit + 1` documents, so it is exact.
 * - Never retries after a Firestore error (RESOURCE_EXHAUSTED propagates).
 * - Documents that do NOT carry `orderField` are excluded by Firestore's orderBy. Only pass an `orderField` that every writer
 *   sets, otherwise use the id order.
 */
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import type { DocumentData, Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';

export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 500;

export class CursorError extends Error {
  readonly status = 400;
  constructor(message = 'Invalid pagination cursor.') {
    super(message);
    this.name = 'CursorError';
  }
}

export interface PageRequest {
  limit: number;
  cursor: string | null;
}

export interface PageOptions {
  /** Field to sort by (every document must carry it). Omit to sort by document id. */
  orderField?: string;
  direction?: 'asc' | 'desc';
}

export interface PageResult<T = QueryDocumentSnapshot<DocumentData>> {
  docs: T[];
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
}

export function parsePageRequest(
  q: { limit?: unknown; cursor?: unknown } | undefined,
  defaults: { limit?: number; max?: number } = {}
): PageRequest {
  const max = defaults.max ?? PAGE_MAX;
  const def = Math.min(defaults.limit ?? PAGE_DEFAULT, max);
  const n = Number(q?.limit);
  const limit = Number.isFinite(n) && n >= 1 ? Math.min(Math.trunc(n), max) : def;
  const raw = typeof q?.cursor === 'string' && q.cursor.trim() ? q.cursor.trim() : null;
  return { limit, cursor: raw };
}

type CursorValue = { k: 'n' | 's' | 't' | 'b' | 'z'; v: number | string | boolean | null };
interface CursorPayload {
  o: CursorValue | null;
  i: string;
}

function encodeValue(v: unknown): CursorValue {
  if (v instanceof Timestamp) return { k: 't', v: v.toMillis() };
  if (typeof v === 'number') return { k: 'n', v };
  if (typeof v === 'string') return { k: 's', v };
  if (typeof v === 'boolean') return { k: 'b', v };
  return { k: 'z', v: null };
}

function decodeValue(c: CursorValue): unknown {
  switch (c.k) {
    case 't':
      return Timestamp.fromMillis(Number(c.v));
    case 'n':
      return Number(c.v);
    case 's':
      return String(c.v);
    case 'b':
      return Boolean(c.v);
    default:
      return null;
  }
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): CursorPayload {
  try {
    const p = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as CursorPayload;
    if (!p || typeof p.i !== 'string' || !p.i) throw new Error('shape');
    if (p.o != null && (typeof p.o !== 'object' || !['n', 's', 't', 'b', 'z'].includes(p.o.k))) throw new Error('shape');
    return p;
  } catch {
    throw new CursorError();
  }
}

/** Read one page of `base` (which must not already have orderBy/limit/startAfter applied). */
export async function readPage(base: Query, req: PageRequest, opts: PageOptions = {}): Promise<PageResult> {
  const dir = opts.direction ?? (opts.orderField ? 'desc' : 'asc');
  let q: Query = opts.orderField
    ? base.orderBy(opts.orderField, dir).orderBy(FieldPath.documentId(), dir)
    : base.orderBy(FieldPath.documentId(), dir);

  if (req.cursor) {
    const c = decodeCursor(req.cursor);
    if (opts.orderField) {
      if (c.o == null) throw new CursorError('Cursor does not match this list.');
      q = q.startAfter(decodeValue(c.o), c.i);
    } else {
      q = q.startAfter(c.i);
    }
  }
  const snap = await q.limit(req.limit + 1).get();
  const hasMore = snap.docs.length > req.limit;
  const docs = hasMore ? snap.docs.slice(0, req.limit) : snap.docs;
  let nextCursor: string | null = null;
  if (hasMore && docs.length) {
    const last = docs[docs.length - 1];
    nextCursor = encodeCursor({
      o: opts.orderField ? encodeValue(last.get(opts.orderField)) : null,
      i: last.id,
    });
  }
  return { docs, hasMore, nextCursor, limit: req.limit };
}

/** Rows plus the pagination state a controller returns to the Admin client. */
export interface Paged<T> {
  rows: T[];
  hasMore: boolean;
  nextCursor: string | null;
  pageSize: number;
}

export function toPaged<T>(page: { hasMore: boolean; nextCursor: string | null; limit: number }, rows: T[]): Paged<T> {
  return { rows, hasMore: page.hasMore, nextCursor: page.nextCursor, pageSize: page.limit };
}

/** A complete (not paged) result, expressed in the same shape so every Admin list answers "is there more?" the same way. */
export function completePaged<T>(rows: T[]): Paged<T> {
  return { rows, hasMore: false, nextCursor: null, pageSize: rows.length };
}

/** Consistent metadata block to add to a list response. */
export function pageMeta(p: { hasMore: boolean; nextCursor: string | null; limit: number }) {
  return { hasMore: p.hasMore, nextCursor: p.nextCursor, pageSize: p.limit };
}
