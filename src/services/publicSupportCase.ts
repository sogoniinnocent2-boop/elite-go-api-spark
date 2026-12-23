/**
 * Passenger-safe support case serialization.
 * Staff identifiers, audit history, and internal notes stay off client responses.
 */
export function publicSupportCase(data: FirebaseFirestore.DocumentData | Record<string, unknown>) {
  const followUps = Array.isArray((data as { followUps?: unknown }).followUps)
    ? ((data as { followUps: unknown[] }).followUps)
    : [];
  const staffReplies = Array.isArray((data as { staffReplies?: unknown }).staffReplies)
    ? ((data as { staffReplies: unknown[] }).staffReplies)
    : [];
  const row = data as Record<string, unknown>;
  return {
    caseId: row.caseId || row.id || null,
    id: row.id || row.caseId || null,
    referenceNumber: row.referenceNumber || null,
    category: row.category || null,
    categoryLabel: row.categoryLabel || null,
    subject: row.subject || null,
    message: row.message || row.description || null,
    description: row.description || row.message || null,
    tripId: row.tripId || null,
    status: row.status || 'OPEN',
    isSafetyReport: row.isSafetyReport === true,
    emergencyDispatch: row.emergencyDispatch || null,
    emergencyServicesContacted: row.emergencyServicesContacted === true,
    emergencyDisclaimer: row.emergencyDisclaimer || null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    idempotentReplay: row.idempotentReplay === true,
    followUps: followUps.map((item) => {
      const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      return {
        at: entry.at ?? null,
        message: typeof entry.message === 'string' ? entry.message : '',
        byRole: entry.byRole || 'PASSENGER',
      };
    }),
    staffReplies: staffReplies.map((item) => {
      const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      return {
        at: entry.at ?? null,
        message: typeof entry.message === 'string' ? entry.message : '',
      };
    }),
    thread: Array.isArray(row.thread)
      ? (row.thread as unknown[]).map((item) => {
          const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          return {
            body: typeof entry.body === 'string' ? entry.body : typeof entry.message === 'string' ? entry.message : '',
            authorRole: entry.authorRole || null,
            createdAt: entry.createdAt ?? entry.at ?? null,
          };
        })
      : [],
  };
}
