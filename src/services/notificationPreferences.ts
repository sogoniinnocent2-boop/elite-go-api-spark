/**
 * Per-user notification preferences. API-owned document under users/{uid}/settings/notifications.
 * Clients may mirror locally; server is authoritative for suppression and quiet-hours deferral.
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { categoryForEvent, isCriticalSafetyEvent, isDeferrableEvent, type AlertCategory } from './alertChannels';

export const DEFAULT_TIMEZONE = 'Africa/Johannesburg';

export type QuietHoursMode = 'DEFER_NON_CRITICAL' | 'SILENT';

export interface NotificationPreferences {
  masterEnabled: boolean;
  categories: Record<AlertCategory, boolean>;
  soundEnabled: boolean;
  vibrationEnabled: boolean;
  /** Minutes from midnight in user's `timezone` (0..1439). Null pair disables quiet hours. */
  quietHoursStartMin: number | null;
  quietHoursEndMin: number | null;
  quietHoursEnabled: boolean;
  quietHoursMode: QuietHoursMode;
  timezone: string;
  lockScreenPreview: 'FULL' | 'HIDDEN';
  preferredSoundProfile: 'DEFAULT' | 'SUBTLE' | 'STRONG';
  marketingPushEnabled: boolean;
  marketingEmailEnabled: boolean;
  marketingConsentAtMs: number | null;
  marketingUnsubscribedAtMs: number | null;
  updatedAtMs?: number | null;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  masterEnabled: true,
  categories: {
    RIDES: true,
    MESSAGES: true,
    PAYMENTS: true,
    SAFETY: true,
    ACCOUNT: true,
    TAXI: true,
    GENERAL: true,
  },
  soundEnabled: true,
  vibrationEnabled: true,
  quietHoursStartMin: null,
  quietHoursEndMin: null,
  quietHoursEnabled: false,
  quietHoursMode: 'DEFER_NON_CRITICAL',
  timezone: DEFAULT_TIMEZONE,
  lockScreenPreview: 'FULL',
  preferredSoundProfile: 'DEFAULT',
  marketingPushEnabled: false,
  marketingEmailEnabled: false,
  marketingConsentAtMs: null,
  marketingUnsubscribedAtMs: null,
};

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function localClockInTimeZone(
  nowMs = Date.now(),
  timeZone = DEFAULT_TIMEZONE
): { date: string; minutes: number; hour: number; minute: number; timeZone: string } {
  const tz = isValidTimeZone(timeZone) ? timeZone.trim() : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour ?? 0) % 24;
  const minute = Number(map.minute ?? 0) % 60;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    minutes: hour * 60 + minute,
    hour,
    minute,
    timeZone: tz,
  };
}

function prefsRef(uid: string) {
  return db.collection('users').doc(uid).collection('settings').doc('notifications');
}

export async function getNotificationPreferences(uid: string): Promise<NotificationPreferences> {
  const snap = await prefsRef(uid).get();
  if (!snap.exists) {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES, categories: { ...DEFAULT_NOTIFICATION_PREFERENCES.categories } };
  }
  const d = snap.data() || {};
  const cats = { ...DEFAULT_NOTIFICATION_PREFERENCES.categories, ...(d.categories || {}) };
  const start = typeof d.quietHoursStartMin === 'number' ? d.quietHoursStartMin : null;
  const end = typeof d.quietHoursEndMin === 'number' ? d.quietHoursEndMin : null;
  const tz = isValidTimeZone(d.timezone) ? d.timezone.trim() : DEFAULT_TIMEZONE;
  const enabled = start != null && end != null && start !== end;
  return {
    masterEnabled: d.masterEnabled !== false,
    categories: cats,
    soundEnabled: d.soundEnabled !== false,
    vibrationEnabled: d.vibrationEnabled !== false,
    quietHoursStartMin: enabled ? start : null,
    quietHoursEndMin: enabled ? end : null,
    quietHoursEnabled: enabled,
    quietHoursMode: d.quietHoursMode === 'SILENT' ? 'SILENT' : 'DEFER_NON_CRITICAL',
    timezone: tz,
    lockScreenPreview: d.lockScreenPreview === 'HIDDEN' ? 'HIDDEN' : 'FULL',
    preferredSoundProfile:
      d.preferredSoundProfile === 'SUBTLE' || d.preferredSoundProfile === 'STRONG'
        ? d.preferredSoundProfile
        : 'DEFAULT',
    marketingPushEnabled: d.marketingPushEnabled === true,
    marketingEmailEnabled: d.marketingEmailEnabled === true,
    marketingConsentAtMs: typeof d.marketingConsentAtMs === 'number' ? d.marketingConsentAtMs : null,
    marketingUnsubscribedAtMs:
      typeof d.marketingUnsubscribedAtMs === 'number' ? d.marketingUnsubscribedAtMs : null,
    updatedAtMs: d.updatedAt?.toMillis?.() ?? (typeof d.updatedAt === 'number' ? d.updatedAt : null),
  };
}

function isValidMinuteOfDay(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1439;
}

export async function setNotificationPreferences(
  uid: string,
  patch: Partial<NotificationPreferences>
): Promise<NotificationPreferences> {
  const current = await getNotificationPreferences(uid);
  const next: NotificationPreferences = {
    ...current,
    categories: { ...current.categories, ...(patch.categories || {}) },
  };
  if (typeof patch.masterEnabled === 'boolean') next.masterEnabled = patch.masterEnabled;
  if (typeof patch.soundEnabled === 'boolean') next.soundEnabled = patch.soundEnabled;
  if (typeof patch.vibrationEnabled === 'boolean') next.vibrationEnabled = patch.vibrationEnabled;

  if (patch.timezone !== undefined) {
    if (!isValidTimeZone(patch.timezone)) {
      throw new Error('INVALID_ARGUMENT: timezone must be a valid IANA timezone (e.g., Africa/Johannesburg).');
    }
    next.timezone = patch.timezone.trim();
  }

  if (patch.quietHoursMode === 'SILENT' || patch.quietHoursMode === 'DEFER_NON_CRITICAL') {
    next.quietHoursMode = patch.quietHoursMode;
  }

  // Handle explicit enable/disable or start/end minute pair
  if (patch.quietHoursEnabled === false && patch.quietHoursStartMin === undefined && patch.quietHoursEndMin === undefined) {
    next.quietHoursStartMin = null;
    next.quietHoursEndMin = null;
  } else if (patch.quietHoursStartMin !== undefined || patch.quietHoursEndMin !== undefined) {
    const rawStart = patch.quietHoursStartMin !== undefined ? patch.quietHoursStartMin : current.quietHoursStartMin;
    const rawEnd = patch.quietHoursEndMin !== undefined ? patch.quietHoursEndMin : current.quietHoursEndMin;
    if (rawStart === null && rawEnd === null) {
      next.quietHoursStartMin = null;
      next.quietHoursEndMin = null;
    } else if (!isValidMinuteOfDay(rawStart) || !isValidMinuteOfDay(rawEnd)) {
      throw new Error('INVALID_ARGUMENT: Quiet hours start and end must both be integer minutes between 0 and 1439, or both null.');
    } else if (rawStart === rawEnd) {
      throw new Error('INVALID_ARGUMENT: Quiet hours start and end times cannot be identical.');
    } else {
      next.quietHoursStartMin = rawStart;
      next.quietHoursEndMin = rawEnd;
    }
  }

  if (patch.lockScreenPreview === 'FULL' || patch.lockScreenPreview === 'HIDDEN') {
    next.lockScreenPreview = patch.lockScreenPreview;
  }
  if (
    patch.preferredSoundProfile === 'DEFAULT' ||
    patch.preferredSoundProfile === 'SUBTLE' ||
    patch.preferredSoundProfile === 'STRONG'
  ) {
    next.preferredSoundProfile = patch.preferredSoundProfile;
  }

  const nowMs = Date.now();
  if (typeof patch.marketingPushEnabled === 'boolean') {
    next.marketingPushEnabled = patch.marketingPushEnabled;
  }
  if (typeof patch.marketingEmailEnabled === 'boolean') {
    next.marketingEmailEnabled = patch.marketingEmailEnabled;
  }
  if (
    (patch.marketingPushEnabled === true || patch.marketingEmailEnabled === true) &&
    !next.marketingConsentAtMs
  ) {
    next.marketingConsentAtMs = nowMs;
    next.marketingUnsubscribedAtMs = null;
  }
  if (patch.marketingPushEnabled === false && patch.marketingEmailEnabled === false) {
    next.marketingUnsubscribedAtMs = nowMs;
  }

  next.quietHoursEnabled =
    next.quietHoursStartMin != null && next.quietHoursEndMin != null && next.quietHoursStartMin !== next.quietHoursEndMin;

  await prefsRef(uid).set(
    {
      masterEnabled: next.masterEnabled,
      categories: next.categories,
      soundEnabled: next.soundEnabled,
      vibrationEnabled: next.vibrationEnabled,
      quietHoursStartMin: next.quietHoursStartMin ?? null,
      quietHoursEndMin: next.quietHoursEndMin ?? null,
      quietHoursEnabled: next.quietHoursEnabled,
      quietHoursMode: next.quietHoursMode,
      timezone: next.timezone,
      lockScreenPreview: next.lockScreenPreview,
      preferredSoundProfile: next.preferredSoundProfile,
      marketingPushEnabled: next.marketingPushEnabled,
      marketingEmailEnabled: next.marketingEmailEnabled,
      marketingConsentAtMs: next.marketingConsentAtMs ?? null,
      marketingUnsubscribedAtMs: next.marketingUnsubscribedAtMs ?? null,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return getNotificationPreferences(uid);
}

/** Explicit POPIA-compliant marketing unsubscribe (preserves transactional/safety emails). */
export async function updateMarketingConsent(
  uid: string,
  input: { marketingPushEnabled?: boolean; marketingEmailEnabled?: boolean; unsubscribeAll?: boolean }
): Promise<NotificationPreferences> {
  if (input.unsubscribeAll) {
    return setNotificationPreferences(uid, {
      marketingPushEnabled: false,
      marketingEmailEnabled: false,
    });
  }
  return setNotificationPreferences(uid, {
    ...(typeof input.marketingPushEnabled === 'boolean'
      ? { marketingPushEnabled: input.marketingPushEnabled }
      : {}),
    ...(typeof input.marketingEmailEnabled === 'boolean'
      ? { marketingEmailEnabled: input.marketingEmailEnabled }
      : {}),
  });
}

export function inQuietHours(prefs: Pick<NotificationPreferences, 'quietHoursStartMin' | 'quietHoursEndMin' | 'timezone'>, now: Date | number = Date.now()): boolean {
  const start = prefs.quietHoursStartMin;
  const end = prefs.quietHoursEndMin;
  if (start == null || end == null || start === end) return false;
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const { minutes } = localClockInTimeZone(nowMs, prefs.timezone || DEFAULT_TIMEZONE);
  if (start < end) return minutes >= start && minutes < end;
  // Overnight quiet-hours window wrapping midnight (e.g., 22:00 -> 07:00)
  return minutes >= start || minutes < end;
}

/** Computes the next epoch ms when an active quiet-hours window ends in the user's timezone. */
export function nextQuietHoursEndMs(
  prefs: Pick<NotificationPreferences, 'quietHoursStartMin' | 'quietHoursEndMin' | 'timezone'>,
  nowMs = Date.now()
): number {
  const start = prefs.quietHoursStartMin;
  const end = prefs.quietHoursEndMin;
  if (start == null || end == null || !inQuietHours(prefs, nowMs)) return nowMs;
  const tz = prefs.timezone || DEFAULT_TIMEZONE;
  const { minutes } = localClockInTimeZone(nowMs, tz);
  let deltaMinutes: number;
  if (start < end) {
    deltaMinutes = Math.max(1, end - minutes);
  } else {
    deltaMinutes = minutes >= start ? 1440 - minutes + end : Math.max(1, end - minutes);
  }
  // Align to the minute boundary + 15s safety margin, then verify against DST anomalies.
  let candidate = Math.floor(nowMs / 60_000) * 60_000 + deltaMinutes * 60_000 + 15_000;
  for (let guard = 0; guard < 12 && inQuietHours(prefs, candidate); guard += 1) {
    candidate += 15 * 60_000;
  }
  return candidate;
}

export type PrefsGate = 'ALLOW' | 'SUPPRESS' | 'ALLOW_SILENT' | 'DEFER';

/**
 * Decide push handling. Critical safety (SOS/OPS) always ALLOW.
 * Quiet hours: deferrable notifications -> DEFER (unless mode=SILENT), real-time updates -> ALLOW_SILENT.
 */
export async function evaluateNotificationGate(
  uid: string,
  eventType: string,
  nowMs = Date.now()
): Promise<PrefsGate> {
  if (isCriticalSafetyEvent(eventType)) return 'ALLOW';
  const prefs = await getNotificationPreferences(uid);
  if (!prefs.masterEnabled) return 'SUPPRESS';
  const cat = categoryForEvent(eventType);
  if (prefs.categories[cat] === false) return 'SUPPRESS';
  if (inQuietHours(prefs, nowMs)) {
    if (isDeferrableEvent(eventType) && prefs.quietHoursMode !== 'SILENT') {
      return 'DEFER';
    }
    return 'ALLOW_SILENT';
  }
  return 'ALLOW';
}
