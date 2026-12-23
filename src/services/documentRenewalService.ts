/**
 * Document renewal: submission, Admin review, approval and eligibility update.
 *
 * Rules:
 * - A submission NEVER changes the verified expiry on the profile. The driver cannot extend their own
 *   document. The new date and file wait in `document_renewals` and `documentReview.<key>.renewalPending`.
 * - Only an Admin approval writes the new expiry, and only when the date is still in the future and later than the
 *   one on record. Rejection keeps the old data (an expired document therefore stays blocking).
 * - Requirements follow the driver's service: a document that is not mandatory for this driver and has no
 *   date on record cannot be "renewed" (for example a PrDP for a service that does not need one).
 * - The Operating Disc is issued by the disc service and is not renewed here.
 * - Approval clears the document restriction only when no other mandatory document is still expired.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { logAdminAction } from '../audit/auditLogger';
import { buildDocumentSnapshots, johannesburgDate } from './documentExpiryService';
import { loadDriverDiscs } from './driverOnlineEligibility';
import {
  DEFAULT_REMINDER_INTERVALS_DAYS,
  DOCUMENT_LABELS,
  planDocumentAlert,
  type DocumentKind,
} from './documentExpiryPolicy';
import { sendNotificationToUser } from './notificationService';

export const DOCUMENT_RENEWALS = 'document_renewals';

export const RENEWABLE_KINDS = ['DRIVING_LICENCE', 'PRDP', 'VEHICLE_LICENCE_DISC', 'VEHICLE_INSURANCE'] as const;
export type RenewableKind = (typeof RENEWABLE_KINDS)[number];

/** Furthest future expiry we accept as plausible (licence cards run 5 years; allow some margin). */
const MAX_YEARS_AHEAD = 10;

interface KindFields {
  reviewKey: string;
  group: 'licenceInfo' | 'vehicleInfo';
  expiry: string;
  reviewStatus: string;
  documentPath: string;
}

const FIELDS: Record<RenewableKind, KindFields> = {
  DRIVING_LICENCE: { reviewKey: 'licence', group: 'licenceInfo', expiry: 'expiryDate', reviewStatus: 'licenceReviewStatus', documentPath: 'licenceDocumentPath' },
  PRDP: { reviewKey: 'prdp', group: 'licenceInfo', expiry: 'prdpExpiryDate', reviewStatus: 'prdpReviewStatus', documentPath: 'prdpDocumentPath' },
  VEHICLE_LICENCE_DISC: { reviewKey: 'vehicleLicenceDisc', group: 'vehicleInfo', expiry: 'licenceDiscExpiryDate', reviewStatus: 'licenceDiscReviewStatus', documentPath: 'licenceDiscDocumentPath' },
  VEHICLE_INSURANCE: { reviewKey: 'vehicleInsurance', group: 'vehicleInfo', expiry: 'insuranceExpiryDate', reviewStatus: 'insuranceReviewStatus', documentPath: 'insuranceDocumentPath' },
};

export class RenewalError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isRenewableKind(value: unknown): value is RenewableKind {
  return (RENEWABLE_KINDS as readonly string[]).includes(String(value));
}

function addYears(ymd: string, years: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${String(y + years).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const dt = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === value;
}

/** The new expiry must be a real, future date, later than what is on record, and plausible. */
export function validateRenewalExpiry(newExpiry: unknown, currentExpiry: string | null, today: string): string {
  const value = String(newExpiry ?? '').trim();
  if (!isRealDate(value)) throw new RenewalError(400, 'INVALID_EXPIRY', 'Enter the new expiry date as YYYY-MM-DD.');
  if (value <= today) throw new RenewalError(400, 'EXPIRY_NOT_IN_FUTURE', 'The new expiry date must be in the future.');
  if (value > addYears(today, MAX_YEARS_AHEAD)) {
    throw new RenewalError(400, 'EXPIRY_TOO_FAR', `The new expiry date is more than ${MAX_YEARS_AHEAD} years away. Check the date.`);
  }
  if (currentExpiry && /^\d{4}-\d{2}-\d{2}$/.test(currentExpiry) && value <= currentExpiry) {
    throw new RenewalError(409, 'NOT_A_RENEWAL', 'The new expiry date must be later than the one already on record.');
  }
  return value;
}

/** Storage paths are bound to the submitting driver, so a path from another account cannot be attached. */
export function validateRenewalDocumentPath(path: unknown, uid: string): string {
  const value = String(path ?? '').trim();
  const prefix = `driver_documents/${uid}/`;
  if (!value.startsWith(prefix) || value.includes('..') || value.length > 300 || value.length === prefix.length) {
    throw new RenewalError(400, 'INVALID_DOCUMENT_PATH', 'The renewal document must be uploaded to your own document folder.');
  }
  return value;
}

export async function submitDocumentRenewal(
  uid: string,
  kindRaw: unknown,
  body: { expiryDate?: unknown; documentPath?: unknown },
  nowMs = Date.now()
): Promise<{ submissionId: string; kind: RenewableKind; status: 'SUBMITTED' }> {
  const kind = String(kindRaw ?? '').toUpperCase();
  if (kind === 'OPERATING_DISC') {
    throw new RenewalError(400, 'USE_DISC_SERVICE', 'The Operating Disc is renewed through the disc service.');
  }
  if (!isRenewableKind(kind)) throw new RenewalError(400, 'UNKNOWN_KIND', 'Unknown document type.');
  const f = FIELDS[kind];
  const today = johannesburgDate(nowMs);
  const userRef = db.collection('users').doc(uid);
  const ref = db.collection(DOCUMENT_RENEWALS).doc();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const user = (snap.data() ?? {}) as Record<string, any>;
    if (!snap.exists || user.role !== 'DRIVER') {
      throw new RenewalError(403, 'NOT_A_DRIVER', 'Only Driver accounts can renew documents.');
    }
    const snapshot = buildDocumentSnapshots(user, []).find((s) => s.kind === kind)!;
    if (!snapshot.mandatoryForService && !snapshot.expiryDate) {
      throw new RenewalError(409, 'NOT_REQUIRED_FOR_SERVICE', `${DOCUMENT_LABELS[kind as DocumentKind]} is not required for your service.`);
    }
    const review = (user.documentReview?.[f.reviewKey] ?? {}) as Record<string, any>;
    if (String(review.renewalStatus ?? '').toUpperCase() === 'SUBMITTED' && review.renewalPending) {
      throw new RenewalError(409, 'ALREADY_PENDING', 'A renewal for this document is already waiting for review.');
    }
    const expiryDate = validateRenewalExpiry(body.expiryDate, snapshot.expiryDate, today);
    const documentPath = validateRenewalDocumentPath(body.documentPath, uid);
    const currentPath = (user[f.group] ?? {})[f.documentPath];
    if (currentPath && currentPath === documentPath) {
      throw new RenewalError(409, 'SAME_DOCUMENT', 'Upload the new document; this is the file already on record.');
    }

    const history = Array.isArray(review.renewalHistory) ? review.renewalHistory : [];
    tx.set(ref, {
      submissionId: ref.id,
      driverUid: uid,
      kind,
      expiryDate,
      documentPath,
      previousExpiryDate: snapshot.expiryDate,
      wasExpired: Boolean(snapshot.expiryDate && snapshot.expiryDate < today),
      status: 'PENDING',
      submittedAtMs: nowMs,
    });
    tx.set(
      userRef,
      {
        documentReview: {
          [f.reviewKey]: {
            ...review,
            renewalStatus: 'SUBMITTED',
            renewalSubmissionId: ref.id,
            renewalSubmittedAtMs: nowMs,
            renewalPending: { expiryDate, documentPath },
            renewalHistory: [...history, { submissionId: ref.id, kind, status: 'SUBMITTED', submittedAtMs: nowMs }].slice(-25),
          },
        },
      },
      { merge: true }
    );
  });
  return { submissionId: ref.id, kind, status: 'SUBMITTED' };
}

export async function listPendingRenewals(limit = 100) {
  // Read EVERY pending submission, sort oldest first, then cut. (Was: any 200 pending rows, sorted afterwards, so the
  // oldest could be hidden once more than 200 were waiting.)
  const all = (await collectAll(db.collection(DOCUMENT_RENEWALS).where('status', '==', 'PENDING'), { label: 'pending-document-renewals' }))
    .map((d) => d.data())
    .sort((a, b) => Number(a.submittedAtMs) - Number(b.submittedAtMs));
  const total = all.length;
  const items = all.slice(0, Math.min(Math.max(limit, 1), 200));
  return { items, count: items.length, total, truncated: total > items.length };
}

export async function decideDocumentRenewal(params: {
  adminUid: string;
  submissionId: string;
  decision: 'APPROVED' | 'REJECTED';
  reason?: string;
  nowMs?: number;
}) {
  const now = params.nowMs ?? Date.now();
  const decision = String(params.decision).toUpperCase();
  if (decision !== 'APPROVED' && decision !== 'REJECTED') {
    throw new RenewalError(400, 'INVALID_DECISION', 'decision must be APPROVED or REJECTED.');
  }
  const reason = String(params.reason ?? '').trim().slice(0, 500);
  if (decision === 'REJECTED' && reason.length < 5) {
    throw new RenewalError(400, 'REASON_REQUIRED', 'A rejection reason of at least 5 characters is required.');
  }
  const renewalRef = db.collection(DOCUMENT_RENEWALS).doc(params.submissionId);
  const today = johannesburgDate(now);

  const result = await db.runTransaction(async (tx) => {
    const rSnap = await tx.get(renewalRef);
    if (!rSnap.exists) throw new RenewalError(404, 'NOT_FOUND', 'Renewal not found.');
    const renewal = rSnap.data() as Record<string, any>;
    if (renewal.status !== 'PENDING') throw new RenewalError(409, 'ALREADY_DECIDED', 'This renewal was already decided.');
    const kind = renewal.kind as RenewableKind;
    const f = FIELDS[kind];
    const userRef = db.collection('users').doc(renewal.driverUid);
    const uSnap = await tx.get(userRef);
    const user = (uSnap.data() ?? {}) as Record<string, any>;
    const review = (user.documentReview?.[f.reviewKey] ?? {}) as Record<string, any>;
    const history = Array.isArray(review.renewalHistory) ? review.renewalHistory : [];
    const status = decision as 'APPROVED' | 'REJECTED';

    const reviewPatch: Record<string, unknown> = {
      ...review,
      renewalStatus: status,
      renewalPending: FieldValue.delete(),
      renewalReviewedAtMs: now,
      renewalReviewedByUid: params.adminUid,
      renewalHistory: [
        ...history,
        { submissionId: params.submissionId, kind, status, reviewedByUid: params.adminUid, reviewedAtMs: now, notes: reason || null },
      ].slice(-25),
    };
    const patch: Record<string, any> = { documentReview: { [f.reviewKey]: reviewPatch } };

    if (status === 'APPROVED') {
      // Re-check at approval time: the date may have passed while the renewal waited, or another renewal landed.
      const current = (user[f.group] ?? {})[f.expiry] ?? null;
      validateRenewalExpiry(renewal.expiryDate, typeof current === 'string' ? current : null, today);
      reviewPatch.status = 'APPROVED';
      reviewPatch.reviewedAt = now;
      reviewPatch.reviewedByUid = params.adminUid;
      patch[f.group] = {
        [f.expiry]: renewal.expiryDate,
        [f.reviewStatus]: 'APPROVED',
        [f.documentPath]: renewal.documentPath,
      };
    }
    tx.set(userRef, patch, { merge: true });
    tx.set(
      renewalRef,
      { status, decidedAtMs: now, decidedByUid: params.adminUid, decisionReason: reason || null },
      { merge: true }
    );
    return { driverUid: renewal.driverUid as string, kind, status, expiryDate: renewal.expiryDate as string };
  });

  let restrictionCleared = false;
  if (result.status === 'APPROVED') {
    restrictionCleared = await clearRestrictionIfAllMandatoryValid(result.driverUid, today);
  }
  await logAdminAction(params.adminUid, `DOCUMENT_RENEWAL_${result.status}`, DOCUMENT_RENEWALS, params.submissionId, {
    driverUid: result.driverUid,
    kind: result.kind,
    reason: reason || null,
    restrictionCleared,
  });
  try {
    const label = DOCUMENT_LABELS[result.kind as DocumentKind];
    await sendNotificationToUser(
      result.driverUid,
      'DRIVER',
      {
        title: result.status === 'APPROVED' ? `${label} renewal approved` : `${label} renewal not approved`,
        body:
          result.status === 'APPROVED'
            ? `Your ${label} is valid until ${result.expiryDate}.`
            : `We could not accept your ${label} renewal: ${reason}`,
        data: { screen: 'DriverDocuments', flow: 'DOCUMENT_RENEWAL', kind: result.kind },
      },
      { eventType: 'DOCUMENT_EXPIRY', idempotencyKey: `renewal-${params.submissionId}-${result.status}`, subjectId: params.submissionId }
    );
  } catch {
    /* the decision is already saved; notification is best effort */
  }
  return { success: true, submissionId: params.submissionId, decision: result.status, restrictionCleared };
}

/** Clears the document restriction only when no mandatory document is still expired. Never touches isOnline. */
async function clearRestrictionIfAllMandatoryValid(uid: string, today: string): Promise<boolean> {
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  const user = (snap.data() ?? {}) as Record<string, any>;
  if (!user.documentRestriction) return false;
  const discs = await loadDriverDiscs(uid);
  const stillRestricted = buildDocumentSnapshots(user, discs).some(
    (s) => planDocumentAlert(s, today, DEFAULT_REMINDER_INTERVALS_DAYS).action === 'RESTRICT'
  );
  if (stillRestricted) return false;
  const cleaned = Array.isArray(user.onlineBlockedReasons)
    ? (user.onlineBlockedReasons as string[]).filter((r) => !String(r).endsWith('_EXPIRED'))
    : [];
  await ref.set(
    { documentRestriction: FieldValue.delete(), assignmentBlocked: false, onlineBlockedReasons: cleaned },
    { merge: true }
  );
  return true;
}
