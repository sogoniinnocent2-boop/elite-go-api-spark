import { db } from '../config/firebase';
import { scanAll, ScanCeilingExceeded } from './firestoreScan';

/**
 * Admin pickup-verification audit desk (read-only).
 *
 * Source of truth: `pickupVerificationAudit` (one row per QR attempt: tripId, driverUid, result, reason, at, method)
 * and the boarding result stored on the trip (`pickupVerificationMethod`, `pickupVerifiedAt`).
 *
 * Security rules of this desk:
 *  - It never reads `trips/{id}/secure/pickupQr`, so a token or its hash can never leave the server through it.
 *  - It never changes anything. A QR scan only proves boarding; it is NOT a payment confirmation, and nothing here
 *    touches payment, cash or ledger state.
 *  - Reads are complete inside the requested window (cursor-paginated scan, no silent cap). A window that is too large
 *    fails loudly with RANGE_TOO_LARGE instead of returning a partial answer.
 */

export const DEFAULT_WINDOW_MS = 7 * 86_400_000;
export const MAX_WINDOW_MS = 31 * 86_400_000;
export const SUSPICIOUS_REJECTIONS_PER_DRIVER = 3;
export const PAGE_MAX = 100;

/** Reasons that point at someone other than the assigned driver / a genuine passenger, not at a stale QR. */
const SUSPICIOUS_REASONS = new Set(['WRONG_DRIVER', 'TOKEN_MISMATCH', 'REPLAYED', 'NO_CREDENTIAL', 'QR_LOCKED', 'REVOKED']);

export class PickupAuditError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'PickupAuditError';
  }
}

export interface AuditQuery {
  fromMs?: number;
  toMs?: number;
  result?: 'SUCCESS' | 'REJECTED';
  driverUid?: string;
  tripId?: string;
  reason?: string;
  offset?: number;
  limit?: number;
}

export interface AuditRow {
  id: string;
  tripId: string;
  driverUid: string;
  result: 'SUCCESS' | 'REJECTED';
  reason: string;
  method: string;
  at: number;
  suspicious: boolean;
}

const NOTE =
  'A pickup QR or PIN verifies boarding only. It is not a payment confirmation and this desk cannot change payments, cash or the ledger.';

function clean(s: unknown, max = 120): string | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.trim();
  return t ? t.slice(0, max) : undefined;
}

export function resolveWindow(q: { fromMs?: unknown; toMs?: unknown }, now = Date.now()): { fromMs: number; toMs: number } {
  const toMs = Number.isFinite(Number(q.toMs)) && Number(q.toMs) > 0 ? Number(q.toMs) : now;
  const fromMs = Number.isFinite(Number(q.fromMs)) && Number(q.fromMs) > 0 ? Number(q.fromMs) : toMs - DEFAULT_WINDOW_MS;
  if (fromMs > toMs) throw new PickupAuditError(400, 'INVALID_RANGE', 'The start of the range is after its end.');
  if (toMs - fromMs > MAX_WINDOW_MS) {
    throw new PickupAuditError(400, 'RANGE_TOO_LARGE', 'Choose a range of 31 days or less.');
  }
  return { fromMs, toMs };
}

async function loadRows(query: AuditQuery, fromMs: number, toMs: number): Promise<AuditRow[]> {
  const col = db.collection('pickupVerificationAudit');
  const tripId = clean(query.tripId);
  const driverUid = clean(query.driverUid);
  // Equality filters use the default single-field indexes; the time window is applied in memory, so no composite
  // index is needed and the read is still complete.
  let q: FirebaseFirestore.Query = col;
  if (tripId) q = col.where('tripId', '==', tripId);
  else if (driverUid) q = col.where('driverUid', '==', driverUid);
  else q = col.where('at', '>=', fromMs).where('at', '<=', toMs);

  const rows: AuditRow[] = [];
  try {
    await scanAll(
      q,
      (d) => {
        const v = d.data();
        const at = Number(v.at || 0);
        if (at < fromMs || at > toMs) return;
        const reason = String(v.reason || '');
        const row: AuditRow = {
          id: d.id,
          tripId: String(v.tripId || ''),
          driverUid: String(v.driverUid || ''),
          result: v.result === 'SUCCESS' ? 'SUCCESS' : 'REJECTED',
          reason,
          method: String(v.method || 'QR'),
          at,
          suspicious: v.result !== 'SUCCESS' && SUSPICIOUS_REASONS.has(reason),
        };
        if (driverUid && row.driverUid !== driverUid) return;
        rows.push(row);
      },
      { label: 'pickup-verification-audit', ceiling: 50_000 }
    );
  } catch (err) {
    if (err instanceof ScanCeilingExceeded) {
      throw new PickupAuditError(400, 'RANGE_TOO_LARGE', 'Too many attempts in this range. Choose a shorter range or filter by driver or trip.');
    }
    throw err;
  }
  return rows;
}

/** Tally of how boarding was actually verified on trips in the window (PIN vs QR). */
async function boardingMethods(fromMs: number, toMs: number): Promise<{ PIN: number; QR: number; OTHER: number; truncated: boolean }> {
  const out = { PIN: 0, QR: 0, OTHER: 0, truncated: false };
  try {
    await scanAll(
      db.collection('trips').where('pickupVerifiedAt', '>=', fromMs).where('pickupVerifiedAt', '<=', toMs).select('pickupVerificationMethod', 'pickupVerifiedAt'),
      (d) => {
        const m = String(d.data().pickupVerificationMethod || '').toUpperCase();
        if (m === 'PIN') out.PIN += 1;
        else if (m === 'QR') out.QR += 1;
        else out.OTHER += 1;
      },
      { label: 'pickup-boarding-methods', ceiling: 50_000 }
    );
  } catch (err) {
    if (err instanceof ScanCeilingExceeded) out.truncated = true;
    else throw err;
  }
  return out;
}

export async function queryPickupAudit(query: AuditQuery, now = Date.now()) {
  const { fromMs, toMs } = resolveWindow(query, now);
  const result = query.result === 'SUCCESS' || query.result === 'REJECTED' ? query.result : undefined;
  const reason = clean(query.reason)?.toUpperCase();
  const limit = Math.max(1, Math.min(PAGE_MAX, Math.trunc(Number(query.limit) || 50)));
  const offset = Math.max(0, Math.trunc(Number(query.offset) || 0));

  const inWindow = await loadRows(query, fromMs, toMs);

  // Summary is over the window + driver/trip scope, BEFORE the result/reason filters so the desk always shows the whole picture.
  const byReason: Record<string, number> = {};
  const rejectionsByDriver = new Map<string, { count: number; suspicious: number; lastAt: number }>();
  let success = 0;
  let rejected = 0;
  let suspicious = 0;
  for (const r of inWindow) {
    if (r.result === 'SUCCESS') success += 1;
    else {
      rejected += 1;
      byReason[r.reason] = (byReason[r.reason] || 0) + 1;
      if (r.suspicious) suspicious += 1;
      const d = rejectionsByDriver.get(r.driverUid) || { count: 0, suspicious: 0, lastAt: 0 };
      d.count += 1;
      if (r.suspicious) d.suspicious += 1;
      d.lastAt = Math.max(d.lastAt, r.at);
      rejectionsByDriver.set(r.driverUid, d);
    }
  }
  const flaggedDrivers = [...rejectionsByDriver.entries()]
    .filter(([, v]) => v.suspicious >= SUSPICIOUS_REJECTIONS_PER_DRIVER)
    .map(([driverUid, v]) => ({ driverUid, rejectedAttempts: v.count, suspiciousAttempts: v.suspicious, lastAttemptAt: v.lastAt }))
    .sort((a, b) => b.suspiciousAttempts - a.suspiciousAttempts || b.lastAttemptAt - a.lastAttemptAt)
    .slice(0, 50);

  const filtered = inWindow
    .filter((r) => (!result || r.result === result) && (!reason || r.reason === reason))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));

  const scoped = !query.tripId && !query.driverUid;
  return {
    window: { fromMs, toMs },
    summary: {
      attempts: inWindow.length,
      success,
      rejected,
      suspicious,
      byReason,
      flaggedDrivers,
      suspiciousThreshold: SUSPICIOUS_REJECTIONS_PER_DRIVER,
      // Boarding method over ALL trips is only meaningful for the whole-platform view.
      boardingMethods: scoped ? await boardingMethods(fromMs, toMs) : null,
    },
    total: filtered.length,
    offset,
    limit,
    hasMore: offset + limit < filtered.length,
    rows: filtered.slice(offset, offset + limit),
    note: NOTE,
  };
}

/** Everything recorded about one booking's pickup verification, oldest first. No token or token hash is ever read. */
export async function pickupAuditForTrip(tripId: string) {
  const id = clean(tripId, 200);
  if (!id) throw new PickupAuditError(400, 'INVALID_TRIP', 'tripId is required.');
  const tripSnap = await db.collection('trips').doc(id).get();
  if (!tripSnap.exists) throw new PickupAuditError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
  const t = tripSnap.data() || {};
  const attempts = await loadRows({ tripId: id }, 0, Number.MAX_SAFE_INTEGER);
  attempts.sort((a, b) => a.at - b.at);
  return {
    trip: {
      tripId: id,
      status: String(t.status || ''),
      driverUid: String(t.driverUid || ''),
      passengerUid: String(t.passengerUid || ''),
      pickupVerificationMethod: t.pickupVerificationMethod ?? null,
      pickupVerifiedAt: typeof t.pickupVerifiedAt === 'number' ? t.pickupVerifiedAt : null,
      qrAttempts: typeof t.qrAttempts === 'number' ? t.qrAttempts : 0,
      pinAttempts: typeof t.pinAttempts === 'number' ? t.pinAttempts : 0,
    },
    attempts,
    note: NOTE,
  };
}
