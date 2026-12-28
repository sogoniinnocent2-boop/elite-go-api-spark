/**
 * Administration for ELITE PICKUP HOURS, ELITE PLAY content and EMAIL TEMPLATES.
 * Every write is role-gated (requireRole) and recorded in admin_audit_logs.
 */

import { Router, Response } from 'express';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth';
import { requireRole } from '../middleware/authorization';
import { db } from '../config/firebase';
import { getPickupHoursConfig, setPickupHoursConfig } from '../services/pickupHoursService';
import { PlayError, upsertQuestion } from '../services/elitePlay/elitePlayService';
import { getDailyChallengeNotificationAdminReport } from '../services/elitePlay/dailyChallengeNotificationService';
import {
  describeEmailProviderStatus,
  listEmailDeliveryLogs,
  recordEmailProviderEvent,
  retryEmailDelivery,
  sendEmailWithRetry,
} from '../services/emailService';
import { renderEliteEmail } from '../services/eliteEmailTemplate';
import { mailboxPassword, mailboxUser, SMTP_MAILBOXES, type SmtpMailboxId } from '../services/smtpMailboxes';
import { probeSmtpMailbox } from '../services/smtpClient';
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
const emailOpsAdmin = requireRole(['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN']);

function adminUid(req: AuthenticatedRequest): string {
  return req.uid || req.user?.uid || 'unknown';
}

function handle(res: Response, err: unknown): void {
  if (err instanceof PlayError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const status = Number((err as { status?: number })?.status || 0);
  if (status >= 400 && status < 600) {
    res.status(status).json({ error: (err as { message?: string }).message || 'Request failed.' });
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
    if (body.minTaxiVehicleYear !== undefined && typeof body.minTaxiVehicleYear !== 'number') {
      return void res.status(400).json({ error: 'minTaxiVehicleYear must be a number.' });
    }
    if (body.insuranceRequiredDefault !== undefined && typeof body.insuranceRequiredDefault !== 'boolean') {
      return void res.status(400).json({ error: 'insuranceRequiredDefault must be a boolean.' });
    }
    res.json(
      await setVehiclePolicyConfig(
        {
          minVehicleYear: minVehicleYear as number | undefined,
          minTaxiVehicleYear: body.minTaxiVehicleYear as number | undefined,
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
    const snap = await db.collection('elitePlayQuestions').limit(500).get();
    res.json({ questions: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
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

router.get('/email/status', authenticate, emailOpsAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const limit = Number(req.query.limit) || 50;
    const logs = await listEmailDeliveryLogs(limit).catch(() => []);
    res.json({
      provider: describeEmailProviderStatus(),
      recentLogs: logs,
      note: 'SMTP_ACCEPTED means the mail server accepted the message. It is not inbox delivery. OTP values and mailbox passwords are never returned.',
    });
  } catch (err) {
    handle(res, err);
  }
});

router.post('/email/logs/:logId/retry', authenticate, emailOpsAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const log = await retryEmailDelivery(String(req.params.logId || ''));
    res.json({
      logId: log.logId,
      status: log.status,
      evidence: log.evidence,
      errorMessage: log.errorMessage,
      note: 'Retry requested. SMTP acceptance is not inbox delivery.',
    });
  } catch (err) {
    handle(res, err);
  }
});

router.post('/email/smtp-probe', authenticate, founderAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const mailbox = String(req.body?.mailbox || 'noreply') as SmtpMailboxId;
    if (!SMTP_MAILBOXES[mailbox]) {
      return void res.status(400).json({ error: 'Unknown mailbox.' });
    }
    if (!mailboxPassword(mailbox)) {
      return void res.status(409).json({
        accepted: false,
        mailbox,
        evidence: 'SMTP_MAILBOX_UNCONFIGURED',
        message: 'Mailbox password is not configured. No probe was sent.',
      });
    }
    const result = await probeSmtpMailbox(mailboxUser(mailbox), mailboxPassword(mailbox));
    res.json({
      mailbox,
      accepted: result.accepted,
      evidence: result.evidence,
      errorMessage: result.errorMessage,
      note: 'A probe authenticates to SMTP and does not send mail. Authentication is not proof that a later message reached an inbox.',
    });
  } catch (err) {
    handle(res, err);
  }
});

router.post('/email/self-test', authenticate, founderAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const testRunId = String(req.body?.testRunId || `staging-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (testRunId.length < 8) {
      return void res.status(400).json({ error: 'testRunId must be at least 8 characters.' });
    }
    const results: Array<Record<string, string | null>> = [];
    for (const mailbox of Object.keys(SMTP_MAILBOXES) as SmtpMailboxId[]) {
      const box = SMTP_MAILBOXES[mailbox];
      const rendered = renderEliteEmail({
        heading: 'Elite Go mailbox self-test',
        intro: `This staging self-test was sent from ${box.address} to the same departmental mailbox.`,
        bodyText:
          'HTML and plain-text parts are both included. SMTP acceptance is not inbox delivery. This message is not an OTP, password reset, or payment confirmation.',
        footnote: 'Authorised staging mailbox self-test. Do not treat this as a customer transaction.',
      });
      const log = await sendEmailWithRetry({
        to: box.address,
        subject: `Elite Go staging self-test · ${mailbox}`,
        textBody: rendered.textBody,
        htmlBody: rendered.htmlBody,
        idempotencyKey: `mailbox-self-test:${testRunId}:${mailbox}`,
        mailbox,
        metadata: {
          eventType: 'MAILBOX_SELF_TEST',
          audience: 'ADMIN',
          mailbox,
          from: box.address,
          relatedId: testRunId,
          sensitive: '0',
        },
      });
      results.push({
        mailbox,
        from: box.address,
        to: box.address,
        status: log.status,
        evidence: log.evidence,
        providerMessageId: log.providerMessageId,
        errorMessage: log.errorMessage,
      });
    }
    res.json({
      testRunId,
      results,
      note: 'SMTP_ACCEPTED means the departmental mail server accepted the message. Inbox delivery requires a later IMAP or provider receipt. Passwords are never returned.',
    });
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
