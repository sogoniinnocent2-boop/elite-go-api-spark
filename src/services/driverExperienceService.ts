/**
 * Elite Go — Driver Experience (Phases 1–5)
 * Work/rest, inspections, SOS, maintenance, expenses, savings,
 * tax packs, schedules, pickup intel, scheduled trips, appreciation,
 * achievements, learning, offline sync status, privacy/security.
 * No fake demand, no auto-payouts, no emergency dispatch claims.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { Query } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll, countOf } from './firestoreScan';
import { parsePageRequest, readPage, toPaged, type PageRequest, type Paged } from './adminPagination';
import { getDriverBalance, getDriverTransactions } from './ledgerService';

// ─── Work / rest policy ───────────────────────────────────────────────────────

export interface WorkRestPolicy {
  sessionCapHours: number;
  warningBeforeMinutes: number;
  /** When false (default), limits warn only — legal review required before mandatory enforcement */
  mandatoryRestEnabled: boolean;
  proposedRestHoursAfterCap: number;
  legalReviewNote: string;
  updatedAt: number;
  updatedByUid: string | null;
}

export const DEFAULT_WORK_REST_POLICY: WorkRestPolicy = {
  sessionCapHours: 12,
  warningBeforeMinutes: 60,
  mandatoryRestEnabled: false,
  proposedRestHoursAfterCap: 4,
  legalReviewNote:
    'Proposed rest duration is a platform draft only. Legal review of driver classification, vehicle type and applicable SA labour/road rules is required before enabling mandatoryRestEnabled.',
  updatedAt: 0,
  updatedByUid: null,
};

export async function getWorkRestPolicy(): Promise<WorkRestPolicy> {
  const snap = await db.collection('config').doc('driverWorkRestPolicy').get();
  if (!snap.exists) return { ...DEFAULT_WORK_REST_POLICY };
  return { ...DEFAULT_WORK_REST_POLICY, ...(snap.data() as Partial<WorkRestPolicy>) };
}

export async function upsertWorkRestPolicy(adminUid: string, body: Partial<WorkRestPolicy>) {
  const current = await getWorkRestPolicy();
  const next: WorkRestPolicy = {
    ...current,
    sessionCapHours: Math.min(24, Math.max(1, Number(body.sessionCapHours ?? current.sessionCapHours))),
    warningBeforeMinutes: Math.min(240, Math.max(5, Number(body.warningBeforeMinutes ?? current.warningBeforeMinutes))),
    mandatoryRestEnabled: body.mandatoryRestEnabled === true,
    proposedRestHoursAfterCap: Math.min(24, Math.max(1, Number(body.proposedRestHoursAfterCap ?? current.proposedRestHoursAfterCap))),
    legalReviewNote: DEFAULT_WORK_REST_POLICY.legalReviewNote,
    updatedAt: Date.now(),
    updatedByUid: adminUid,
  };
  await db.collection('config').doc('driverWorkRestPolicy').set(next);
  await db.collection('admin_audit_logs').add({
    action: 'UPSERT_WORK_REST_POLICY',
    adminUid,
    mandatoryRestEnabled: next.mandatoryRestEnabled,
    sessionCapHours: next.sessionCapHours,
    timestamp: FieldValue.serverTimestamp(),
  });
  return next;
}

export interface WorkSessionSummary {
  onlineMs: number;
  drivingMs: number;
  tripMs: number;
  breakMs: number;
  restMs: number;
  sessionStartedAt: number | null;
  lastEventAt: number;
  warnings: string[];
  canReceiveNewOffers: boolean;
  blockingReason: string | null;
  policy: WorkRestPolicy;
}

/**
 * Online heartbeats arrive every ~20 s. A longer silence means the app was killed or lost
 * connectivity while `isOnline` stayed true, so that span must not count as worked time.
 */
export const ONLINE_ACCRUAL_MAX_GAP_MS = 5 * 60 * 1000;

export function onlineAccrualMs(lastEventAt: number, now: number): number {
  if (!(lastEventAt > 0)) return 0;
  return Math.min(Math.max(0, now - lastEventAt), ONLINE_ACCRUAL_MAX_GAP_MS);
}

/** No heartbeat or event for at least the policy rest period counts as rest: the next session starts fresh. */
export function sessionResetByInactivity(lastEventAt: number, now: number, restHours: number): boolean {
  if (!(lastEventAt > 0) || !(restHours > 0)) return false;
  return now - lastEventAt >= restHours * 3600 * 1000;
}

function emptySession(): Omit<WorkSessionSummary, 'warnings' | 'canReceiveNewOffers' | 'blockingReason' | 'policy'> {
  return {
    onlineMs: 0,
    drivingMs: 0,
    tripMs: 0,
    breakMs: 0,
    restMs: 0,
    sessionStartedAt: null,
    lastEventAt: 0,
  };
}

export async function getWorkSessionSummary(driverUid: string): Promise<WorkSessionSummary> {
  const policy = await getWorkRestPolicy();
  const snap = await db.collection('users').doc(driverUid).get();
  const raw = (snap.data()?.workSession ?? emptySession()) as ReturnType<typeof emptySession>;
  const now = Date.now();
  const rested = sessionResetByInactivity(raw.lastEventAt, now, policy.proposedRestHoursAfterCap);
  const stored = rested
    ? { ...raw, onlineMs: 0, drivingMs: 0, tripMs: 0, sessionStartedAt: null }
    : raw;
  let onlineMs = stored.onlineMs ?? 0;
  // Accrue online time if currently online since lastEventAt
  if (!rested && snap.data()?.isOnline === true) {
    onlineMs += onlineAccrualMs(stored.lastEventAt, now);
  }
  const capMs = policy.sessionCapHours * 3600 * 1000;
  const warnMs = Math.max(0, capMs - policy.warningBeforeMinutes * 60 * 1000);
  const warnings: string[] = [];
  if (onlineMs >= warnMs && onlineMs < capMs) {
    warnings.push(
      `You're close to ${policy.sessionCapHours} hours online. Plan a rest break soon.`
    );
  }
  if (onlineMs >= capMs) {
    warnings.push(
      policy.mandatoryRestEnabled
        ? `You've been online for ${policy.sessionCapHours} hours. New trip offers are paused until you've rested for ${policy.proposedRestHoursAfterCap} hours.`
        : `You've been online for ${policy.sessionCapHours} hours. Please take a rest of about ${policy.proposedRestHoursAfterCap} hours before driving on.`
    );
  }
  const mustBlock = policy.mandatoryRestEnabled && onlineMs >= capMs;
  return {
    ...stored,
    onlineMs,
    warnings,
    canReceiveNewOffers: !mustBlock,
    blockingReason: mustBlock
      ? `You've reached ${policy.sessionCapHours} hours online. Rest for ${policy.proposedRestHoursAfterCap} hours before taking new trips.`
      : null,
    policy,
  };
}

export async function recordWorkSessionEvent(
  driverUid: string,
  eventType: 'ONLINE' | 'OFFLINE' | 'BREAK_START' | 'BREAK_END' | 'REST_START' | 'REST_END' | 'HEARTBEAT' | 'TRIP_DRIVE',
  meta?: Record<string, unknown>
) {
  const now = Date.now();
  const userRef = db.collection('users').doc(driverUid);
  const snap = await userRef.get();
  const prev = { ...emptySession(), ...(snap.data()?.workSession ?? {}) } as ReturnType<typeof emptySession> & {
    onBreak?: boolean;
    onRest?: boolean;
  };
  let onlineMs = prev.onlineMs ?? 0;
  let breakMs = prev.breakMs ?? 0;
  let restMs = prev.restMs ?? 0;
  let drivingMs = prev.drivingMs ?? 0;
  let tripMs = prev.tripMs ?? 0;
  let sessionStartedAt = prev.sessionStartedAt;
  const policy = await getWorkRestPolicy();
  if (sessionResetByInactivity(prev.lastEventAt, now, policy.proposedRestHoursAfterCap)) {
    onlineMs = 0;
    drivingMs = 0;
    tripMs = 0;
    sessionStartedAt = null;
    if (prev.onRest) restMs += Math.max(0, now - prev.lastEventAt);
  } else if (prev.lastEventAt > 0) {
    const delta = Math.max(0, now - prev.lastEventAt);
    if (snap.data()?.isOnline === true && !prev.onBreak && !prev.onRest) {
      onlineMs += onlineAccrualMs(prev.lastEventAt, now);
    }
    if (prev.onBreak) breakMs += delta;
    if (prev.onRest) restMs += delta;
  }
  let onBreak = !!prev.onBreak;
  let onRest = !!prev.onRest;
  if (eventType === 'ONLINE') {
    sessionStartedAt = sessionStartedAt ?? now;
    onBreak = false;
  }
  if (eventType === 'BREAK_START') onBreak = true;
  if (eventType === 'BREAK_END') onBreak = false;
  if (eventType === 'REST_START') {
    onRest = true;
    onBreak = false;
  }
  if (eventType === 'REST_END') {
    onRest = false;
    // Rest clears accrued online session for mandatory restart
    onlineMs = 0;
    sessionStartedAt = now;
  }
  if (eventType === 'TRIP_DRIVE' && typeof meta?.deltaMs === 'number') {
    drivingMs += Math.max(0, meta.deltaMs as number);
    tripMs += Math.max(0, meta.deltaMs as number);
  }

  const workSession = {
    onlineMs,
    drivingMs,
    tripMs,
    breakMs,
    restMs,
    sessionStartedAt,
    lastEventAt: now,
    onBreak,
    onRest,
  };
  await userRef.set({ workSession }, { merge: true });
  await db.collection('users').doc(driverUid).collection('workSessionEvents').add({
    eventType,
    at: now,
    meta: meta ?? null,
  });
  return getWorkSessionSummary(driverUid);
}

// ─── Pre-trip inspection ──────────────────────────────────────────────────────

export async function submitVehicleInspection(
  driverUid: string,
  body: {
    checklist: Record<string, boolean>;
    defects: string[];
    odometerKm?: number;
    notes?: string;
  }
) {
  const defects = (body.defects ?? []).map((d) => String(d).slice(0, 200)).filter(Boolean);
  const checklist = body.checklist ?? {};
  const required = ['tyres', 'lights', 'brakes', 'mirrors', 'fluids', 'licenceDisc'];
  const missing = required.filter((k) => checklist[k] !== true && checklist[k] !== false);
  if (missing.length) throw new Error(`Checklist incomplete: ${missing.join(', ')}`);
  const failedItems = required.filter((k) => checklist[k] === false);
  const roadworthy = defects.length === 0 && failedItems.length === 0;
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    inspectionId: id,
    driverUid,
    checklist,
    defects,
    failedItems,
    odometerKm: typeof body.odometerKm === 'number' ? body.odometerKm : null,
    notes: (body.notes ?? '').slice(0, 1000),
    roadworthyDeclared: roadworthy,
    status: roadworthy ? 'PASSED' : 'DEFECTS_REPORTED',
    createdAt: Date.now(),
    reviewedAt: null,
    reviewDecision: null,
  };
  await db.collection('vehicleInspections').doc(id).set(doc);
  await db.collection('users').doc(driverUid).set(
    {
      lastVehicleInspection: {
        inspectionId: id,
        at: doc.createdAt,
        roadworthyDeclared: roadworthy,
        status: doc.status,
      },
    },
    { merge: true }
  );
  return doc;
}

export async function getLatestInspection(driverUid: string) {
  const snap = await db
    .collection('vehicleInspections')
    .where('driverUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get()
    .catch(async () => {
      const all = await db.collection('vehicleInspections').where('driverUid', '==', driverUid).limit(20).get();
      const docs = all.docs.sort((a, b) => (b.data().createdAt ?? 0) - (a.data().createdAt ?? 0)).slice(0, 1);
      return { docs, empty: docs.length === 0 };
    });
  return snap.docs.length === 0 ? null : snap.docs[0].data();
}

// ─── SOS / safety (no dispatch) ───────────────────────────────────────────────

export async function createSafetyIncident(
  driverUid: string,
  body: {
    category: string;
    description: string;
    tripId?: string | null;
    severity?: string;
    sourceContext?: string;
    idempotencyKey?: string | null;
  }
) {
  const { buildValidatedDriverSafetyIncident } = await import('../safety/safetyReportService');
  const { createSafetyLinkedSupportCase } = await import('../safety/safetyReportService');
  const validated = await buildValidatedDriverSafetyIncident(driverUid, body);

  const id = crypto.randomBytes(10).toString('hex');
  const now = Date.now();
  const doc = {
    incidentId: id,
    driverUid,
    ...validated,
    sourceContext: body.sourceContext || 'DRIVER_SAFETY_CENTRE',
    status: 'OPEN',
    createdAt: now,
    updatedAt: now,
  };
  await db.collection('driverSafetyIncidents').doc(id).set(doc);

  // Also open a support_cases row so admin desks share one workflow.
  try {
    const support = await createSafetyLinkedSupportCase({
      reporterUid: driverUid,
      reporterRole: 'DRIVER',
      category: validated.category,
      subject: `Safety report: ${validated.categoryLabel}`,
      description: validated.description,
      tripId: validated.tripId,
      sourceContext: body.sourceContext || 'DRIVER_SAFETY_CENTRE',
      idempotencyKey: body.idempotencyKey ? `drv-safety-${body.idempotencyKey}` : `drv-safety-inc-${id}`,
      requireSafetyCategory: true,
      type: 'SAFETY_REPORT',
    });
    (doc as any).supportCaseId = support.caseId;
    (doc as any).referenceNumber = support.referenceNumber;
    await db.collection('driverSafetyIncidents').doc(id).set(
      { supportCaseId: support.caseId, referenceNumber: support.referenceNumber, updatedAt: Date.now() },
      { merge: true }
    );
  } catch {
    // Incident record remains even if support case write fails.
  }

  return doc;
}

export async function listSafetyIncidents(driverUid: string) {
  const snap = await db
    .collection('driverSafetyIncidents')
    .where('driverUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(40)
    .get()
    .catch(async () => {
      const all = await db.collection('driverSafetyIncidents').where('driverUid', '==', driverUid).limit(40).get();
      return { docs: all.docs };
    });
  return snap.docs.map((d) => d.data());
}

// ─── Maintenance ──────────────────────────────────────────────────────────────

export async function listMaintenanceReminders(driverUid: string) {
  const snap = await db.collection('users').doc(driverUid).collection('maintenanceReminders').limit(30).get();
  const items = snap.docs.map((d) => ({ reminderId: d.id, ...d.data() }));
  if (items.length) return items;
  // Seed guidance-only defaults (not invented service history)
  return [
    {
      reminderId: 'licence_disc',
      title: 'Licence disc',
      cadence: 'Check expiry on windscreen disc',
      status: 'GUIDANCE',
      note: 'No automated expiry on file — update vehicle documents when renewed.',
    },
    {
      reminderId: 'service_interval',
      title: 'Vehicle service',
      cadence: 'Follow manufacturer schedule',
      status: 'GUIDANCE',
      note: 'Log services under maintenance records when performed.',
    },
  ];
}

export async function addMaintenanceRecord(
  driverUid: string,
  body: { title: string; performedAt: number; odometerKm?: number; notes?: string; costCents?: number }
) {
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    recordId: id,
    driverUid,
    title: (body.title || 'Service').slice(0, 120),
    performedAt: body.performedAt || Date.now(),
    odometerKm: body.odometerKm ?? null,
    notes: (body.notes ?? '').slice(0, 1000),
    costCents: Number.isInteger(body.costCents) ? body.costCents : null,
    createdAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('maintenanceRecords').doc(id).set(doc);
  return doc;
}

// ─── Expenses & savings (separate from ledger) ────────────────────────────────

export async function addDriverExpense(
  driverUid: string,
  body: {
    category: string;
    amountCents: number;
    incurredAt: number;
    notes?: string;
    evidenceStoragePath?: string | null;
  }
) {
  if (!Number.isInteger(body.amountCents) || body.amountCents <= 0) {
    throw new Error('amountCents must be a positive integer.');
  }
  if (body.evidenceStoragePath && !String(body.evidenceStoragePath).startsWith(`driver_expenses/${driverUid}/`)) {
    throw new Error('evidenceStoragePath must be under driver_expenses/{uid}/');
  }
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    expenseId: id,
    driverUid,
    category: (body.category || 'FUEL').slice(0, 40),
    amountCents: body.amountCents,
    incurredAt: body.incurredAt || Date.now(),
    notes: (body.notes ?? '').slice(0, 500),
    evidenceStoragePath: body.evidenceStoragePath ?? null,
    hasEvidence: !!body.evidenceStoragePath,
    createdAt: Date.now(),
    accountingNote: 'Personal expense log — not a Stage 6 ledger transaction.',
  };
  await db.collection('driverExpenses').doc(id).set(doc);
  return doc;
}

export async function listDriverExpenses(driverUid: string, limitN = 50) {
  const snap = await db
    .collection('driverExpenses')
    .where('driverUid', '==', driverUid)
    .orderBy('incurredAt', 'desc')
    .limit(limitN)
    .get()
    .catch(async () => {
      const all = await db.collection('driverExpenses').where('driverUid', '==', driverUid).limit(limitN).get();
      return { docs: all.docs };
    });
  return snap.docs.map((d) => {
    const x = d.data();
    return {
      expenseId: x.expenseId,
      category: x.category,
      amountCents: x.amountCents,
      incurredAt: x.incurredAt,
      notes: x.notes,
      hasEvidence: !!x.hasEvidence,
      accountingNote: x.accountingNote,
    };
  });
}

export async function getSavingsGoal(driverUid: string) {
  const snap = await db.collection('users').doc(driverUid).collection('savingsGoals').doc('default').get();
  const goal = snap.exists
    ? snap.data()!
    : { targetCents: 0, label: '', enabled: false, updatedAt: 0, autoDeduct: false };
  const wallet = await getDriverBalance(driverUid);
  return {
    goal: {
      targetCents: goal.targetCents ?? 0,
      label: goal.label ?? '',
      enabled: !!goal.enabled,
      autoDeduct: false, // never automatic
      updatedAt: goal.updatedAt ?? 0,
    },
    progress: {
      availableBalanceCents: wallet.availableBalanceCents,
      note: 'Progress uses available (settled) ledger balance only. No automatic savings deductions.',
    },
  };
}

export async function setSavingsGoal(
  driverUid: string,
  body: { targetCents?: number; label?: string; enabled?: boolean }
) {
  const doc = {
    targetCents: Math.max(0, Math.floor(body.targetCents ?? 0)),
    label: (body.label ?? '').slice(0, 80),
    enabled: !!body.enabled,
    autoDeduct: false,
    updatedAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('savingsGoals').doc('default').set(doc);
  return doc;
}

export async function getTaxDocumentPack(driverUid: string) {
  const txs = await getDriverTransactions(driverUid, 500);
  const wallet = await getDriverBalance(driverUid);
  const expenses = await listDriverExpenses(driverUid, 200);
  const year = new Date().getFullYear();
  let gross = 0;
  let commission = 0;
  let tips = 0;
  for (const t of txs) {
    const y = new Date(t.createdAt).getFullYear();
    if (y !== year || t.status === 'REVERSED') continue;
    if (t.type === 'TRIP_EARNING') gross += t.amountCents;
    if (t.type === 'PLATFORM_COMMISSION') commission += Math.abs(t.amountCents);
    if (t.type === 'TIP_CREDIT') tips += t.amountCents;
  }
  const expenseTotal = expenses.reduce((s, e) => s + (e.amountCents || 0), 0);
  return {
    year,
    currency: 'ZAR',
    ledger: {
      grossTripEarningsCents: gross,
      platformCommissionCents: commission,
      tipsCents: tips,
      availableBalanceCents: wallet.availableBalanceCents,
      pendingBalanceCents: wallet.pendingBalanceCents,
      source: 'Stage 6 ledger',
    },
    personalExpensesCents: expenseTotal,
    disclaimer:
      'This pack summarises platform ledger figures and your personal expense log. It is not verified tax advice. Consult a registered tax practitioner for SARS filings.',
  };
}

// ─── Work planner / schedules ─────────────────────────────────────────────────

export async function getAvailabilitySchedule(driverUid: string) {
  const snap = await db.collection('users').doc(driverUid).collection('availabilitySchedule').doc('weekly').get();
  return snap.exists
    ? snap.data()
    : {
        timezone: 'Africa/Johannesburg',
        slots: [],
        updatedAt: 0,
        note: 'No schedule saved. Slots are preferences only until a trip is assigned.',
      };
}

export async function setAvailabilitySchedule(
  driverUid: string,
  body: { slots: Array<{ day: number; startHour: number; endHour: number }> }
) {
  const slots = (body.slots ?? [])
    .filter((s) => s.day >= 0 && s.day <= 6 && s.startHour >= 0 && s.endHour <= 24 && s.startHour < s.endHour)
    .slice(0, 21)
    .map((s) => ({
      day: Math.floor(s.day),
      startHour: Math.floor(s.startHour),
      endHour: Math.floor(s.endHour),
    }));
  // Conflict check: overlapping same day
  for (let d = 0; d <= 6; d++) {
    const daySlots = slots.filter((s) => s.day === d).sort((a, b) => a.startHour - b.startHour);
    for (let i = 1; i < daySlots.length; i++) {
      if (daySlots[i].startHour < daySlots[i - 1].endHour) {
        throw new Error('Overlapping availability slots on the same day are not allowed.');
      }
    }
  }
  const doc = {
    timezone: 'Africa/Johannesburg',
    slots,
    updatedAt: Date.now(),
    note: 'Schedule preferences only — does not invent bookings.',
  };
  await db.collection('users').doc(driverUid).collection('availabilitySchedule').doc('weekly').set(doc);
  return doc;
}

// ─── Scheduled / airport trips ────────────────────────────────────────────────

export async function listScheduledTripOffers(driverUid: string) {
  const now = Date.now();
  // Every SCHEDULED trip is considered (was: an arbitrary 50 platform-wide, hiding offers); failures are not swallowed to "no offers".
  const snap = { docs: await collectAll(db.collection('trips').where('status', '==', 'SCHEDULED'), { label: 'scheduled-trip-offers', ceiling: 50_000 }) };

  const offers = [];
  for (const doc of snap.docs) {
    const t = doc.data();
    if (t.driverUid && t.driverUid !== driverUid) continue;
    const scheduledFor = typeof t.scheduledFor === 'number' ? t.scheduledFor : null;
    if (scheduledFor != null && scheduledFor < now - 3600000) continue;
    offers.push({
      tripId: doc.id,
      bookingType: t.bookingType === 'AIRPORT' ? 'AIRPORT' : 'SCHEDULED',
      status: t.status,
      confirmationState: t.driverUid === driverUid ? 'ASSIGNED' : 'REQUEST',
      scheduledFor,
      pickupAddress: t.pickupLocation?.address ?? '',
      destinationAddress: t.destination?.address ?? '',
      fareEstimateCents: t.fareEstimateCents ?? null,
      airportCode: t.airportCode ?? null,
      note: 'Confirmed only when assigned. No invented airport queues.',
    });
  }
  return { offers, generatedAt: now };
}

// ─── Pickup intelligence ──────────────────────────────────────────────────────

export async function getPickupIntelligence(tripId: string, driverUid: string) {
  const snap = await db.collection('trips').doc(tripId).get();
  if (!snap.exists) throw new Error('Trip not found');
  const t = snap.data()!;
  // Assigned driver only — never expose passenger instructions to arbitrary drivers via tripId.
  if (!t.driverUid || t.driverUid !== driverUid) {
    const err: any = new Error('Forbidden');
    err.status = 403;
    throw err;
  }
  return {
    tripId,
    pickupNotes: t.pickupLocation?.pickupNotes || t.pickupNotes || null,
    passengerInstructions: t.passengerInstructions || null,
    buildingAccess: t.buildingAccess || null,
    flightNumber: t.flightNumber || null,
    available: !!(t.pickupLocation?.pickupNotes || t.passengerInstructions || t.buildingAccess || t.flightNumber),
    note: 'Only passenger-provided instructions are shown. Missing fields are unavailable — not invented.',
  };
}

// ─── Transparent offer enrichment ─────────────────────────────────────────────

export function enrichOfferBreakdown(offer: {
  fareEstimate: number;
  fareEstimateCents: number | null;
  commissionRatePercent: number | null;
  pickupDistanceKm: number;
  distanceKm: number | null;
  destinationAddress: string;
}) {
  const fareCents =
    offer.fareEstimateCents != null
      ? offer.fareEstimateCents
      : Math.round((offer.fareEstimate || 0) * 100);
  const rate = offer.commissionRatePercent ?? null;
  const commissionCents = rate != null ? Math.round((fareCents * rate) / 100) : null;
  const driverNetCents = commissionCents != null ? fareCents - commissionCents : null;
  return {
    pickupDistanceKm: offer.pickupDistanceKm,
    journeyDistanceKm: offer.distanceKm,
    journeyDistanceIsEstimate: offer.distanceKm == null,
    destinationArea: (offer.destinationAddress || '').split(',')[0].slice(0, 48) || null,
    fareBreakdown: {
      grossFareCents: fareCents,
      commissionRatePercent: rate,
      estimatedCommissionCents: commissionCents,
      estimatedDriverNetCents: driverNetCents,
      note:
        rate == null
          ? 'Commission rate not locked on this offer yet.'
          : 'Estimate before accept. Final figures settle via Stage 6 ledger after completion.',
    },
  };
}

// ─── Appreciation & achievements ──────────────────────────────────────────────

export async function listCompliments(driverUid: string) {
  const snap = await db
    .collection('driverCompliments')
    .where('driverUid', '==', driverUid)
    .orderBy('createdAt', 'desc')
    .limit(40)
    .get()
    .catch(async () => {
      const all = await db.collection('driverCompliments').where('driverUid', '==', driverUid).limit(40).get();
      return { docs: all.docs };
    });
  return snap.docs.map((d) => d.data());
}

export async function getAchievements(driverUid: string) {
  // Exact count (was: size of a 200-row page).
  const completed = await countOf(db.collection('trips').where('driverUid', '==', driverUid).where('status', '==', 'COMPLETED'));
  const milestones = [
    { id: 'first_trip', title: 'First completed trip', threshold: 1 },
    { id: 'trips_10', title: '10 completed trips', threshold: 10 },
    { id: 'trips_50', title: '50 completed trips', threshold: 50 },
    { id: 'trips_100', title: '100 completed trips', threshold: 100 },
  ];
  return {
    completedTrips: completed,
    achievements: milestones.map((m) => ({
      ...m,
      unlocked: completed >= m.threshold,
      unlockedAt: completed >= m.threshold ? 'verified_from_completed_trips' : null,
    })),
    rewardNote: 'Achievements unlock recognition only. Cash rewards require Admin rule + eligibility — never auto-paid.',
  };
}

// ─── Learning centre ──────────────────────────────────────────────────────────

export async function listLearningContent() {
  const snap = await db
    .collection('driverLearningContent')
    .where('isActive', '==', true)
    .orderBy('createdAt', 'desc')
    .limit(40)
    .get()
    .catch(async () => {
      const all = await db.collection('driverLearningContent').where('isActive', '==', true).limit(40).get();
      return { docs: all.docs };
    });
  if (snap.docs.length > 0) return snap.docs.map((d) => d.data());
  // Built-in curated guidance (static platform content — not invented personalised stats)
  return [
    {
      contentId: 'safety_basics',
      title: 'Driver safety basics',
      category: 'SAFETY',
      body: 'Keep doors locked when waiting and share trip status with a trusted contact. Elite Go does not contact the police or an ambulance. If you are in danger, call 10111 or 112.',
      isActive: true,
    },
    {
      contentId: 'platform_earnings',
      title: 'Understanding pending vs available earnings',
      category: 'FINANCE',
      body: 'Pending balances are not withdrawable until electronic settlement. Cash commission owed is not driver funds. Statements come from the Stage 6 ledger.',
      isActive: true,
    },
    {
      contentId: 'community_guidelines',
      title: 'Community guidelines',
      category: 'COMMUNITY',
      body: 'Elite Go learning content is moderated. There is no unmoderated public driver chat in this release.',
      isActive: true,
    },
  ];
}

export async function adminUpsertLearningContent(adminUid: string, body: { title: string; category: string; body: string }) {
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    contentId: id,
    title: body.title.slice(0, 120),
    category: (body.category || 'GENERAL').slice(0, 40),
    body: body.body.slice(0, 8000),
    isActive: true,
    createdByUid: adminUid,
    createdAt: Date.now(),
  };
  await db.collection('driverLearningContent').doc(id).set(doc);
  return doc;
}

// ─── Offline / sync status ────────────────────────────────────────────────────

export async function getSyncStatus(driverUid: string) {
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  return {
    serverTime: Date.now(),
    lastHeartbeat: user.lastHeartbeat ?? null,
    lastKnownLocationAt: user.lastKnownLocation?.updatedAt ?? null,
    pendingOfflineActions: user.pendingOfflineActionsCount ?? 0,
    note: 'Offline trip mutations are never reported as server-success until acknowledged by the API.',
  };
}

export async function enqueueOfflineAction(
  driverUid: string,
  body: { actionType: string; payload: Record<string, unknown>; clientActionId: string }
) {
  const id = (body.clientActionId || '').trim().slice(0, 64);
  if (!id) throw new Error('clientActionId required for idempotency');
  const ref = db.collection('users').doc(driverUid).collection('offlineActionQueue').doc(id);
  const existing = await ref.get();
  if (existing.exists) {
    return { status: 'DUPLICATE', action: existing.data(), serverAck: false };
  }
  const doc = {
    clientActionId: id,
    actionType: (body.actionType || '').slice(0, 60),
    payload: body.payload ?? {},
    status: 'QUEUED',
    serverAck: false,
    createdAt: Date.now(),
    note: 'Queued for processing — not yet applied on server.',
  };
  await ref.set(doc);
  return { status: 'QUEUED', action: doc, serverAck: false };
}

// ─── Privacy / security ───────────────────────────────────────────────────────

export async function getSecurityCentre(driverUid: string) {
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  const events = await db
    .collection('users')
    .doc(driverUid)
    .collection('securityEvents')
    .orderBy('at', 'desc')
    .limit(20)
    .get()
    .catch(async () => ({ docs: [] as any[] }));

  return {
    email: user.email ?? null,
    phone: user.phone ?? null,
    verificationStatus: user.verificationStatus ?? null,
    lastLoginAt: user.lastLoginAt ?? null,
    sessionsNote: 'Full device-session listing requires Firebase Auth session APIs; show last-login metadata only here.',
    recentEvents: events.docs.map((d: any) => d.data()),
    documentAccess: 'Private documents are owner-only via authenticated Storage paths — never public URLs.',
  };
}

export async function recordSecurityEvent(driverUid: string, eventType: string, detail?: string) {
  const doc = {
    eventType: eventType.slice(0, 60),
    detail: (detail ?? '').slice(0, 500),
    at: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('securityEvents').add(doc);
  await db.collection('admin_audit_logs').add({
    action: 'DRIVER_SECURITY_EVENT',
    driverUid,
    eventType: doc.eventType,
    timestamp: FieldValue.serverTimestamp(),
  });
  return doc;
}

// ─── Localisation catalogue ───────────────────────────────────────────────────

export const SUPPORTED_UI_LOCALES = ['en', 'zu', 'tn', 'st', 'xh'] as const;

export function getUiStrings(locale: string) {
  const lang = (SUPPORTED_UI_LOCALES as readonly string[]).includes(locale) ? locale : 'en';
  const catalog: Record<string, Record<string, string>> = {
    en: {
      home: 'Home',
      trips: 'Trips',
      map: 'Map',
      earnings: 'Earnings',
      more: 'More',
      goOnline: 'Go online',
      goOffline: 'Go offline',
      safetyCentre: 'Safety centre',
      workHours: 'Work hours',
      unavailable: 'Unavailable',
    },
    zu: {
      home: 'Ikhaya',
      trips: 'Uhambo',
      map: 'Imephu',
      earnings: 'Imali',
      more: 'Okuningi',
      goOnline: 'Vula ku-inthanethi',
      goOffline: 'Vala ku-inthanethi',
      safetyCentre: 'Isikhungo sokuphepha',
      workHours: 'Amahora omsebenzi',
      unavailable: 'Akutholakali',
    },
    tn: {
      home: 'Gae',
      trips: 'Ditsela',
      map: 'Mmapa',
      earnings: 'Madi',
      more: 'Go feta',
      goOnline: 'Tsena mo inthaneteng',
      goOffline: 'Tswa mo inthaneteng',
      safetyCentre: 'Lefelo la pabalesego',
      workHours: 'Diura tsa tiro',
      unavailable: 'Ga e yo',
    },
    st: {
      home: 'Hae',
      trips: 'Maeto',
      map: 'Mmapa',
      earnings: 'Chelete',
      more: 'Tse ding',
      goOnline: 'Kena inthaneteng',
      goOffline: 'Tloha inthaneteng',
      safetyCentre: 'Setsbi sa polokeho',
      workHours: 'Dihora tsa mosebetsi',
      unavailable: 'Ha e fumanehe',
    },
    xh: {
      home: 'Ikhaya',
      trips: 'Uhambo',
      map: 'Imephu',
      earnings: 'Imali',
      more: 'Okungakumbi',
      goOnline: 'Vula kwi-intanethi',
      goOffline: 'Vala kwi-intanethi',
      safetyCentre: 'Iziko lokhuseleko',
      workHours: 'Iiyure zomsebenzi',
      unavailable: 'Ayifumaneki',
    },
  };
  return {
    locale: lang,
    supportedLocales: SUPPORTED_UI_LOCALES,
    strings: catalog[lang],
    note: 'Professionally drafted UI strings for core navigation. Expand via Admin content over time.',
  };
}

// ─── Admin list helpers ───────────────────────────────────────────────────────

export async function adminListInspections(status?: string, page?: PageRequest): Promise<Paged<any>> {
  // Status is filtered by the database (a filter applied after a capped read would hide matching rows on later pages).
  let base: Query = db.collection('vehicleInspections');
  if (status) base = base.where('status', '==', status);
  const p = await readPage(base, page ?? parsePageRequest({}, { limit: 100 }));
  const rows = p.docs.map((d) => d.data()).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return toPaged(p, rows);
}

export async function adminReviewInspection(
  adminUid: string,
  inspectionId: string,
  decision: 'APPROVED' | 'REJECTED',
  notes?: string
) {
  const ref = db.collection('vehicleInspections').doc(inspectionId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Inspection not found');
  await ref.set(
    {
      reviewDecision: decision,
      reviewedAt: Date.now(),
      reviewedByUid: adminUid,
      reviewNotes: (notes ?? '').slice(0, 500),
      status: decision === 'APPROVED' ? 'REVIEW_APPROVED' : 'REVIEW_REJECTED',
    },
    { merge: true }
  );
  await db.collection('admin_audit_logs').add({
    action: 'REVIEW_VEHICLE_INSPECTION',
    adminUid,
    inspectionId,
    decision,
    timestamp: FieldValue.serverTimestamp(),
  });
  return (await ref.get()).data();
}
