/**
 * In-process circuit breaker for Firestore free-tier (Spark) quota exhaustion.
 * When RESOURCE_EXHAUSTED is observed, pause scheduler ticks until the next
 * Pacific midnight quota reset (+ small buffer) so request traffic can recover.
 * Never upgrades billing; never fakes success.
 */

let pausedUntilMs = 0;

function nextPacificMidnightMs(nowMs = Date.now()): number {
  // Free-tier Firestore quotas reset around midnight America/Los_Angeles.
  const tz = 'America/Los_Angeles';
  const dayOf = (ms: number) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  const hourOf = (ms: number) => {
    const hour = Number(
      new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(new Date(ms))
    );
    // Some engines emit 24 for Pacific midnight. Treat that as hour 0 so the
    // pause lasts until the Spark daily reset instead of falling back to 1 hour.
    return hour === 24 ? 0 : hour;
  };
  const startDay = dayOf(nowMs);
  for (let ms = nowMs + 60_000; ms < nowMs + 36 * 3_600_000; ms += 60_000) {
    if (dayOf(ms) !== startDay && hourOf(ms) === 0) {
      return ms + 60_000; // 1 minute buffer past reset
    }
  }
  return nowMs + 60 * 60 * 1000;
}

export function isFirestoreQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = typeof (err as { code?: unknown })?.code === 'number' ? (err as { code: number }).code : null;
  return code === 8 || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(msg);
}

export function noteFirestoreQuotaExhausted(err?: unknown, nowMs = Date.now()): void {
  if (err && !isFirestoreQuotaError(err)) return;
  const until = nextPacificMidnightMs(nowMs);
  if (until > pausedUntilMs) {
    pausedUntilMs = until;
    console.warn(
      `[firestoreQuotaGuard] Pausing background Firestore work until ${new Date(until).toISOString()} (Spark free-tier quota).`
    );
  }
}

export function firestoreQuotaPauseRemainingMs(nowMs = Date.now()): number {
  return Math.max(0, pausedUntilMs - nowMs);
}

export function isFirestoreQuotaPaused(nowMs = Date.now()): boolean {
  return firestoreQuotaPauseRemainingMs(nowMs) > 0;
}

/**
 * Clear the circuit when a live Firestore operation succeeds again.
 * Prevents a stale pause from blocking staging schedulers after quota recovers
 * (Pacific midnight reset or intermittent exhaustion that clears early).
 */
export function noteFirestoreQuotaRecovered(nowMs = Date.now()): void {
  if (pausedUntilMs > 0 && nowMs >= 0) {
    if (pausedUntilMs > nowMs) {
      console.warn(
        `[firestoreQuotaGuard] Clearing pause early after successful Firestore operation (was until ${new Date(pausedUntilMs).toISOString()}).`
      );
    }
    pausedUntilMs = 0;
  }
}

/** Test helper — do not use in production paths. */
export function _resetFirestoreQuotaGuardForTests(): void {
  pausedUntilMs = 0;
}
