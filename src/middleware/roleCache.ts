/**
 * Short-lived in-process cache for role checks.
 * Cuts one Firestore user-doc read on every requireDriver/requirePassenger hit
 * without weakening security: TTL is short and invalidates on process restart.
 */

type CacheEntry = { role: string; expiresAt: number };

const ROLE_TTL_MS = 60_000;
const cache = new Map<string, CacheEntry>();

export function getCachedRole(uid: string): string | null {
  const hit = cache.get(uid);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(uid);
    return null;
  }
  return hit.role;
}

export function setCachedRole(uid: string, role: string, ttlMs = ROLE_TTL_MS): void {
  cache.set(uid, { role, expiresAt: Date.now() + ttlMs });
}

export function invalidateCachedRole(uid: string): void {
  cache.delete(uid);
}

/** Bound memory on long-lived API processes. */
export function pruneRoleCache(maxEntries = 5_000): void {
  if (cache.size <= maxEntries) return;
  const now = Date.now();
  for (const [k, v] of cache) {
    if (v.expiresAt <= now) cache.delete(k);
  }
  if (cache.size <= maxEntries) return;
  const overflow = cache.size - maxEntries;
  let i = 0;
  for (const k of cache.keys()) {
    cache.delete(k);
    if (++i >= overflow) break;
  }
}
