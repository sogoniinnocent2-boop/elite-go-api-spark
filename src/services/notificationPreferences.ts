/**
 * Per-user notification preferences. API-owned document under users/{uid}/settings/notifications.
 * Clients may mirror locally; server is authoritative for suppression of non-critical pushes.
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { categoryForEvent, isCriticalSafetyEvent, type AlertCategory } from './alertChannels';

export interface NotificationPreferences {
  masterEnabled: boolean;
  categories: Record<AlertCategory, boolean>;
  soundEnabled: boolean;
  vibrationEnabled: boolean;
  /** Minutes from midnight local — client interprets timezone; server stores as declared. */
  quietHoursStartMin: number | null;
  quietHoursEndMin: number | null;
  lockScreenPreview: 'FULL' | 'HIDDEN';
  preferredSoundProfile: 'DEFAULT' | 'SUBTLE' | 'STRONG';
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
  lockScreenPreview: 'FULL',
  preferredSoundProfile: 'DEFAULT',
};

function prefsRef(uid: string) {
  return db.collection('users').doc(uid).collection('settings').doc('notifications');
}

export async function getNotificationPreferences(uid: string): Promise<NotificationPreferences> {
  const snap = await prefsRef(uid).get();
  if (!snap.exists) return { ...DEFAULT_NOTIFICATION_PREFERENCES, categories: { ...DEFAULT_NOTIFICATION_PREFERENCES.categories } };
  const d = snap.data() || {};
  const cats = { ...DEFAULT_NOTIFICATION_PREFERENCES.categories, ...(d.categories || {}) };
  return {
    masterEnabled: d.masterEnabled !== false,
    categories: cats,
    soundEnabled: d.soundEnabled !== false,
    vibrationEnabled: d.vibrationEnabled !== false,
    quietHoursStartMin: typeof d.quietHoursStartMin === 'number' ? d.quietHoursStartMin : null,
    quietHoursEndMin: typeof d.quietHoursEndMin === 'number' ? d.quietHoursEndMin : null,
    lockScreenPreview: d.lockScreenPreview === 'HIDDEN' ? 'HIDDEN' : 'FULL',
    preferredSoundProfile:
      d.preferredSoundProfile === 'SUBTLE' || d.preferredSoundProfile === 'STRONG'
        ? d.preferredSoundProfile
        : 'DEFAULT',
    updatedAtMs: d.updatedAt?.toMillis?.() ?? (typeof d.updatedAt === 'number' ? d.updatedAt : null),
  };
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
  if (patch.quietHoursStartMin === null || typeof patch.quietHoursStartMin === 'number') {
    next.quietHoursStartMin = patch.quietHoursStartMin;
  }
  if (patch.quietHoursEndMin === null || typeof patch.quietHoursEndMin === 'number') {
    next.quietHoursEndMin = patch.quietHoursEndMin;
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

  // Safety category may be disabled for marketing noise but SOS ops still bypass via isCriticalSafetyEvent.
  await prefsRef(uid).set(
    {
      masterEnabled: next.masterEnabled,
      categories: next.categories,
      soundEnabled: next.soundEnabled,
      vibrationEnabled: next.vibrationEnabled,
      quietHoursStartMin: next.quietHoursStartMin ?? null,
      quietHoursEndMin: next.quietHoursEndMin ?? null,
      lockScreenPreview: next.lockScreenPreview,
      preferredSoundProfile: next.preferredSoundProfile,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return getNotificationPreferences(uid);
}

function inQuietHours(prefs: NotificationPreferences, now = new Date()): boolean {
  const start = prefs.quietHoursStartMin;
  const end = prefs.quietHoursEndMin;
  if (start == null || end == null) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  if (start === end) return false;
  if (start < end) return mins >= start && mins < end;
  // wraps midnight
  return mins >= start || mins < end;
}

export type PrefsGate = 'ALLOW' | 'SUPPRESS' | 'ALLOW_SILENT';

/**
 * Decide whether to send a push. Critical safety always ALLOW (sound may still follow prefs for non-ops).
 * Quiet hours → ALLOW_SILENT (inbox still written; FCM with low priority / no sound hint).
 */
export async function evaluateNotificationGate(uid: string, eventType: string): Promise<PrefsGate> {
  if (isCriticalSafetyEvent(eventType)) return 'ALLOW';
  const prefs = await getNotificationPreferences(uid);
  if (!prefs.masterEnabled) return 'SUPPRESS';
  const cat = categoryForEvent(eventType);
  if (prefs.categories[cat] === false) return 'SUPPRESS';
  if (inQuietHours(prefs)) return 'ALLOW_SILENT';
  return 'ALLOW';
}
