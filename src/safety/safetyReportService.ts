import crypto from 'crypto';
import { db } from '../config/firebase';
import {
  normalizeSupportOrSafetyCategory,
  requireSafetyReportCategory,
  SAFETY_EMERGENCY_DISCLAIMER,
  SA_EMERGENCY_NUMBERS,
  sanitizeSafetyDescription,
  validateSafetyDescriptionLength,
  type SafetyReportCategoryDef,
} from './safetyReportCategories';

export type ReporterRole = 'PASSENGER' | 'DRIVER';

async function assertTripParticipation(
  tripId: string,
  uid: string,
  role: ReporterRole
): Promise<FirebaseFirestore.DocumentData> {
  const snap = await db.collection('trips').doc(tripId).get();
  if (!snap.exists) {
    throw Object.assign(new Error('NOT_FOUND: Trip not found.'), { status: 404, code: 'TRIP_NOT_FOUND' });
  }
  const trip = snap.data()!;
  if (role === 'PASSENGER' && String(trip.passengerUid || '') !== uid) {
    throw Object.assign(new Error('PERMISSION_DENIED: You cannot report against another user\'s trip.'), {
      status: 403,
      code: 'TRIP_NOT_AUTHORISED',
    });
  }
  if (role === 'DRIVER' && String(trip.driverUid || '') !== uid) {
    throw Object.assign(new Error('PERMISSION_DENIED: You cannot report against another user\'s trip.'), {
      status: 403,
      code: 'TRIP_NOT_AUTHORISED',
    });
  }
  return trip;
}

function idempotencyDocId(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 40);
}

/**
 * Prevent duplicate safety/support submissions for the same reporter + key
 * within a short window. Returns an existing case when the key matches.
 */
async function findIdempotentCase(idempotencyKey: string | null | undefined) {
  if (!idempotencyKey) return null;
  const id = idempotencyDocId(`support:${idempotencyKey}`);
  const snap = await db.collection('support_case_idempotency').doc(id).get();
  if (!snap.exists) return null;
  const data = snap.data()!;
  if (Date.now() - Number(data.createdAt || 0) > 24 * 60 * 60 * 1000) return null;
  const caseSnap = await db.collection('support_cases').doc(String(data.caseId)).get();
  return caseSnap.exists ? caseSnap.data() : null;
}

async function storeIdempotency(idempotencyKey: string | null | undefined, caseId: string) {
  if (!idempotencyKey) return;
  const id = idempotencyDocId(`support:${idempotencyKey}`);
  await db.collection('support_case_idempotency').doc(id).set({
    caseId,
    createdAt: Date.now(),
  });
}

export interface CreateSafetySupportCaseInput {
  reporterUid: string;
  reporterRole: ReporterRole;
  category: string;
  subject?: string;
  description: string;
  tripId?: string | null;
  sourceContext?: string | null;
  idempotencyKey?: string | null;
  /** When true, category must be a canonical safety category. */
  requireSafetyCategory?: boolean;
  type?: string;
}

export async function createSafetyLinkedSupportCase(input: CreateSafetySupportCaseInput) {
  const existing = await findIdempotentCase(input.idempotencyKey);
  if (existing) return { ...existing, idempotentReplay: true };

  const normalized = normalizeSupportOrSafetyCategory(input.category, {
    requireSafety: input.requireSafetyCategory === true,
    defaultCategory: input.reporterRole === 'DRIVER' ? 'OTHER' : 'GENERAL',
    fallbackOther: input.reporterRole === 'DRIVER' && input.requireSafetyCategory !== true,
  });

  const description = normalized.isSafetyReport
    ? validateSafetyDescriptionLength(input.description, 10, 4000)
    : sanitizeSafetyDescription(input.description, 4000);

  if (!description) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Description is required.'), {
      status: 400,
      code: 'DESCRIPTION_REQUIRED',
    });
  }

  let tripId: string | null = input.tripId ? String(input.tripId).trim() : null;
  if (tripId === '') tripId = null;

  if (tripId) {
    await assertTripParticipation(tripId, input.reporterUid, input.reporterRole);
  } else if (normalized.isSafetyReport && normalized.safety?.id !== 'OTHER_SAFETY') {
    // Trip optional for OTHER_SAFETY / general; preferred for trip-linked safety cats.
    // Do not invent a fake trip ID.
  }

  const safety: SafetyReportCategoryDef | null = normalized.safety;
  const id = crypto.randomBytes(10).toString('hex');
  const referenceNumber = `SUP-${id.slice(0, 8).toUpperCase()}`;
  const now = Date.now();
  const subject =
    String(input.subject || '').trim().slice(0, 160) ||
    (safety ? `Safety report: ${safety.label}` : 'Support request');

  const record: Record<string, unknown> = {
    caseId: id,
    referenceNumber,
    category: normalized.category,
    categoryLabel: safety?.label ?? null,
    subject,
    message: description,
    description,
    tripId,
    status: 'OPEN',
    reporterUid: input.reporterUid,
    reporterRole: input.reporterRole,
    isSafetyReport: normalized.isSafetyReport,
    urgency: safety?.urgency ?? 'NORMAL',
    sourceContext: input.sourceContext ? String(input.sourceContext).slice(0, 80) : null,
    type: input.type ?? (normalized.isSafetyReport ? 'SAFETY_REPORT' : 'SUPPORT'),
    emergencyDispatch: 'UNAVAILABLE',
    emergencyServicesContacted: false,
    emergencyDisclaimer: normalized.isSafetyReport ? SAFETY_EMERGENCY_DISCLAIMER : null,
    emergencyNumbers: normalized.isSafetyReport ? [...SA_EMERGENCY_NUMBERS] : null,
    createdAt: now,
    updatedAt: now,
    auditHistory: [
      {
        at: now,
        action: 'CREATED',
        byUid: input.reporterUid,
        byRole: input.reporterRole,
        category: normalized.category,
      },
    ],
  };

  if (input.reporterRole === 'PASSENGER') {
    record.passengerUid = input.reporterUid;
    record.driverUid = null;
  } else {
    record.driverUid = input.reporterUid;
    record.passengerUid = null;
    record.priority = safety?.urgency === 'EMERGENCY' || safety?.urgency === 'HIGH' ? 'HIGH' : 'NORMAL';
    record.channel = 'DRIVER_SUPPORT';
    record.receivedAt = now;
    record.staffingNote = 'Response times depend on staffed support hours — not advertised as 24/7.';
  }

  await db.collection('support_cases').doc(id).set(record);
  await storeIdempotency(input.idempotencyKey, id);

  // Ack to reporter only — never claim emergency dispatch. Skip when idempotent replay.
  try {
    const { notifySupportCaseEvent } = await import('../services/notificationService');
    await notifySupportCaseEvent({
      caseId: id,
      recipientUid: input.reporterUid,
      recipientRole: input.reporterRole,
      category: String(record.category || ''),
      status: 'OPEN',
      kind: 'CREATED',
    });
  } catch (err) {
    console.warn('[createSafetyLinkedSupportCase] notify failed:', (err as Error)?.message);
  }

  try {
    const { dispatchSupportOrSafety } = await import('../services/emailDispatch');
    dispatchSupportOrSafety({
      uid: input.reporterUid,
      caseId: id,
      safety: normalized.isSafetyReport,
      reference: referenceNumber,
    });
  } catch (err) {
    console.warn('[createSafetyLinkedSupportCase] email ack failed:', (err as Error)?.message);
  }

  return record;
}

/** Validate + attach canonical fields when writing driverSafetyIncidents. */
export async function buildValidatedDriverSafetyIncident(
  driverUid: string,
  body: { category: string; description: string; tripId?: string | null; severity?: string; idempotencyKey?: string | null }
) {
  const safety = requireSafetyReportCategory(body.category);
  const description = validateSafetyDescriptionLength(body.description, 10, 4000);
  let tripId: string | null = body.tripId ? String(body.tripId).trim() : null;
  if (tripId === '') tripId = null;
  if (tripId) {
    await assertTripParticipation(tripId, driverUid, 'DRIVER');
  }

  const severity =
    body.severity === 'HIGH' || safety.urgency === 'HIGH' || safety.isEmergency ? 'HIGH' : 'NORMAL';

  return {
    category: safety.id,
    categoryLabel: safety.label,
    description,
    tripId,
    severity,
    urgency: safety.urgency,
    isEmergencyCategory: safety.isEmergency,
    emergencyDispatch: 'UNAVAILABLE' as const,
    emergencyServicesContacted: false as const,
    dispatchNote: SAFETY_EMERGENCY_DISCLAIMER,
    emergencyNumbers: [...SA_EMERGENCY_NUMBERS],
    reporterRole: 'DRIVER' as const,
    reporterUid: driverUid,
  };
}

export { assertTripParticipation };
