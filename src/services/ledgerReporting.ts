/**
 * Filters non-business / probe ledger rows out of driver-facing and admin reporting.
 * Real trip IDs from createTrip are Firestore auto-IDs; probes use obvious prefixes.
 */
export function isExcludedFromBusinessReporting(tripId: string | null | undefined): boolean {
  if (!tripId || typeof tripId !== 'string') return false;
  const id = tripId.trim();
  if (!id) return false;
  return (
    /^idem(-earn)?-/i.test(id) ||
    /^test[-_]/i.test(id) ||
    /^probe[-_]/i.test(id) ||
    /^sched-(due|fut|future)-test/i.test(id) ||
    /^completed-rate-/i.test(id) ||
    /^active-rate-/i.test(id) ||
    /^a06RateUi_/i.test(id) ||
    /^trip-[0-9a-f]{8}$/i.test(id) // seeded fixture trips like trip-98b0354c
  );
}
