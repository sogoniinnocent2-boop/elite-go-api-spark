/**
 * ELITE DOCUMENT ALERTS — Firestore-backed scheduler, renewal and enforcement.
 *
 * - Reminders: one push + one email per driver, document and expiry date for the most urgent
 *   interval that applies. Each delivery is claimed in a Firestore transaction first.
 * - Enforcement: an expired MANDATORY, VERIFIED document restricts the driver. New assignments are
 *   already blocked by the eligibility gate in dispatch. Here the driver is taken offline, but never
 *   mid-trip: an active trip is completed first and the restriction is recorded for after it ends.
 */

import { admin, db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { ACTIVE_DRIVER_STATUSES } from './tripLifecycle';
import { loadDriverDiscs } from './driverOnlineEligibility';
import { sendNotificationToUser } from './notificationService';
import { sendEmailWithRetry, type EmailProvider } from './emailService';
import {
  DEFAULT_REMINDER_INTERVALS_DAYS,
  DOCUMENT_LABELS,
  documentIdempotencyKey,
  documentPushCopy,
  documentReminderId,
  planDocumentAlert,
  type DocumentKind,
  type DocumentPlan,
  type DocumentSnapshot,
  type ReminderLevel,
} from './documentExpiryPolicy';
import {
  DOCUMENT_EMAIL_TEMPLATES,
  DOCUMENT_TEMPLATE_IDS,
  documentDisplayName,
  renderEmail,
  resolveTemplate,
  type EmailTemplate,
} from './emailTemplates';

export const DOCUMENT_KINDS: DocumentKind[] = [
  'DRIVING_LICENCE',
  'PRDP',
  'OPERATING_DISC',
  'VEHICLE_LICENCE_DISC',
  'VEHICLE_INSURANCE',
];

const MAX_DRIVERS_PER_TICK = 1000;

/** Johannesburg calendar date (YYYY-MM-DD) for an epoch millisecond value. */
export function johannesburgDate(nowMs: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}

function reviewApproved(raw: unknown): boolean {
  return String(raw ?? '').toUpperCase() === 'APPROVED' || String(raw ?? '').toUpperCase() === 'VERIFIED';
}

function renewalInReview(review: Record<string, any> | undefined): boolean {
  return String(review?.renewalStatus ?? '').toUpperCase() === 'SUBMITTED';
}

/**
 * Builds the snapshot for each document kind from the driver profile and operating discs.
 * Mandatory flags follow service policy: licence and disc always; PrDP, insurance only when the
 * profile says they are required for the driver's service.
 */
export function buildDocumentSnapshots(
  user: Record<string, any>,
  discs: Array<{ status: string; expiresAt: number }>,
  options?: { insuranceRequiredDefault?: boolean }
): DocumentSnapshot[] {
  const licence = user.licenceInfo ?? {};
  const vehicle = user.vehicleInfo ?? {};
  const review = user.documentReview ?? {};
  const insuranceDefault = options?.insuranceRequiredDefault === true;
  // Per-vehicle override wins; otherwise platform default (opt-in mandatory by default).
  const insuranceMandatory =
    vehicle.insuranceRequired === true ||
    (vehicle.insuranceRequired !== false && insuranceDefault);
  // The latest issued disc (ACTIVE or EXPIRED) is the authoritative operating disc record.
  const issuedDisc = discs
    .filter((d) => (d.status === 'ACTIVE' || d.status === 'EXPIRED') && Number(d.expiresAt) > 0)
    .sort((a, b) => Number(b.expiresAt) - Number(a.expiresAt))[0];

  return [
    {
      kind: 'DRIVING_LICENCE',
      expiryDate: typeof licence.expiryDate === 'string' ? licence.expiryDate : null,
      mandatoryForService: true,
      verified: reviewApproved(review.licence?.status ?? licence.licenceReviewStatus),
      renewalInProgress: renewalInReview(review.licence),
    },
    {
      kind: 'PRDP',
      expiryDate: typeof licence.prdpExpiryDate === 'string' ? licence.prdpExpiryDate : null,
      mandatoryForService: licence.prdpRequired === true,
      verified: reviewApproved(review.prdp?.status ?? licence.prdpReviewStatus),
      renewalInProgress: renewalInReview(review.prdp),
    },
    {
      kind: 'OPERATING_DISC',
      expiryDate: issuedDisc ? johannesburgDate(Number(issuedDisc.expiresAt)) : null,
      mandatoryForService: true,
      // A disc is only issued after approval, so an issued disc is verified.
      verified: Boolean(issuedDisc),
      renewalInProgress: renewalInReview(review.operatingDisc),
    },
    {
      kind: 'VEHICLE_LICENCE_DISC',
      expiryDate: typeof vehicle.licenceDiscExpiryDate === 'string' ? vehicle.licenceDiscExpiryDate : null,
      mandatoryForService: vehicle.licenceDiscRequired !== false,
      verified: reviewApproved(vehicle.licenceDiscReviewStatus ?? review.vehicleLicenceDisc?.status),
      renewalInProgress: renewalInReview(review.vehicleLicenceDisc),
    },
    {
      kind: 'VEHICLE_INSURANCE',
      expiryDate: typeof vehicle.insuranceExpiryDate === 'string' ? vehicle.insuranceExpiryDate : null,
      mandatoryForService: insuranceMandatory,
      verified: reviewApproved(vehicle.insuranceReviewStatus ?? review.vehicleInsurance?.status),
      renewalInProgress: renewalInReview(review.vehicleInsurance),
    },
  ];
}

export interface DocumentStatusRow {
  kind: DocumentKind;
  label: string;
  expiryDate: string | null;
  daysUntil: number | null;
  mandatoryForService: boolean;
  verified: boolean;
  renewalInProgress: boolean;
  status: 'VALID' | 'EXPIRING' | 'EXPIRED' | 'UNVERIFIED' | 'MISSING' | 'RENEWAL_IN_REVIEW' | 'NOT_REQUIRED';
  reminderLevel: ReminderLevel | null;
  restrictsOperation: boolean;
}

export function describeDocumentRows(snapshots: DocumentSnapshot[], todayYmd: string): DocumentStatusRow[] {
  return snapshots.map((doc) => {
    const plan: DocumentPlan = planDocumentAlert(doc, todayYmd, DEFAULT_REMINDER_INTERVALS_DAYS);
    const daysUntil = doc.expiryDate
      ? Math.round((Date.parse(`${doc.expiryDate}T00:00:00Z`) - Date.parse(`${todayYmd}T00:00:00Z`)) / 86_400_000)
      : null;
    let status: DocumentStatusRow['status'];
    // Optional / not-applicable docs must never look like a missing mandatory renewal.
    if (!doc.mandatoryForService) {
      if (doc.renewalInProgress) status = 'RENEWAL_IN_REVIEW';
      else if (!doc.expiryDate && !doc.verified) status = 'NOT_REQUIRED';
      else if (doc.expiryDate && !doc.verified) status = 'UNVERIFIED';
      else if (daysUntil !== null && daysUntil < 0) status = 'NOT_REQUIRED';
      else if (daysUntil !== null && daysUntil <= 30 && doc.verified) status = 'EXPIRING';
      else if (doc.verified && doc.expiryDate) status = 'VALID';
      else status = 'NOT_REQUIRED';
    } else if (!doc.expiryDate) status = 'MISSING';
    else if (doc.renewalInProgress) status = 'RENEWAL_IN_REVIEW';
    else if (!doc.verified) status = 'UNVERIFIED';
    else if (daysUntil !== null && daysUntil < 0) status = 'EXPIRED';
    else if (daysUntil !== null && daysUntil <= 30) status = 'EXPIRING';
    else status = 'VALID';

    const restrictsMissingMandatory =
      doc.mandatoryForService && (status === 'MISSING' || status === 'UNVERIFIED' || status === 'EXPIRED');

    return {
      kind: doc.kind,
      label: DOCUMENT_LABELS[doc.kind],
      expiryDate: doc.expiryDate,
      daysUntil,
      mandatoryForService: doc.mandatoryForService,
      verified: doc.verified,
      renewalInProgress: doc.renewalInProgress,
      status,
      reminderLevel: plan.action === 'REMIND' ? plan.level : plan.action === 'RESTRICT' ? 'RESTRICTED' : null,
      // Expired verified docs still restrict via plan; missing/unverified mandatory also block Online.
      restrictsOperation: plan.action === 'RESTRICT' || restrictsMissingMandatory,
    };
  });
}

/** Structured Online eligibility reasons from applicable document rows (API-authoritative). */
export function documentOnlineEligibilityReasons(
  rows: DocumentStatusRow[]
): Array<{ requirement: string; code: string; status: string; message: string }> {
  const out: Array<{ requirement: string; code: string; status: string; message: string }> = [];
  for (const row of rows) {
    if (!row.mandatoryForService || !row.restrictsOperation) continue;
    const label = row.label;
    if (row.status === 'MISSING') {
      out.push({
        requirement: 'DOCUMENTS',
        code: `${row.kind}_MISSING`,
        status: 'MISSING',
        message: `${label} is missing. Upload your valid document to continue.`,
      });
    } else if (row.status === 'EXPIRED') {
      out.push({
        requirement: 'DOCUMENTS',
        code: `${row.kind}_EXPIRED`,
        status: 'EXPIRED',
        message: `${label} has expired. Replace the expired document before going online.`,
      });
    } else if (row.status === 'UNVERIFIED' || row.status === 'RENEWAL_IN_REVIEW') {
      out.push({
        requirement: 'DOCUMENTS',
        code: `${row.kind}_PENDING_REVIEW`,
        status: 'PENDING',
        message: `${label} is waiting for Elite Go review. Uploading is not the same as approval.`,
      });
    }
  }
  return out;
}

export async function loadDriverDocumentStatus(uid: string, nowMs = Date.now()): Promise<{
  today: string;
  rows: DocumentStatusRow[];
  restricted: boolean;
}> {
  const userSnap = await db.collection('users').doc(uid).get();
  const user = (userSnap.data() ?? {}) as Record<string, any>;
  const discs = await loadDriverDiscs(uid);
  const today = johannesburgDate(nowMs);
  let insuranceRequiredDefault = false;
  try {
    const { getVehiclePolicyConfig } = await import('./vehiclePolicy');
    insuranceRequiredDefault = (await getVehiclePolicyConfig()).insuranceRequiredDefault === true;
  } catch {
    insuranceRequiredDefault = false;
  }
  const rows = describeDocumentRows(
    buildDocumentSnapshots(user, discs, { insuranceRequiredDefault }),
    today
  );
  return { today, rows, restricted: rows.some((r) => r.restrictsOperation) };
}

/** Records that a replacement was submitted. Staff still verify it; this only pauses upcoming reminders. */
export async function markRenewalSubmitted(uid: string, kind: DocumentKind, nowMs = Date.now()): Promise<{ submissionId: string }> {
  const key = documentReviewKey(kind);
  const submissionId = `ren-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  const userRef = db.collection('users').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const data = snap.data() ?? {};
    const existingReview = (data.documentReview?.[key] ?? {}) as Record<string, any>;
    const existingHistory = Array.isArray(existingReview.renewalHistory) ? existingReview.renewalHistory : [];
    const nextHistory = [
      ...existingHistory,
      { submissionId, kind, status: 'SUBMITTED', submittedAtMs: nowMs },
    ].slice(-25);
    tx.set(
      userRef,
      {
        documentReview: {
          [key]: {
            ...existingReview,
            renewalStatus: 'SUBMITTED',
            renewalSubmissionId: submissionId,
            renewalSubmittedAt: FieldValue.serverTimestamp(),
            renewalSubmittedAtMs: nowMs,
            renewalHistory: nextHistory,
          },
        },
      },
      { merge: true }
    );
  });
  return { submissionId };
}

function documentReviewKey(kind: DocumentKind): string {
  switch (kind) {
    case 'DRIVING_LICENCE':
      return 'licence';
    case 'PRDP':
      return 'prdp';
    case 'OPERATING_DISC':
      return 'operatingDisc';
    case 'VEHICLE_LICENCE_DISC':
      return 'vehicleLicenceDisc';
    case 'VEHICLE_INSURANCE':
      return 'vehicleInsurance';
  }
}

function firstNameOf(user: Record<string, any>): string {
  const candidates = [user.firstName, user.fullName, user.displayName];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim().split(/\s+/)[0];
  }
  return 'Driver';
}

async function resolveDriverEmail(uid: string, user: Record<string, any>): Promise<string | null> {
  if (typeof user.email === 'string' && user.email.includes('@')) return user.email.trim();
  try {
    const authUser = await admin.auth().getUser(uid);
    return authUser.email ?? null;
  } catch {
    return null;
  }
}

async function loadTemplateOverride(templateId: string): Promise<Partial<EmailTemplate> | null> {
  const snap = await db.collection('emailTemplates').doc(templateId).get();
  return snap.exists ? (snap.data() as Partial<EmailTemplate>) : null;
}

function emailEnabled(): boolean {
  return (process.env.DOCUMENT_EXPIRY_EMAIL_ENABLED || 'true').toLowerCase() !== 'false';
}

export interface DocumentDeliveryResult {
  pushStatus: string;
  emailStatus: string;
}

/** Claims, pushes and emails one reminder. Returns 'ALREADY_SENT' when the claim exists. */
export async function deliverDocumentReminder(params: {
  uid: string;
  user: Record<string, any>;
  kind: DocumentKind;
  expiryDate: string;
  level: ReminderLevel;
  daysUntil: number;
  emailProvider?: EmailProvider;
}): Promise<DocumentDeliveryResult | 'ALREADY_SENT'> {
  const { uid, user, kind, expiryDate, level, daysUntil } = params;
  const claimRef = db.collection('documentReminderDeliveries').doc(documentReminderId(uid, kind, expiryDate, level));

  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(claimRef);
    if (snap.exists) return false;
    tx.create(claimRef, {
      uid,
      kind,
      expiryDate,
      level,
      status: 'CLAIMED',
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (!claimed) return 'ALREADY_SENT';

  const label = DOCUMENT_LABELS[kind];
  const copy = documentPushCopy(level, label, expiryDate, daysUntil);
  const pushStatus = await sendNotificationToUser(
    uid,
    'DRIVER',
    {
      title: copy.title,
      body: copy.body,
      data: { screen: kind === 'OPERATING_DISC' ? 'DriverDisc' : 'DriverDocuments', flow: 'DOCUMENT_EXPIRY', kind, level },
    },
    {
      eventType: 'DOCUMENT_EXPIRY',
      idempotencyKey: documentIdempotencyKey(uid, kind, expiryDate, level),
      subjectId: `${kind}:${expiryDate}`,
    }
  );

  let emailStatus = 'SKIPPED_DISABLED';
  if (emailEnabled()) {
    const to = await resolveDriverEmail(uid, user);
    if (!to) {
      emailStatus = 'SKIPPED_NO_EMAIL';
    } else {
      const builtIn = DOCUMENT_EMAIL_TEMPLATES[level];
      const template = resolveTemplate(builtIn, await loadTemplateOverride(DOCUMENT_TEMPLATE_IDS[level]));
      const rendered = renderEmail(template, {
        'Driver Name': firstNameOf(user),
        'Document Name': documentDisplayName(kind),
        'Expiry Date': expiryDate,
        'Days Remaining': String(Math.max(0, daysUntil)),
      });
      const log = await sendEmailWithRetry(
        {
          to,
          subject: rendered.subject,
          textBody: rendered.textBody,
          htmlBody: rendered.htmlBody,
          idempotencyKey: documentIdempotencyKey(uid, kind, expiryDate, level),
          metadata: {
            category: 'TRANSACTIONAL_DOCUMENT',
            eventType: 'DRIVER_DOCUMENT_REMINDER',
            audience: 'DRIVER',
            mailbox: 'drivers',
            from: 'drivers@elitego.co.za',
            templateId: rendered.templateId,
            templateVersion: String(rendered.templateVersion),
            uid,
            recipientUid: uid,
          },
        },
        params.emailProvider
      );
      emailStatus = log.status;
    }
  }

  await claimRef.set(
    { status: 'DELIVERED_TO_PROVIDER', pushStatus, emailStatus, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
  return { pushStatus, emailStatus };
}

/**
 * Enforcement for an expired, mandatory and verified document.
 * - No active trip: the driver is taken offline now, with a clear reason.
 * - Active trip: nothing is cut mid-ride. The restriction is recorded and applies on completion.
 */
export async function enforceDocumentRestriction(params: {
  uid: string;
  user: Record<string, any>;
  kind: DocumentKind;
  expiryDate: string;
}): Promise<'OFFLINE_NOW' | 'PENDING_AFTER_TRIP' | 'RECORDED'> {
  const { uid, user, kind, expiryDate } = params;
  const activeSnap = await db
    .collection('trips')
    .where('driverUid', '==', uid)
    .where('status', 'in', ACTIVE_DRIVER_STATUSES)
    .limit(1)
    .get();
  const hasActiveTrip = !activeSnap.empty;
  const restriction = {
    kind,
    expiryDate,
    recordedAt: Date.now(),
    reason: 'MANDATORY_DOCUMENT_EXPIRED',
  };

  if (hasActiveTrip) {
    await db.collection('users').doc(uid).set(
      { documentRestriction: { ...restriction, pendingAfterTrip: true }, assignmentBlocked: true },
      { merge: true }
    );
    return 'PENDING_AFTER_TRIP';
  }

  const update: Record<string, unknown> = {
    documentRestriction: { ...restriction, pendingAfterTrip: false },
    assignmentBlocked: true,
  };
  if (user.isOnline === true) {
    update.isOnline = false;
    update.onlineBlockedAt = Date.now();
    update.onlineBlockedReasons = [`${kind}_EXPIRED`];
  }
  await db.collection('users').doc(uid).set(update, { merge: true });
  return user.isOnline === true ? 'OFFLINE_NOW' : 'RECORDED';
}

export interface DocumentTickSummary {
  drivers: number;
  reminders: number;
  alreadySent: number;
  restrictions: number;
  errors: number;
}

/** Hourly pass. Idempotent: running it twice never resends a reminder or re-notifies a restriction. */
export async function runDocumentExpiryTick(
  nowMs = Date.now(),
  emailProvider?: EmailProvider,
  options?: { driverUids?: string[] }
): Promise<DocumentTickSummary> {
  const summary: DocumentTickSummary = { drivers: 0, reminders: 0, alreadySent: 0, restrictions: 0, errors: 0 };
  const today = johannesburgDate(nowMs);
  const driverDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];

  if (options?.driverUids?.length) {
    const snaps = await Promise.all(options.driverUids.slice(0, 100).map((id) => db.collection('users').doc(id).get()));
    for (const s of snaps) {
      if (s.exists) driverDocs.push(s as FirebaseFirestore.QueryDocumentSnapshot);
    }
  } else {
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (driverDocs.length < MAX_DRIVERS_PER_TICK) {
      const pageSize = Math.min(200, MAX_DRIVERS_PER_TICK - driverDocs.length);
      let q = db.collection('users').where('role', '==', 'DRIVER').limit(pageSize);
      if (lastDoc) q = q.startAfter(lastDoc);
      const snap = await q.get();
      if (snap.empty) break;
      driverDocs.push(...snap.docs);
      lastDoc = snap.docs[snap.docs.length - 1];
      if (snap.size < pageSize) break;
    }
  }

  const processOne = async (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
    const uid = doc.id;
    const user = (doc.data() ?? {}) as Record<string, any>;
    summary.drivers += 1;
    try {
      if (user.status === 'SUSPENDED' || user.accountStatus === 'SUSPENDED') return;
      const discs = await loadDriverDiscs(uid);
      const snapshots = buildDocumentSnapshots(user, discs);

      for (const snapshot of snapshots) {
        const plan = planDocumentAlert(snapshot, today, DEFAULT_REMINDER_INTERVALS_DAYS);
        if (plan.action === 'REMIND' && snapshot.expiryDate) {
          const result = await deliverDocumentReminder({
            uid,
            user,
            kind: snapshot.kind,
            expiryDate: snapshot.expiryDate,
            level: plan.level,
            daysUntil: plan.daysUntil,
            emailProvider,
          });
          if (result === 'ALREADY_SENT') summary.alreadySent += 1;
          else summary.reminders += 1;
        } else if (plan.action === 'RESTRICT' && snapshot.expiryDate) {
          const result = await deliverDocumentReminder({
            uid,
            user,
            kind: snapshot.kind,
            expiryDate: snapshot.expiryDate,
            level: 'RESTRICTED',
            daysUntil: -plan.daysSinceExpiry,
            emailProvider,
          });
          if (result === 'ALREADY_SENT') {
            summary.alreadySent += 1;
          } else {
            summary.restrictions += 1;
          }
          // Always enforce restriction even if notification claim already exists (e.g. post-trip or retry).
          await enforceDocumentRestriction({ uid, user, kind: snapshot.kind, expiryDate: snapshot.expiryDate });
        }
      }

      // Clear a stale restriction once every mandatory document is valid again.
      const stillRestricted = snapshots.some(
        (s) => planDocumentAlert(s, today, DEFAULT_REMINDER_INTERVALS_DAYS).action === 'RESTRICT'
      );
      if (!stillRestricted && user.documentRestriction) {
        const cleanedReasons = Array.isArray(user.onlineBlockedReasons)
          ? (user.onlineBlockedReasons as string[]).filter((r) => !String(r).endsWith('_EXPIRED'))
          : [];
        await db.collection('users').doc(uid).set(
          {
            documentRestriction: FieldValue.delete(),
            assignmentBlocked: false,
            onlineBlockedReasons: cleanedReasons,
          },
          { merge: true }
        );
      }
    } catch (err) {
      summary.errors += 1;
      console.warn('[DocumentExpiry] Skipped driver after error:', uid, err instanceof Error ? err.message : err);
    }
  };

  // Bounded concurrency (10 drivers in parallel) avoids slow serial Firestore scans.
  for (let i = 0; i < driverDocs.length; i += 10) {
    await Promise.all(driverDocs.slice(i, i + 10).map(processOne));
  }
  return summary;
}
