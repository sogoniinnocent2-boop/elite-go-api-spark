/**
 * ELITE DOCUMENT ALERTS — pure policy (no Firestore access; unit-testable).
 *
 * Rules:
 * - Only verified (APPROVED) expiry dates are authoritative. Unverified dates never restrict.
 * - A reminder is sent for the single most urgent interval that applies today (no backfill of
 *   older intervals that were missed), so drivers never receive a burst of stale reminders.
 * - Reminders stop while a renewal is in review, and for a new expiry date they restart.
 * - Only mandatory documents for the driver's current service can restrict eligibility.
 */

export const DEFAULT_REMINDER_INTERVALS_DAYS: readonly number[] = [30, 14, 7, 3, 1, 0];

export type ReminderLevel = 'EARLY' | 'IMPORTANT' | 'URGENT' | 'CRITICAL' | 'FINAL' | 'EXPIRY' | 'RESTRICTED';

export const LEVEL_FOR_INTERVAL: Record<number, ReminderLevel> = {
  30: 'EARLY',
  14: 'IMPORTANT',
  7: 'URGENT',
  3: 'CRITICAL',
  1: 'FINAL',
  0: 'EXPIRY',
};

export type DocumentKind =
  | 'DRIVING_LICENCE'
  | 'PRDP'
  | 'OPERATING_DISC'
  | 'VEHICLE_LICENCE_DISC'
  | 'VEHICLE_INSURANCE';

export const DOCUMENT_LABELS: Record<DocumentKind, string> = {
  DRIVING_LICENCE: 'Driver’s licence',
  PRDP: 'Professional driving permit',
  OPERATING_DISC: 'Elite Go operating disc',
  VEHICLE_LICENCE_DISC: 'Vehicle licence disc',
  VEHICLE_INSURANCE: 'Vehicle insurance',
};

export interface DocumentSnapshot {
  kind: DocumentKind;
  /** YYYY-MM-DD, as stored on the profile. */
  expiryDate: string | null;
  /** Mandatory for the driver's current service (driver/vehicle policy flags). */
  mandatoryForService: boolean;
  /** Verified by staff. Only APPROVED documents carry authoritative expiry dates. */
  verified: boolean;
  /** A replacement has been submitted and is under review. Suppresses reminders. */
  renewalInProgress: boolean;
}

export type DocumentPlan =
  | { action: 'REMIND'; level: ReminderLevel; intervalDays: number; daysUntil: number }
  | { action: 'RESTRICT'; daysSinceExpiry: number }
  | { action: 'NONE'; reason: DocumentSkipReason };

export type DocumentSkipReason =
  | 'NO_EXPIRY_DATE'
  | 'UNVERIFIED_EXPIRY'
  | 'RENEWAL_IN_PROGRESS'
  | 'EXPIRED_NOT_MANDATORY'
  | 'OUTSIDE_REMINDER_WINDOW'
  | 'INVALID_DATE';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function isYmd(value: unknown): value is string {
  return typeof value === 'string' && YMD.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** Whole days from `fromYmd` to `toYmd` (positive when `toYmd` is later). */
export function daysBetween(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/**
 * The single most urgent interval that applies today. Intervals are days-before-expiry,
 * so with [30,14,7,3,1,0] a document 5 days out maps to the 7-day reminder.
 */
export function applicableReminder(
  daysUntil: number,
  intervals: readonly number[] = DEFAULT_REMINDER_INTERVALS_DAYS
): { intervalDays: number; level: ReminderLevel } | null {
  if (daysUntil < 0) return null;
  let chosen: number | null = null;
  // Iterate from the largest interval; keep the smallest interval that still covers daysUntil.
  for (const interval of [...intervals].sort((x, y) => y - x)) {
    if (daysUntil <= interval) chosen = interval;
  }
  if (chosen === null) return null;
  return { intervalDays: chosen, level: LEVEL_FOR_INTERVAL[chosen] ?? 'URGENT' };
}

export function planDocumentAlert(
  doc: DocumentSnapshot,
  todayYmd: string,
  intervals: readonly number[] = DEFAULT_REMINDER_INTERVALS_DAYS
): DocumentPlan {
  if (!doc.expiryDate) return { action: 'NONE', reason: 'NO_EXPIRY_DATE' };
  if (!isYmd(doc.expiryDate) || !isYmd(todayYmd)) return { action: 'NONE', reason: 'INVALID_DATE' };
  if (!doc.verified) return { action: 'NONE', reason: 'UNVERIFIED_EXPIRY' };

  const daysUntil = daysBetween(todayYmd, doc.expiryDate);
  // Expiry restriction takes precedence over pending renewal: submitting a renewal pauses
  // upcoming reminders, but never treats an expired mandatory document as valid.
  if (daysUntil < 0) {
    return doc.mandatoryForService
      ? { action: 'RESTRICT', daysSinceExpiry: -daysUntil }
      : { action: 'NONE', reason: 'EXPIRED_NOT_MANDATORY' };
  }
  if (doc.renewalInProgress) return { action: 'NONE', reason: 'RENEWAL_IN_PROGRESS' };
  const reminder = applicableReminder(daysUntil, intervals);
  if (!reminder) return { action: 'NONE', reason: 'OUTSIDE_REMINDER_WINDOW' };
  return { action: 'REMIND', level: reminder.level, intervalDays: reminder.intervalDays, daysUntil };
}

/** Idempotent claim id: one reminder per driver, document kind, expiry date and level. */
export function documentReminderId(uid: string, kind: DocumentKind, expiryDate: string, level: ReminderLevel): string {
  return `${uid}_${kind}_${expiryDate}_${level}`;
}

export function documentIdempotencyKey(uid: string, kind: DocumentKind, expiryDate: string, level: ReminderLevel): string {
  return `DOC-EXPIRY-${uid}-${kind}-${expiryDate}-${level}`;
}

/** Driver-facing push copy per level (Section 2.3–2.6). */
export function documentPushCopy(
  level: ReminderLevel,
  documentLabel: string,
  expiryDate: string,
  daysUntil: number
): { title: string; body: string } {
  switch (level) {
    case 'EARLY':
      return {
        title: 'Your Elite Go Document Is Expiring Soon',
        body: `Your ${documentLabel} expires on ${expiryDate}. Renew it early to avoid interruptions to your Elite Go driving account.`,
      };
    case 'IMPORTANT':
      return {
        title: 'Reminder: Your Document Renewal Is Due Soon',
        body: `Your ${documentLabel} expires in ${daysUntil} days. Start your renewal so your driver eligibility is not interrupted.`,
      };
    case 'URGENT':
      return {
        title: 'Important: Document Renewal Required',
        body: `Your ${documentLabel} will expire in ${daysUntil} days. Upload the updated copy to Elite Go as soon as possible.`,
      };
    case 'CRITICAL':
      return {
        title: 'Critical: Your Document Expires Soon',
        body: `Your ${documentLabel} expires in ${daysUntil} days. Complete your renewal now.`,
      };
    case 'FINAL':
      return {
        title: 'Urgent: Your Document Expires Tomorrow',
        body: `Your ${documentLabel} is scheduled to expire tomorrow. Complete your renewal immediately and upload the updated document.`,
      };
    case 'EXPIRY':
      return {
        title: 'Your Document Expires Today',
        body: `Your ${documentLabel} expires today. Upload the renewed document now to keep your driver eligibility.`,
      };
    case 'RESTRICTED':
    default:
      return {
        title: 'Driver Eligibility Restricted',
        body: `Your ${documentLabel} has expired. You cannot receive new trip requests until a valid replacement is verified.`,
      };
  }
}

/**
 * Mandatory expiry reasons from the eligibility evaluation that justify a restriction.
 * PRDP only restricts when the driver's service requires it (carried by `mandatoryForService`).
 */
export const RESTRICTING_ELIGIBILITY_CODES = [
  'LICENCE_EXPIRED',
  'IDENTITY_DOCUMENT_EXPIRED',
  'DISC_EXPIRED',
  'ELITE_SCAN_EXPIRED',
] as const;
