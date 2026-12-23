import { Request, Response } from 'express';
import { db } from '../config/firebase';
import { collectAll } from '../services/firestoreScan';
import { parsePageRequest } from '../services/adminPagination';
import { assertActiveAdmin } from '../middleware/roles';
import {
  getWorkRestPolicy,
  upsertWorkRestPolicy,
  getWorkSessionSummary,
  recordWorkSessionEvent,
  submitVehicleInspection,
  getLatestInspection,
  createSafetyIncident,
  listSafetyIncidents,
  listMaintenanceReminders,
  addMaintenanceRecord,
  addDriverExpense,
  listDriverExpenses,
  getSavingsGoal,
  setSavingsGoal,
  getTaxDocumentPack,
  getAvailabilitySchedule,
  setAvailabilitySchedule,
  listScheduledTripOffers,
  getPickupIntelligence,
  listCompliments,
  getAchievements,
  listLearningContent,
  adminUpsertLearningContent,
  getSyncStatus,
  enqueueOfflineAction,
  getSecurityCentre,
  recordSecurityEvent,
  getUiStrings,
  adminListInspections,
  adminReviewInspection,
} from '../services/driverExperienceService';

function uid(req: Request): string | null {
  return (req as any).user?.uid ?? (req as any).uid ?? null;
}

async function assertAdmin(adminUid: string): Promise<boolean> {
  return assertActiveAdmin(adminUid, [
    'SUPER_ADMIN',
    'OPERATIONS_ADMIN',
    'SAFETY_OFFICER',
    'SUPPORT_ADMIN',
  ]);
}

export async function getWorkHours(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getWorkSessionSummary(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postWorkEvent(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await recordWorkSessionEvent(driverUid, req.body?.eventType, req.body?.meta));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function postInspection(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json({ inspection: await submitVehicleInspection(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getInspection(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ inspection: await getLatestInspection(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postSafetyIncident(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const body = { ...(req.body ?? {}) };
    if (!body.idempotencyKey && req.header('Idempotency-Key')) {
      body.idempotencyKey = req.header('Idempotency-Key');
    }
    res.status(201).json({ incident: await createSafetyIncident(driverUid, body) });
  } catch (e: any) {
    res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
}

export async function getSafetyIncidents(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ incidents: await listSafetyIncidents(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getMaintenance(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ reminders: await listMaintenanceReminders(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postMaintenance(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json({ record: await addMaintenanceRecord(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getExpenses(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ expenses: await listDriverExpenses(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postExpense(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json({ expense: await addDriverExpense(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getSavings(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getSavingsGoal(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function putSavings(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ goal: await setSavingsGoal(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getTaxPack(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getTaxDocumentPack(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getSchedule(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ schedule: await getAvailabilitySchedule(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function putSchedule(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ schedule: await setAvailabilitySchedule(driverUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getScheduledTrips(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await listScheduledTripOffers(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getPickupIntel(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getPickupIntelligence(String(req.params.tripId), driverUid));
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : (e?.message === 'Forbidden' ? 403 : 400);
    res.status(status).json({ error: e.message });
  }
}

export async function getCompliments(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ compliments: await listCompliments(driverUid) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getAchievementsHandler(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getAchievements(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getLearning(req: Request, res: Response) {
  if (!uid(req)) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json({ content: await listLearningContent() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function getSync(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getSyncStatus(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postOfflineAction(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(202).json(await enqueueOfflineAction(driverUid, req.body ?? {}));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getSecurity(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.json(await getSecurityCentre(driverUid));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
}

export async function postSecurityEvent(req: Request, res: Response) {
  const driverUid = uid(req);
  if (!driverUid) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    res.status(201).json({
      event: await recordSecurityEvent(driverUid, req.body?.eventType || 'GENERIC', req.body?.detail),
    });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function getLocale(req: Request, res: Response) {
  if (!uid(req)) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const locale = typeof req.query.locale === 'string' ? req.query.locale : 'en';
  res.json(getUiStrings(locale));
}

// Admin
export async function adminGetPolicy(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  res.json({ policy: await getWorkRestPolicy() });
}

export async function adminPutPolicy(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.json({ policy: await upsertWorkRestPolicy(adminUid, req.body ?? {}) });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminGetInspections(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  try {
    const out = await adminListInspections(status, parsePageRequest(req.query, { limit: 100 }));
    res.json({ inspections: out.rows, hasMore: out.hasMore, nextCursor: out.nextCursor, pageSize: out.pageSize });
  } catch (e: any) {
    res.status(e?.status === 400 ? 400 : 500).json({ error: e?.status === 400 ? e.message : 'Could not load inspections.' });
  }
}

export async function adminReviewInspectionHandler(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    res.json({
      inspection: await adminReviewInspection(
        adminUid,
        req.params.inspectionId,
        req.body?.decision,
        req.body?.notes
      ),
    });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminGetSafety(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  // Every driver safety incident, newest first, capped at 500 in the RESPONSE with total/truncated disclosed
  // (was: an arbitrary 100 with no indication that more existed).
  const docs = await collectAll(db.collection('driverSafetyIncidents'), { label: 'admin-driver-safety', ceiling: 50_000 });
  const all = docs.map((d) => d.data() as Record<string, any>).sort((a, b) => Number(b.createdAt ?? b.at ?? 0) - Number(a.createdAt ?? a.at ?? 0));
  res.json({ incidents: all.slice(0, 500), total: all.length, truncated: all.length > 500 });
}

export async function adminGetExpenses(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const snap = await db.collection('driverExpenses').limit(100).get();
  res.json({
    expenses: snap.docs.map((d) => {
      const x = d.data();
      return {
        expenseId: x.expenseId,
        driverUid: x.driverUid,
        category: x.category,
        amountCents: x.amountCents,
        incurredAt: x.incurredAt,
        hasEvidence: !!x.hasEvidence,
      };
    }),
  });
}

export async function adminPostLearning(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    const b = req.body ?? {};
    res.status(201).json({
      content: await adminUpsertLearningContent(adminUid, {
        title: String(b.title || ''),
        category: String(b.category || b.contentType || 'GENERAL'),
        body: String(b.body || b.summary || b.notes || ''),
      }),
    });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}

export async function adminGetLearning(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  res.json({ content: await listLearningContent() });
}

export async function adminGetSecurityEvents(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  try {
    const docs = await collectAll(db.collection('admin_audit_logs').where('action', '==', 'DRIVER_SECURITY_EVENT'), { label: 'admin-driver-security-events', ceiling: 50_000 });
    const all = docs.map((d) => d.data() as Record<string, any>).sort((a, b) => Number(b.timestamp ?? b.at ?? b.createdAt ?? 0) - Number(a.timestamp ?? a.at ?? a.createdAt ?? 0));
    res.json({ events: all.slice(0, 500), total: all.length, truncated: all.length > 500 });
  } catch (e: any) {
    res.status(500).json({ error: 'Security events could not be loaded.', code: 'SECURITY_EVENTS_READ_FAILED' });
  }
}

export async function adminGetSchedules(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  res.json({
    note: 'Schedules are stored per-driver under users/{uid}/availabilitySchedule. List by opening a driver profile.',
    schedules: [],
  });
}

export async function adminGetMaintenance(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  res.json({ note: 'Maintenance records are per-driver subcollections.', records: [] });
}

export async function adminGetAppreciationRules(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const snap = await db.collection('appreciationRewardRules').where('isActive', '==', true).limit(20).get();
  res.json({ rules: snap.docs.map((d) => d.data()) });
}

export async function adminPostAppreciationRule(req: Request, res: Response) {
  const adminUid = uid(req);
  if (!adminUid || !(await assertAdmin(adminUid))) { res.status(403).json({ error: 'Forbidden' }); return; }
  const id = require('crypto').randomBytes(8).toString('hex');
  const doc = {
    ruleId: id,
    title: String(req.body?.title || '').slice(0, 120),
    rewardCents: Math.max(0, Math.floor(Number(req.body?.rewardCents) || 0)),
    isActive: true,
    autoPay: false,
    createdByUid: adminUid,
    createdAt: Date.now(),
    note: 'Rewards never auto-pay without separate authorised settlement.',
  };
  await db.collection('appreciationRewardRules').doc(id).set(doc);
  res.status(201).json({ rule: doc });
}
