/**
 * Administration for ELITE PICKUP HOURS, ELITE PLAY content and EMAIL TEMPLATES.
 * Every write is role-gated (requireRole) and recorded in admin_audit_logs.
 */

import { Router, Response } from 'express';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { db } from '../config/firebase';
import { collectAll } from '../services/firestoreScan';
import { getPickupHoursConfig, setPickupHoursConfig } from '../services/pickupHoursService';
import { PlayError, upsertQuestion } from '../services/elitePlay/elitePlayService';
import { getDailyChallengeNotificationAdminReport } from '../services/elitePlay/dailyChallengeNotificationService';
import { describeEmailProviderStatus, recordEmailProviderEvent } from '../services/emailService';
import { listRecentSchedulerRuns } from '../services/schedulerLeaseService';
import {
  DOCUMENT_EMAIL_TEMPLATES,
  DOCUMENT_TEMPLATE_IDS,
  renderEmail,
  resolveTemplate,
  validateTemplateSource,
  type EmailTemplate,
} from '../services/emailTemplates';
import { getVehiclePolicyConfig, setVehiclePolicyConfig } from '../services/vehiclePolicy';

const router = Router();
const contentAdmin = requireRole(['SUPER_ADMIN', 'OPERATIONS_ADMIN']);
const founderAdmin = requireRole(['SUPER_ADMIN', 'FOUNDER']);

function adminUid(req: AuthenticatedRequest): string {
  return req.uid || req.user?.uid || 'unknown';
}

function handle(res: Response, err: unknown): void {
  if (err instanceof PlayError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  console.error('[AdminPlatform] error:', err instanceof Error ? err.message : err);
  res.status(500).json({ error: 'Request failed. Please try again.' });
}

// ─── Pickup hours ─────────────────────────────────────────────────────────────

router.get('/pickup-hours/config', authenticate, contentAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getPickupHoursConfig());
  } catch (err) {
    handle(res, err);
  }
});

router.put('/pickup-hours/config', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Parameters<typeof setPickupHoursConfig>[0] = {};
    if (body.globallyEnabled !== undefined) {
      if (typeof body.globallyEnabled !== 'boolean') return void res.status(400).json({ error: 'globallyEnabled must be boolean.' });
      patch.globallyEnabled = body.globallyEnabled;
    }
    if (body.periodsEnabled && typeof body.periodsEnabled === 'object') {
      patch.periodsEnabled = body.periodsEnabled as Record<'MORNING' | 'AFTERNOON' | 'EVENING', boolean>;
    }
    res.json(await setPickupHoursConfig(patch, adminUid(req)));
  } catch (err) {
    handle(res, err);
  }
});

// ─── Vehicle policy (model year floor) ───────────────────────────────────────

router.get('/vehicle-policy', authenticate, contentAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getVehiclePolicyConfig());
  } catch (err) {
    handle(res, err);
  }
});

router.put('/vehicle-policy', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const minVehicleYear = body.minVehicleYear;
    if (minVehicleYear !== undefined && typeof minVehicleYear !== 'number') {
      return void res.status(400).json({ error: 'minVehicleYear must be a number.' });
    }
    const minTaxiVehicleYear = body.minTaxiVehicleYear;
    if (minTaxiVehicleYear !== undefined && typeof minTaxiVehicleYear !== 'number') {
      return void res.status(400).json({ error: 'minTaxiVehicleYear must be a number.' });
    }
    if (body.insuranceRequiredDefault !== undefined && typeof body.insuranceRequiredDefault !== 'boolean') {
      return void res.status(400).json({ error: 'insuranceRequiredDefault must be a boolean.' });
    }
    res.json(
      await setVehiclePolicyConfig(
        {
          minVehicleYear: minVehicleYear as number | undefined,
          minTaxiVehicleYear: minTaxiVehicleYear as number | undefined,
          insuranceRequiredDefault:
            typeof body.insuranceRequiredDefault === 'boolean' ? body.insuranceRequiredDefault : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        },
        adminUid(req)
      )
    );
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 400) return void res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid request.' });
    handle(res, err);
  }
});

// ─── Elite Play content ──────────────────────────────────────────────────────

router.post('/play/questions', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.status(201).json(await upsertQuestion(adminUid(req), req.body));
  } catch (err) {
    handle(res, err);
  }
});

router.get('/play/questions', authenticate, contentAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    // The whole question bank (it is content the admin edits; a silent 500 cap would hide questions).
    const docs = await collectAll(db.collection('elitePlayQuestions'), { label: 'elite-play-questions', ceiling: 100_000 });
    res.json({ questions: docs.map((d) => ({ id: d.id, ...d.data() })), complete: true });
  } catch (err) {
    handle(res, err);
  }
});

// ─── Email templates ──────────────────────────────────────────────────────────

const EDITABLE_TEMPLATE_IDS = Object.values(DOCUMENT_TEMPLATE_IDS);

function builtInById(id: string): EmailTemplate | undefined {
  return Object.values(DOCUMENT_EMAIL_TEMPLATES).find((t) => t.id === id);
}

router.get('/email-templates', authenticate, founderAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const rows = await Promise.all(
      EDITABLE_TEMPLATE_IDS.map(async (id) => {
        const builtIn = builtInById(id)!;
        const snap = await db.collection('emailTemplates').doc(id).get();
        const effective = resolveTemplate(builtIn, snap.exists ? (snap.data() as Partial<EmailTemplate>) : null);
        return { id, name: builtIn.name, builtInVersion: builtIn.version, effectiveVersion: effective.version, active: effective.active, overridden: effective.version !== builtIn.version };
      })
    );
    res.json({ templates: rows });
  } catch (err) {
    handle(res, err);
  }
});

router.put('/email-templates/:id', authenticate, founderAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const builtIn = builtInById(id);
    if (!builtIn) return void res.status(404).json({ error: 'Unknown template.' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const subject = typeof body.subject === 'string' ? body.subject : '';
    const text = typeof body.body === 'string' ? body.body : '';
    const version = Number(body.version);
    if (!subject.trim() || !text.trim()) return void res.status(400).json({ error: 'subject and body are required.' });
    if (!Number.isInteger(version) || version <= builtIn.version) {
      return void res.status(400).json({ error: `version must be an integer greater than ${builtIn.version}.` });
    }
    const check = validateTemplateSource(`${subject}\n${text}`);
    if (!check.ok) return void res.status(400).json({ error: check.errors.join(' '), errors: check.errors });

    const override = { id, version, active: body.active !== false, subject, body: text, updatedBy: adminUid(req), updatedAt: Date.now() };
    await db.collection('emailTemplates').doc(id).set(override, { merge: true });
    await db.collection('admin_audit_logs').add({ adminUid: adminUid(req), action: 'EMAIL_TEMPLATE_UPDATED', targetId: id, version, timestamp: Date.now() });
    res.json({ id, version, active: override.active });
  } catch (err) {
    handle(res, err);
  }
});

/** Preview only: renders with sample values, sends nothing. */
router.post('/email-templates/:id/preview', authenticate, founderAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const builtIn = builtInById(id);
    if (!builtIn) return void res.status(404).json({ error: 'Unknown template.' });
    const snap = await db.collection('emailTemplates').doc(id).get();
    const effective = resolveTemplate(builtIn, snap.exists ? (snap.data() as Partial<EmailTemplate>) : null);
    const rendered = renderEmail(effective, {
      'Driver Name': 'Sipho',
      'Document Name': 'driving licence',
      'Expiry Date': '2026-12-31',
      'Days Remaining': '7',
    });
    res.json({ subject: rendered.subject, textBody: rendered.textBody, htmlBody: rendered.htmlBody, version: rendered.templateVersion });
  } catch (err) {
    if (err instanceof Error && err.name === 'TemplateRenderError') return void res.status(400).json({ error: err.message });
    handle(res, err);
  }
});

// ─── Daily Challenge notifications, Email health & Scheduler monitoring ───────

router.get('/play/daily-notifications', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : undefined;
    res.json(await getDailyChallengeNotificationAdminReport(date));
  } catch (err) {
    handle(res, err);
  }
});

router.put('/play/daily-notifications', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = { updatedAt: Date.now(), updatedBy: adminUid(req) };
    if (typeof body.enabled === 'boolean') patch.dailyNotificationEnabled = body.enabled;
    if (typeof body.startHourLocal === 'number' && Number.isInteger(body.startHourLocal) && body.startHourLocal >= 0 && body.startHourLocal <= 23) {
      patch.dailyNotificationStartHour = body.startHourLocal;
    }
    if (typeof body.endHourLocal === 'number' && Number.isInteger(body.endHourLocal) && body.endHourLocal >= 1 && body.endHourLocal <= 24) {
      patch.dailyNotificationEndHour = body.endHourLocal;
    }
    await db.collection('platformConfig').doc('elitePlay').set(patch, { merge: true });
    res.json(await getDailyChallengeNotificationAdminReport());
  } catch (err) {
    handle(res, err);
  }
});

router.get('/email/status', authenticate, founderAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const logsSnap = await db.collection('emailDeliveryLogs').orderBy('updatedAt', 'desc').limit(30).get().catch(() => null);
    const logs = (logsSnap?.docs ?? []).map((d) => {
      const data = d.data() ?? {};
      return {
        logId: data.logId,
        status: data.status,
        provider: data.provider,
        toMasked: data.toMasked ?? null,
        subject: data.subject,
        attemptCount: data.attemptCount ?? 1,
        evidence: data.evidence ?? null,
        updatedAt: data.updatedAt ?? null,
      };
    });
    res.json({ provider: describeEmailProviderStatus(), recentLogs: logs });
  } catch (err) {
    handle(res, err);
  }
});

router.post('/email/events', authenticate, founderAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const event = String(body.event ?? '').toUpperCase();
    if (event !== 'DELIVERED' && event !== 'BOUNCED' && event !== 'COMPLAINED') {
      return void res.status(400).json({ error: 'event must be DELIVERED, BOUNCED, or COMPLAINED.' });
    }
    const result = await recordEmailProviderEvent({
      idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
      providerMessageId: typeof body.providerMessageId === 'string' ? body.providerMessageId : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
      event,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    res.json(result);
  } catch (err) {
    handle(res, err);
  }
});

router.get('/schedulers/runs', authenticate, contentAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const jobName = typeof req.query.jobName === 'string' ? req.query.jobName : undefined;
    const limit = Number(req.query.limit) || 30;
    res.json({ runs: await listRecentSchedulerRuns(jobName, limit) });
  } catch (err) {
    handle(res, err);
  }
});

export default router;
