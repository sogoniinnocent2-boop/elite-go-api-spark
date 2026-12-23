import { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import { getDriverPickupHoursPreferences, saveDriverPickupHoursPreferences } from '../services/pickupHoursService';
import { PICKUP_HOURS_MESSAGES, PICKUP_PERIOD_WINDOWS, PICKUP_PERIODS } from '../services/pickupHoursPolicy';
import { DOCUMENT_KINDS, loadDriverDocumentStatus, markRenewalSubmitted } from '../services/documentExpiryService';
import type { DocumentKind } from '../services/documentExpiryPolicy';
import { getNotificationPreferences, setNotificationPreferences } from '../services/notificationPreferences';

function driverUid(req: AuthenticatedRequest): string {
  const uid = req.uid || req.user?.uid;
  if (!uid) throw Object.assign(new Error('Authentication required.'), { status: 401 });
  return uid;
}

function fail(res: Response, err: unknown): void {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
  console.error('[DriverAlerts] error:', err instanceof Error ? err.message : err);
  res.status(status).json({ error: status === 500 ? 'Could not load your alerts right now. Please try again.' : (err as Error).message, code: (err as { code?: string }).code });
}

export async function getPickupHours(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const prefs = await getDriverPickupHoursPreferences(driverUid(req));
    res.json({
      preferences: prefs,
      periods: PICKUP_PERIODS.map((p) => ({
        id: p,
        startMinute: PICKUP_PERIOD_WINDOWS[p].startMin,
        endMinute: PICKUP_PERIOD_WINDOWS[p].endMin,
        title: PICKUP_HOURS_MESSAGES[p].title,
      })),
      timeZone: 'Africa/Johannesburg',
    });
  } catch (err) {
    fail(res, err);
  }
}

export async function putPickupHours(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const result = await saveDriverPickupHoursPreferences(driverUid(req), req.body);
    if (!result.ok) {
      res.status(400).json({ error: result.errors.join(' '), errors: result.errors });
      return;
    }
    res.json({ preferences: result.value, saved: true });
  } catch (err) {
    fail(res, err);
  }
}

export async function getDocumentExpiry(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const status = await loadDriverDocumentStatus(driverUid(req));
    res.json({ ...status, documentKinds: DOCUMENT_KINDS });
  } catch (err) {
    fail(res, err);
  }
}

export async function postRenewalSubmitted(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const rawKind = req.params.kind ?? (req.body as Record<string, unknown> | undefined)?.kind;
    const kind = String(rawKind ?? '').toUpperCase() as DocumentKind;
    if (!DOCUMENT_KINDS.includes(kind)) {
      res.status(400).json({ error: 'Unknown document type.' });
      return;
    }
    const uid = driverUid(req);
    await markRenewalSubmitted(uid, kind);
    res.status(202).json({ kind, status: 'SUBMITTED', message: 'Your renewal is with Elite Go for verification.' });
  } catch (err) {
    fail(res, err);
  }
}

export async function postDocumentRenewal(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { submitDocumentRenewal } = await import('../services/documentRenewalService');
    const out = await submitDocumentRenewal(driverUid(req), req.params.kind, (req.body ?? {}) as Record<string, unknown>);
    res.status(202).json({ ...out, message: 'Your renewal is with Elite Go for verification. Your current document stays in force until it is approved.' });
  } catch (err) {
    fail(res, err);
  }
}

export async function getQuietHours(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const prefs = await getNotificationPreferences(driverUid(req));
    res.json({
      quietHoursEnabled: prefs.quietHoursEnabled,
      quietHoursStartMin: prefs.quietHoursStartMin,
      quietHoursEndMin: prefs.quietHoursEndMin,
      quietHoursMode: prefs.quietHoursMode,
      timezone: prefs.timezone,
    });
  } catch (err) {
    fail(res, err);
  }
}

export async function putQuietHours(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const updated = await setNotificationPreferences(driverUid(req), {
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
    });
    res.json({
      saved: true,
      quietHoursEnabled: updated.quietHoursEnabled,
      quietHoursStartMin: updated.quietHoursStartMin,
      quietHoursEndMin: updated.quietHoursEndMin,
      quietHoursMode: updated.quietHoursMode,
      timezone: updated.timezone,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('INVALID_ARGUMENT:')) {
      res.status(400).json({ error: msg.replace('INVALID_ARGUMENT:', '').trim() });
      return;
    }
    fail(res, err);
  }
}
