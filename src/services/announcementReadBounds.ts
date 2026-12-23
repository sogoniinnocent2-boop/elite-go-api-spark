/**
 * Pure helpers for announcementReads: bound lookups to listed announcement IDs.
 * Missing read docs ⇒ unread (never counted as a successful read).
 * Write path remains doc-id set → duplicate-read counting stays idempotent.
 */

export const ANNOUNCEMENTS_LIST_LIMIT = 40;

export function announcementIdsForReadLookup(
  announcements: Array<{ id?: string; announcementId?: string }>,
  max = ANNOUNCEMENTS_LIST_LIMIT
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const a of announcements) {
    if (ids.length >= max) break;
    const id = String(a.announcementId || a.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** Only existing announcementReads docs mark an announcement as read. */
export function readIdSetFromSnapshots(
  snaps: Array<{ id: string; exists: boolean }>
): Set<string> {
  const set = new Set<string>();
  for (const s of snaps) {
    if (s.exists) set.add(s.id);
  }
  return set;
}
