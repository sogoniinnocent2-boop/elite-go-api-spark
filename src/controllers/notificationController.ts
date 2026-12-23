/**
 * Elite Go — Notification Controller (Stage 5+)
 * FCM device tokens + notification preference sync.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { registerDeviceToken, deregisterDeviceToken } from '../services/notificationService';
import {
  getNotificationPreferences,
  setNotificationPreferences,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from '../services/notificationPreferences';
import { db } from '../config/firebase';

/**
 * POST /api/v1/users/device-token
 * Registers (or refreshes) an FCM device token for the authenticated user.
 */
export async function registerToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.uid!;
  const { token, platform, replacedToken } = req.body as {
    token: string;
    platform: 'ANDROID' | 'IOS' | 'WEB' | 'UNKNOWN';
    replacedToken?: string;
  };

  try {
    await registerDeviceToken(uid, token, platform ?? 'ANDROID', replacedToken);
    res.status(200).json({ success: true, message: 'Device token registered.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to register device token.' });
  }
}

/**
 * DELETE /api/v1/users/device-token
 * Deactivates an FCM device token for the authenticated user (call on logout).
 */
export async function deregisterToken(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.uid!;
  const { token } = req.body as { token: string };

  try {
    await deregisterDeviceToken(uid, token);
    res.status(200).json({ success: true, message: 'Device token deregistered.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to deregister device token.' });
  }
}

/** GET /api/v1/users/notification-preferences */
export async function getPrefs(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const prefs = await getNotificationPreferences(req.uid!);
    res.status(200).json({ preferences: prefs, defaults: DEFAULT_NOTIFICATION_PREFERENCES });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? 'Failed to load preferences.' });
  }
}

/** PUT /api/v1/users/notification-preferences */
export async function putPrefs(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const body = req.body || {};
    const prefs = await setNotificationPreferences(req.uid!, {
      masterEnabled: typeof body.masterEnabled === 'boolean' ? body.masterEnabled : undefined,
      categories: body.categories && typeof body.categories === 'object' ? body.categories : undefined,
      soundEnabled: typeof body.soundEnabled === 'boolean' ? body.soundEnabled : undefined,
      vibrationEnabled: typeof body.vibrationEnabled === 'boolean' ? body.vibrationEnabled : undefined,
      quietHoursEnabled: typeof body.quietHoursEnabled === 'boolean' ? body.quietHoursEnabled : undefined,
      quietHoursStartMin:
        body.quietHoursStartMin === null || typeof body.quietHoursStartMin === 'number'
          ? body.quietHoursStartMin
          : undefined,
      quietHoursEndMin:
        body.quietHoursEndMin === null || typeof body.quietHoursEndMin === 'number'
          ? body.quietHoursEndMin
          : undefined,
      quietHoursMode:
        body.quietHoursMode === 'SILENT' || body.quietHoursMode === 'DEFER_NON_CRITICAL'
          ? body.quietHoursMode
          : undefined,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
      lockScreenPreview:
        body.lockScreenPreview === 'FULL' || body.lockScreenPreview === 'HIDDEN'
          ? body.lockScreenPreview
          : undefined,
      preferredSoundProfile:
        body.preferredSoundProfile === 'DEFAULT' ||
        body.preferredSoundProfile === 'SUBTLE' ||
        body.preferredSoundProfile === 'STRONG'
          ? body.preferredSoundProfile
          : undefined,
    });
    res.status(200).json({ preferences: prefs });
  } catch (err: any) {
    console.warn('[notificationController] putPrefs failed:', err?.message, err?.stack);
    res.status(400).json({ error: err.message ?? 'Failed to save preferences.' });
  }
}

/**
 * GET /api/v1/users/notifications?since=ms&limit=40
 * Missed-inbox sync when connectivity returns. Does not prove push delivery.
 */
export async function listInbox(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid!;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
    const since = Number(req.query.since);
    let query = db
      .collection('user_notifications')
      .doc(uid)
      .collection('items')
      .orderBy('createdAt', 'desc')
      .limit(limit);
    const snap = await query.get();
    const items = snap.docs
      .map((d) => {
        const data = d.data() || {};
        const createdAt = data.createdAt?.toMillis?.() ?? data.createdAt ?? 0;
        return {
          id: d.id,
          ...data,
          createdAt,
        };
      })
      .filter((item) => !Number.isFinite(since) || since <= 0 || Number(item.createdAt) >= since);
    res.status(200).json({
      items,
      unreadCount: items.filter((i: any) => i.read !== true).length,
      note: 'Inbox sync is not proof of FCM delivery or that an alert was seen.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? 'Failed to list notifications.' });
  }
}

/** POST /api/v1/users/notifications/mark-read  body: { ids?: string[], all?: boolean } */
export async function markInboxRead(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid!;
    const col = db.collection('user_notifications').doc(uid).collection('items');
    if (req.body?.all === true) {
      let marked = 0;
      for (;;) {
        const snap = await col.where('read', '==', false).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.update(d.ref, { read: true }));
        await batch.commit();
        marked += snap.size;
        if (snap.size < 400) break;
      }
      res.status(200).json({ success: true, marked });
      return;
    }
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 50) : [];
    const batch = db.batch();
    let marked = 0;
    for (const id of ids) {
      if (!id || typeof id !== 'string') continue;
      batch.update(col.doc(id), { read: true });
      marked += 1;
    }
    if (marked > 0) await batch.commit();
    res.status(200).json({ success: true, marked });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to mark read.' });
  }
}

/** POST /api/v1/users/notifications/clear  body: { ids?: string[], clearRead?: boolean } */
export async function clearInbox(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const uid = req.uid!;
    const col = db.collection('user_notifications').doc(uid).collection('items');
    if (req.body?.clearRead === true) {
      let cleared = 0;
      for (;;) {
        const snap = await col.where('read', '==', true).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        cleared += snap.size;
        if (snap.size < 400) break;
      }
      res.status(200).json({ success: true, cleared });
      return;
    }
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 50) : [];
    const batch = db.batch();
    let cleared = 0;
    for (const id of ids) {
      if (!id || typeof id !== 'string') continue;
      batch.delete(col.doc(id));
      cleared += 1;
    }
    if (cleared > 0) await batch.commit();
    res.status(200).json({ success: true, cleared });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to clear notifications.' });
  }
}
