/**
 * Renewal Centre services (backend-authoritative).
 *
 *  - SA vehicle operating licence ("operating disc") lifecycle: submit → staff review → approve/reject/corrections →
 *    supersede, with per-vehicle state, full history, mismatch/suspicion flags and a fleet-wide overview.
 *    Distinct from the Elite Go operating disc (discService) and from the vehicle licence disc.
 *  - Elite Scan validity (verification date, renewal due date, expiry, history).
 *  - One aggregated Renewal Centre view per user.
 *
 * A client can only SUBMIT a claim (dates, document number, file path). Only staff approval makes a date
 * authoritative, and the staff member re-enters the dates from the document. Gates read the approved record, never a
 * client-written field.
 */
import { FieldValue } from '../../db/firestoreCompat';
import { db } from '../../config/firebase';
import { todayJohannesburg } from '../../validation/identity';
import { collectAll } from '../firestoreScan';
import {
  DEFAULT_RENEWAL_POLICY,
  RENEWAL_STATUS_LABEL,
  RENEWAL_STATUS_PRIORITY,
  classifyRenewal,
  daysUntil,
  isRealYmd,
  mergeRenewalPolicy,
  type Classified,
  type OperatingLicenceAudience,
  type RenewalPolicyConfig,
  type RenewalStatus,
  type SubmissionState,
} from './renewalPolicy';

export const OP_LICENCES = 'vehicle_operating_licences';
export const OP_LICENCE_STATE = 'vehicle_operating_licence_state';
export const RENEWAL_AUDIT = 'renewal_audit_events';
export const RENEWAL_POLICY_DOC = 'renewalPolicy';

export class RenewalCentreError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type VehicleSource = 'DRIVER_VEHICLE' | 'TAXI_VEHICLE';

export const normalisePlate = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);

export function toMs(v: any): number {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v._seconds === 'number') return v._seconds * 1000;
  return Number(v) || 0;
}
export const vehicleKey = (source: VehicleSource, vehicleId: string) => `${source}__${vehicleId}`;

export async function loadRenewalPolicy(): Promise<RenewalPolicyConfig> {
  try {
    const snap = await db.collection('config').doc(RENEWAL_POLICY_DOC).get();
    return snap.exists ? mergeRenewalPolicy(snap.data()) : mergeRenewalPolicy(null);
  } catch {
    return DEFAULT_RENEWAL_POLICY;
  }
}

/** Append-only audit trail for renewals. No update/delete helper exists, and clients are denied by rules. */
export async function recordRenewalAudit(e: {
  type: string;
  actor: string;
  subjectUid?: string | null;
  subjectKey?: string | null;
  detail?: Record<string, unknown>;
}) {
  const ref = db.collection(RENEWAL_AUDIT).doc();
  await ref.set({ eventId: ref.id, ...e, subjectUid: e.subjectUid ?? null, subjectKey: e.subjectKey ?? null, detail: e.detail ?? {}, createdAt: Date.now() });
  return ref.id;
}

/* ------------------------------------------------------------------ vehicle resolution */

interface ResolvedVehicle {
  source: VehicleSource;
  vehicleId: string;
  ownerUid: string;
  plate: string;
  audience: OperatingLicenceAudience;
}

async function resolveOwnVehicle(callerUid: string, source: unknown, vehicleIdRaw: unknown): Promise<ResolvedVehicle> {
  if (source === 'DRIVER_VEHICLE') {
    const snap = await db.collection('users').doc(callerUid).get();
    const user = snap.data() ?? {};
    if (!snap.exists || user.role !== 'DRIVER') {
      throw new RenewalCentreError(403, 'NOT_A_DRIVER', 'Only a Driver account can submit an operating licence for its own vehicle.');
    }
    const plate = normalisePlate(user.vehicleInfo?.registrationNumber);
    if (!plate) throw new RenewalCentreError(409, 'NO_VEHICLE', 'Add your vehicle details first, then upload its operating licence.');
    return { source, vehicleId: callerUid, ownerUid: callerUid, plate, audience: 'DRIVER' };
  }
  if (source === 'TAXI_VEHICLE') {
    const vehicleId = clip(vehicleIdRaw, 80);
    if (!vehicleId) throw new RenewalCentreError(400, 'VEHICLE_REQUIRED', 'Choose the vehicle this operating licence belongs to.');
    const snap = await db.collection('taxi_vehicles').doc(vehicleId).get();
    const v = snap.data();
    // Fleet access control: only the owner of the vehicle (the fleet or independent operator) may submit for it.
    if (!snap.exists || !v || v.ownerUid !== callerUid) {
      throw new RenewalCentreError(403, 'NOT_YOUR_VEHICLE', 'You can only submit an operating licence for a vehicle you own.');
    }
    const audience: OperatingLicenceAudience = v.fleetId ? 'FLEET' : 'TAXI';
    return { source, vehicleId, ownerUid: callerUid, plate: normalisePlate(v.registration), audience };
  }
  throw new RenewalCentreError(400, 'BAD_VEHICLE_SOURCE', 'Choose whether this is your driver vehicle or a taxi/fleet vehicle.');
}

/* ------------------------------------------------------------------ submit */

export interface SubmitOperatingLicenceBody {
  vehicleSource?: unknown;
  vehicleId?: unknown;
  documentNumber?: unknown;
  issueDate?: unknown;
  expiryDate?: unknown;
  documentPath?: unknown;
  statedPlate?: unknown;
  quality?: { verdict?: unknown } | null;
}

const BLOCKING_FLAGS = ['PLATE_MISMATCH', 'DOCUMENT_NUMBER_USED_ELSEWHERE'];

export async function submitOperatingLicence(callerUid: string, body: SubmitOperatingLicenceBody, nowMs = Date.now()) {
  const today = todayJohannesburg(nowMs);
  const vehicle = await resolveOwnVehicle(callerUid, body.vehicleSource, body.vehicleId);

  const documentNumber = clip(body.documentNumber, 40).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 \-/]{2,39}$/.test(documentNumber)) {
    throw new RenewalCentreError(400, 'DOCUMENT_NUMBER_REQUIRED', 'Enter the operating licence number exactly as printed on the document.');
  }
  const issueDate = String(body.issueDate ?? '').trim();
  const expiryDate = String(body.expiryDate ?? '').trim();
  if (!isRealYmd(issueDate)) throw new RenewalCentreError(400, 'INVALID_ISSUE_DATE', 'Enter the issue date as YYYY-MM-DD.');
  if (!isRealYmd(expiryDate)) throw new RenewalCentreError(400, 'INVALID_EXPIRY', 'Enter the expiry date as YYYY-MM-DD.');
  if (daysUntil(today, issueDate) > 1) throw new RenewalCentreError(400, 'ISSUE_DATE_IN_FUTURE', 'The issue date cannot be in the future.');
  if (expiryDate <= issueDate) throw new RenewalCentreError(400, 'EXPIRY_BEFORE_ISSUE', 'The expiry date must be after the issue date.');
  if (expiryDate < today) {
    throw new RenewalCentreError(400, 'DOCUMENT_ALREADY_EXPIRED', 'This operating licence has already expired. Upload the renewed one.');
  }
  const path = String(body.documentPath ?? '').trim();
  const prefix = `driver_documents/${callerUid}/`;
  if (!path.startsWith(prefix) || path.includes('..') || path.length > 300 || path.length === prefix.length) {
    throw new RenewalCentreError(400, 'INVALID_DOCUMENT_PATH', 'The document must be uploaded to your own document folder.');
  }

  const flags: string[] = [];
  const stated = normalisePlate(body.statedPlate);
  if (!stated) flags.push('PLATE_NOT_STATED');
  else if (vehicle.plate && stated !== vehicle.plate) flags.push('PLATE_MISMATCH');
  if (!vehicle.plate) flags.push('VEHICLE_PLATE_UNKNOWN');
  const validityDays = daysUntil(issueDate, expiryDate);
  if (validityDays > 366 * 6 || validityDays < 30) flags.push('UNUSUAL_VALIDITY_PERIOD');
  const dup = { docs: await collectAll(db.collection(OP_LICENCES).where('documentNumber', '==', documentNumber), { label: 'op-licence-document-number', ceiling: 5000 }) };
  const key = vehicleKey(vehicle.source, vehicle.vehicleId);
  if (dup.docs.some((d) => d.get('vehicleKey') !== key && d.get('status') !== 'REJECTED')) flags.push('DOCUMENT_NUMBER_USED_ELSEWHERE');
  const qualityVerdict = String((body.quality as any)?.verdict ?? '').toUpperCase();
  if (qualityVerdict === 'RETAKE') flags.push('QUALITY_RETAKE_ADVISED');

  const stateRef = db.collection(OP_LICENCE_STATE).doc(key);
  const recordRef = db.collection(OP_LICENCES).doc();
  const out = await db.runTransaction(async (tx) => {
    const state = await tx.get(stateRef);
    const pendingId = state.exists ? (state.get('pendingRecordId') as string | null) : null;
    let pendingDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    if (pendingId) {
      pendingDoc = await tx.get(db.collection(OP_LICENCES).doc(pendingId));
      if (pendingDoc.exists && pendingDoc.get('documentPath') === path) {
        // double-tap / retry of the same upload: no duplicate record
        return { recordId: pendingDoc.id, replayed: true, flags: (pendingDoc.get('flags') as string[]) || [] };
      }
    }
    if (pendingDoc?.exists) {
      tx.set(
        pendingDoc.ref,
        {
          status: 'SUPERSEDED',
          supersededBy: recordRef.id,
          history: [...(((pendingDoc.get('history') as unknown[]) || []).slice(-30)), { at: nowMs, action: 'SUPERSEDED_BY_NEW_UPLOAD', actor: callerUid }],
        },
        { merge: true }
      );
    }
    tx.set(recordRef, {
      recordId: recordRef.id,
      vehicleKey: key,
      source: vehicle.source,
      vehicleId: vehicle.vehicleId,
      ownerUid: vehicle.ownerUid,
      submittedBy: callerUid,
      plateOnVehicle: vehicle.plate,
      statedPlate: stated,
      documentNumber,
      claimedIssueDate: issueDate,
      claimedExpiryDate: expiryDate,
      documentPath: path,
      status: 'SUBMITTED',
      flags,
      quality: { clientVerdict: qualityVerdict || null },
      verification: { ocr: 'NOT_CONFIGURED', provider: null, note: 'No OCR or document-verification provider is configured; staff review is required.' },
      history: [{ at: nowMs, action: 'SUBMITTED', actor: callerUid }],
      submittedAtMs: nowMs,
    });
    tx.set(
      stateRef,
      {
        vehicleKey: key,
        source: vehicle.source,
        vehicleId: vehicle.vehicleId,
        ownerUid: vehicle.ownerUid,
        audience: vehicle.audience,
        plate: vehicle.plate,
        pendingRecordId: recordRef.id,
        updatedAt: nowMs,
        createdAt: state.exists ? state.get('createdAt') : nowMs,
      },
      { merge: true }
    );
    return { recordId: recordRef.id, replayed: false, flags };
  });
  if (!out.replayed) {
    await recordRenewalAudit({ type: 'OPERATING_LICENCE_SUBMITTED', actor: callerUid, subjectUid: vehicle.ownerUid, subjectKey: key, detail: { recordId: out.recordId, flags: out.flags } });
  }
  return {
    recordId: out.recordId,
    status: 'SUBMITTED' as const,
    replayed: out.replayed,
    flags: out.flags,
    message: 'Thank you. Your operating licence has been sent for review. An upload is not an approval — we will tell you when it has been checked.',
  };
}

/* ------------------------------------------------------------------ staff decision */

export const OPERATING_LICENCE_REVIEW_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'];

export interface DecideOperatingLicenceBody {
  decision?: unknown;
  reason?: unknown;
  verified?: { documentNumber?: unknown; issueDate?: unknown; expiryDate?: unknown; plate?: unknown } | null;
  acknowledgeFlagsReason?: unknown;
}

export async function decideOperatingLicence(adminUid: string, recordId: string, body: DecideOperatingLicenceBody, nowMs = Date.now()) {
  const decision = String(body.decision ?? '').toUpperCase();
  if (!['APPROVE', 'REJECT', 'REQUEST_CORRECTIONS'].includes(decision)) {
    throw new RenewalCentreError(400, 'BAD_DECISION', 'Choose approve, reject or request corrections.');
  }
  const reason = clip(body.reason, 500);
  if (decision !== 'APPROVE' && reason.length < 5) {
    throw new RenewalCentreError(400, 'REASON_REQUIRED', 'Give the person a clear reason so they know what to fix.');
  }
  const today = todayJohannesburg(nowMs);
  const recordRef = db.collection(OP_LICENCES).doc(recordId);

  const result = await db.runTransaction(async (tx) => {
    const rec = await tx.get(recordRef);
    if (!rec.exists) throw new RenewalCentreError(404, 'NOT_FOUND', 'Submission not found.');
    const r = rec.data()!;
    if (r.status !== 'SUBMITTED') {
      throw new RenewalCentreError(409, 'ALREADY_DECIDED', 'This submission has already been decided or replaced.');
    }
    const stateRef = db.collection(OP_LICENCE_STATE).doc(String(r.vehicleKey));
    const state = await tx.get(stateRef);
    const history = [...((r.history as unknown[]) || []).slice(-30)];
    const stateData = state.data() ?? {};

    if (decision === 'APPROVE') {
      const v = body.verified ?? {};
      const issueDate = String(v.issueDate ?? '').trim();
      const expiryDate = String(v.expiryDate ?? '').trim();
      const documentNumber = clip(v.documentNumber, 40).toUpperCase();
      const plate = normalisePlate(v.plate);
      if (!isRealYmd(issueDate) || !isRealYmd(expiryDate)) {
        throw new RenewalCentreError(400, 'VERIFIED_DATES_REQUIRED', 'Enter the issue and expiry dates as printed on the document you checked.');
      }
      if (expiryDate <= issueDate) throw new RenewalCentreError(400, 'EXPIRY_BEFORE_ISSUE', 'The expiry date must be after the issue date.');
      if (expiryDate < today) throw new RenewalCentreError(409, 'DOCUMENT_EXPIRED', 'This document has already expired and cannot be approved.');
      if (!documentNumber) throw new RenewalCentreError(400, 'VERIFIED_NUMBER_REQUIRED', 'Enter the document number from the document.');
      if (!plate) throw new RenewalCentreError(400, 'VERIFIED_PLATE_REQUIRED', 'Enter the registration number printed on the document.');
      const blockingFlags = ((r.flags as string[]) || []).filter((f) => BLOCKING_FLAGS.includes(f));
      const mismatchNow = !!r.plateOnVehicle && plate !== r.plateOnVehicle;
      const needsAck = blockingFlags.length > 0 || mismatchNow;
      const ack = clip(body.acknowledgeFlagsReason, 500);
      if (needsAck && ack.length < 10) {
        throw new RenewalCentreError(
          409,
          'FLAGS_MUST_BE_RESOLVED',
          mismatchNow
            ? 'The registration number on the document does not match this vehicle. Reject it, or explain in writing why it is acceptable.'
            : 'This submission was flagged (mismatch or reused document number). Explain in writing how it was resolved before approving.'
        );
      }
      if (r.submittedBy === adminUid) {
        throw new RenewalCentreError(403, 'SELF_REVIEW', 'You cannot approve your own submission.');
      }
      history.push({ at: nowMs, action: 'APPROVED', actor: adminUid, ...(needsAck ? { acknowledgedFlags: ack } : {}) });
      tx.set(
        recordRef,
        {
          status: 'APPROVED',
          decidedBy: adminUid,
          decidedAtMs: nowMs,
          verified: { documentNumber, issueDate, expiryDate, plate },
          history,
        },
        { merge: true }
      );
      const prevApproved = stateData.approvedRecordId as string | undefined;
      if (prevApproved && prevApproved !== recordId) {
        const prevRef = db.collection(OP_LICENCES).doc(prevApproved);
        tx.set(prevRef, { status: 'SUPERSEDED', supersededBy: recordId, supersededAtMs: nowMs }, { merge: true });
      }
      tx.set(
        stateRef,
        {
          approvedRecordId: recordId,
          approvedExpiry: expiryDate,
          approvedIssueDate: issueDate,
          approvedDocumentLast4: documentNumber.slice(-4),
          pendingRecordId: null,
          lastDecision: 'APPROVED',
          lastReason: FieldValue.delete(),
          updatedAt: nowMs,
        },
        { merge: true }
      );
      return { status: 'APPROVED', record: r, expiryDate };
    }

    history.push({ at: nowMs, action: decision, actor: adminUid, reason });
    const status = decision === 'REJECT' ? 'REJECTED' : 'CORRECTIONS_REQUESTED';
    tx.set(recordRef, { status, decidedBy: adminUid, decidedAtMs: nowMs, decisionReason: reason, history }, { merge: true });
    tx.set(
      stateRef,
      { pendingRecordId: null, lastDecision: status, lastReason: reason, updatedAt: nowMs },
      { merge: true }
    );
    return { status, record: r, expiryDate: null };
  });

  const r = result.record;
  // Mirror the authoritative approved dates where other gates read them. Staff-set only.
  try {
    if (result.status === 'APPROVED') {
      if (r.source === 'DRIVER_VEHICLE') {
        await db.collection('users').doc(String(r.vehicleId)).set(
          { vehicleInfo: { operatingLicenceExpiryDate: result.expiryDate, operatingLicenceReviewStatus: 'APPROVED' } },
          { merge: true }
        );
        const { upsertVehicleComplianceFromUser } = await import('../vehicleComplianceService');
        await upsertVehicleComplianceFromUser(String(r.vehicleId));
      } else {
        await db.collection('taxi_vehicles').doc(String(r.vehicleId)).set(
          { operatingLicenceExpiryDate: result.expiryDate, operatingLicenceReviewStatus: 'APPROVED' },
          { merge: true }
        );
      }
    }
  } catch {
    /* the approved record + state doc are authoritative; mirrors are best effort */
  }
  await recordRenewalAudit({
    type: `OPERATING_LICENCE_${result.status}`,
    actor: adminUid,
    subjectUid: r.ownerUid,
    subjectKey: r.vehicleKey,
    detail: { recordId, reason: reason || null, expiryDate: result.expiryDate },
  });
  return { recordId, status: result.status, expiryDate: result.expiryDate };
}

/* ------------------------------------------------------------------ state, gate, overview */

export interface OperatingLicenceView {
  vehicleKey: string;
  source: VehicleSource;
  vehicleId: string;
  plate: string;
  label: string;
  approvedExpiry: string | null;
  classification: Classified;
  flags: string[];
  lastDecision: string | null;
}

function submissionFrom(state: Record<string, any>): SubmissionState {
  if (state.pendingRecordId) return 'SUBMITTED';
  if (state.lastDecision === 'REJECTED') return 'REJECTED';
  if (state.lastDecision === 'CORRECTIONS_REQUESTED') return 'CORRECTIONS_REQUESTED';
  return 'NONE';
}

export function viewOperatingLicenceState(
  key: string,
  state: Record<string, any> | null,
  fallback: { source: VehicleSource; vehicleId: string; plate: string },
  today: string,
  policy: RenewalPolicyConfig
): OperatingLicenceView {
  const s = state ?? {};
  // A superseded/old approval does not matter: approvedExpiry is only ever written by an approval.
  const classification = classifyRenewal({
    approvedExpiry: typeof s.approvedExpiry === 'string' ? s.approvedExpiry : null,
    today,
    submission: submissionFrom(s),
    rejectionReason: s.lastReason ?? null,
    config: policy,
    label: 'Operating licence',
  });
  return {
    vehicleKey: key,
    source: fallback.source,
    vehicleId: fallback.vehicleId,
    plate: String(s.plate || fallback.plate || ''),
    label: `Operating licence — ${s.plate || fallback.plate || fallback.vehicleId}`,
    approvedExpiry: typeof s.approvedExpiry === 'string' ? s.approvedExpiry : null,
    classification,
    flags: [],
    lastDecision: s.lastDecision ?? null,
  };
}

export interface GateResult {
  blocked: boolean;
  code: string | null;
  message: string | null;
  status: RenewalStatus | 'NO_RECORD';
  enforcement: string;
}

/** Backend gate. Reads the staff-approved record only; a fake expiry date written anywhere else has no effect. */
export async function operatingLicenceGate(
  source: VehicleSource,
  vehicleId: string,
  audience: OperatingLicenceAudience,
  nowMs = Date.now(),
  policyOverride?: RenewalPolicyConfig
): Promise<GateResult> {
  if (process.env.NODE_ENV === 'test' && process.env.ELITE_JEST_FIRESTORE_REACHABLE === 'false') {
    throw new Error(
      'Firestore emulator unreachable — operating licence gate cannot run. Start a loopback emulator for this suite.'
    );
  }
  const policy = policyOverride ?? (await loadRenewalPolicy());
  const enforcement = policy.operatingLicence[audience];
  const key = vehicleKey(source, vehicleId);
  const snap = await db.collection(OP_LICENCE_STATE).doc(key).get();
  if (!snap.exists) {
    if (enforcement === 'REQUIRE') {
      return { blocked: true, code: 'OPERATING_LICENCE_MISSING', status: 'NO_RECORD', enforcement, message: 'An approved operating licence is required for this vehicle. Upload it in the Renewal Centre.' };
    }
    return { blocked: false, code: null, message: null, status: 'NO_RECORD', enforcement };
  }
  const view = viewOperatingLicenceState(key, snap.data()!, { source, vehicleId, plate: '' }, todayJohannesburg(nowMs), policy);
  if (enforcement === 'TRACK_ONLY' || view.classification.validNow) {
    return { blocked: false, code: null, message: null, status: view.classification.status, enforcement };
  }
  const code = view.classification.status === 'EXPIRED' ? 'OPERATING_LICENCE_EXPIRED' : view.classification.status === 'AWAITING_REVIEW' ? 'OPERATING_LICENCE_PENDING_REVIEW' : 'OPERATING_LICENCE_NOT_VALID';
  if (!snap.get('approvedExpiry') && enforcement === 'ENFORCE' && view.classification.status === 'ACTION_REQUIRED') {
    // ENFORCE blocks only records that exist and are not valid; ACTION_REQUIRED with no approval is a REQUIRE case.
    return { blocked: false, code: null, message: null, status: view.classification.status, enforcement };
  }
  return { blocked: true, code, status: view.classification.status, enforcement, message: view.classification.nextAction };
}

export interface FleetOverview {
  rows: Array<OperatingLicenceView & { ownerUid: string; registration: string }>;
  summary: { total: number; compliant: number; dueSoon: number; expired: number; awaitingReview: number; rejected: number; actionRequired: number };
}

function summarise(rows: FleetOverview['rows']): FleetOverview['summary'] {
  const count = (pred: (s: RenewalStatus) => boolean) => rows.filter((r) => pred(r.classification.status)).length;
  return {
    total: rows.length,
    compliant: count((s) => s === 'VALID'),
    dueSoon: count((s) => s === 'DUE_SOON' || s === 'RENEWAL_REQUIRED'),
    expired: count((s) => s === 'EXPIRED'),
    awaitingReview: count((s) => s === 'AWAITING_REVIEW'),
    rejected: count((s) => s === 'REJECTED'),
    actionRequired: count((s) => s === 'ACTION_REQUIRED'),
  };
}

/** Fleet manager / operator overview of THEIR OWN vehicles only. */
export async function fleetOperatingLicenceOverview(ownerUid: string, nowMs = Date.now()): Promise<FleetOverview> {
  const policy = await loadRenewalPolicy();
  const today = todayJohannesburg(nowMs);
  // Every vehicle the owner has (a large fleet must never be silently cut off at a page).
  const vehicleDocs = await collectAll(db.collection('taxi_vehicles').where('ownerUid', '==', ownerUid), { label: 'renewals:fleetVehicles' });
  return buildOverview(
    vehicleDocs.filter((d) => !['REMOVED', 'DUPLICATE_HELD'].includes(String(d.get('operatingStatus')))),
    policy,
    today
  );
}

/** Staff overview (all owners, or one fleet). Bounded. */
export async function adminOperatingLicenceOverview(opts: { ownerUid?: string; status?: string; limit?: number } = {}, nowMs = Date.now()): Promise<FleetOverview> {
  const policy = await loadRenewalPolicy();
  const today = todayJohannesburg(nowMs);
  let q: FirebaseFirestore.Query = db.collection('taxi_vehicles');
  if (opts.ownerUid) q = q.where('ownerUid', '==', opts.ownerUid);
  // The summary must describe ALL vehicles; limit only trims the (most urgent first) rows that are returned.
  const vehicleDocs = await collectAll(q, { label: 'renewals:adminVehicles' });
  const ov = await buildOverview(
    vehicleDocs.filter((d) => !['REMOVED', 'DUPLICATE_HELD'].includes(String(d.get('operatingStatus')))),
    policy,
    today
  );
  const filtered = opts.status ? ov.rows.filter((r) => r.classification.status === opts.status) : ov.rows;
  const rows = opts.limit ? filtered.slice(0, Math.max(1, opts.limit)) : filtered;
  return { rows, summary: ov.summary };
}

async function buildOverview(vehicles: FirebaseFirestore.QueryDocumentSnapshot[], policy: RenewalPolicyConfig, today: string): Promise<FleetOverview> {
  const refs = vehicles.map((v) => db.collection(OP_LICENCE_STATE).doc(vehicleKey('TAXI_VEHICLE', v.id)));
  const states = refs.length ? await db.getAll(...refs) : [];
  const rows = vehicles.map((v, i) => {
    const view = viewOperatingLicenceState(
      vehicleKey('TAXI_VEHICLE', v.id),
      states[i]?.exists ? states[i].data()! : null,
      { source: 'TAXI_VEHICLE', vehicleId: v.id, plate: normalisePlate(v.get('registration')) },
      today,
      policy
    );
    return { ...view, ownerUid: String(v.get('ownerUid')), registration: String(v.get('registration') || '') };
  });
  rows.sort((a, b) => RENEWAL_STATUS_PRIORITY[b.classification.status] - RENEWAL_STATUS_PRIORITY[a.classification.status]);
  return { rows, summary: summarise(rows) };
}

/** Staff work queue: submissions waiting for review (oldest first). Flags shown so suspicious ones are triaged. */
export async function listOperatingLicenceQueue(limit = 100) {
  // Every SUBMITTED record, oldest first, then cut (was: any 200 rows sorted afterwards, hiding the oldest beyond 200).
  const submitted = (await collectAll(db.collection(OP_LICENCES).where('status', '==', 'SUBMITTED'), { label: 'op-licence-queue' }))
    .map((d) => d.data())
    .sort((a, b) => Number(a.submittedAtMs) - Number(b.submittedAtMs));
  const items = submitted
    .slice(0, Math.min(Math.max(limit, 1), 200))
    .map((r) => ({
      recordId: r.recordId,
      vehicleKey: r.vehicleKey,
      ownerUid: r.ownerUid,
      plateOnVehicle: r.plateOnVehicle,
      statedPlate: r.statedPlate,
      documentNumber: r.documentNumber,
      claimedIssueDate: r.claimedIssueDate,
      claimedExpiryDate: r.claimedExpiryDate,
      documentPath: r.documentPath,
      flags: r.flags || [],
      priority: ((r.flags as string[]) || []).some((f) => BLOCKING_FLAGS.includes(f)) ? 'HIGH' : 'NORMAL',
      submittedAtMs: r.submittedAtMs,
      history: r.history || [],
    }));
  return { items, count: items.length };
}

/* ------------------------------------------------------------------ Elite Scan */

export interface EliteScanValidity {
  rawStatus: string;
  approvedExpiry: string | null;
  verifiedAtMs: number | null;
  renewalDueAtMs: number | null;
  classification: Classified;
}

export async function eliteScanValidity(uid: string, user: Record<string, any>, nowMs = Date.now(), policy?: RenewalPolicyConfig): Promise<EliteScanValidity> {
  const cfg = policy ?? (await loadRenewalPolicy());
  const today = todayJohannesburg(nowMs);
  const rawStatus = String(user.vehicleInfo?.eliteScanStatus ?? '').toUpperCase();
  const ledger = user.eliteScanLedger ?? {};
  const dueMs = Number(ledger.renewalDueAtMs);
  const hasDue = Number.isFinite(dueMs) && dueMs > 0;
  // Only a scan that STAFF approved (the ledger due date is server-written on approval) carries an expiry.
  const everApproved = !!ledger.lastApprovedScanId || rawStatus === 'APPROVED' || rawStatus === 'EXPIRED';
  const approvedExpiry = hasDue && everApproved ? todayJohannesburg(dueMs) : null;
  let verifiedAtMs: number | null = Number(ledger.lastApprovedAtMs) || null;
  if (!verifiedAtMs && ledger.lastApprovedScanId) {
    const scan = await db.collection('elite_scans').doc(String(ledger.lastApprovedScanId)).get();
    verifiedAtMs = toMs(scan.get('decidedAt')) || toMs(scan.get('updatedAt')) || null;
  }
  let submission: SubmissionState = 'NONE';
  let reason: string | null = null;
  if (['AWAITING_MANUAL_REVIEW', 'PENDING', 'PENDING_REVIEW', 'SUBMITTED', 'AI_SCORED'].includes(rawStatus)) submission = 'SUBMITTED';
  else if (rawStatus === 'REJECTED') submission = 'REJECTED';
  else if (rawStatus === 'CORRECTIONS_REQUESTED') submission = 'CORRECTIONS_REQUESTED';
  if (submission === 'REJECTED' || submission === 'CORRECTIONS_REQUESTED') {
    const scans = { docs: await collectAll(db.collection('elite_scans').where('driverUid', '==', uid), { label: 'driver-elite-scans', ceiling: 5000 }) };
    const last = scans.docs.map((d) => d.data()).sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt))[0];
    reason = last?.adminNotes || last?.correctionInstructions || null;
  }
  // A status that is not APPROVED can never be valid, whatever the stored dates say.
  const effectiveExpiry = rawStatus === 'APPROVED' || rawStatus === 'EXPIRED' || submission === 'SUBMITTED' ? approvedExpiry : null;
  const classification = classifyRenewal({ approvedExpiry: effectiveExpiry, today, submission, rejectionReason: reason, config: cfg, label: 'Elite Scan' });
  // Statuses other than APPROVED never count as valid even if a date is on file (e.g. downgraded / not yet re-approved).
  if (rawStatus !== 'APPROVED' && classification.validNow) {
    return {
      rawStatus,
      approvedExpiry,
      verifiedAtMs,
      renewalDueAtMs: hasDue ? dueMs : null,
      classification: { ...classification, validNow: false, status: classification.pendingReview ? 'AWAITING_REVIEW' : 'ACTION_REQUIRED', nextAction: 'Your Elite Scan is not currently approved. Complete or resubmit your scan.' },
    };
  }
  return { rawStatus, approvedExpiry, verifiedAtMs, renewalDueAtMs: hasDue ? dueMs : null, classification };
}

/** Marks an approved-but-overdue scan as EXPIRED so it cannot silently stay "approved". Idempotent. */
export async function expireEliteScanIfDue(uid: string, nowMs = Date.now()): Promise<boolean> {
  const ref = db.collection('users').doc(uid);
  const expired = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const u = snap.data();
    if (!snap.exists || !u) return false;
    if (String(u.vehicleInfo?.eliteScanStatus ?? '').toUpperCase() !== 'APPROVED') return false;
    const due = Number(u.eliteScanLedger?.renewalDueAtMs);
    if (!Number.isFinite(due) || due <= 0 || due >= nowMs) return false;
    const history = Array.isArray(u.eliteScanLedger?.history) ? u.eliteScanLedger.history.slice(-20) : [];
    history.push({ at: nowMs, event: 'EXPIRED', previousStatus: 'APPROVED', renewalDueAtMs: due });
    tx.set(ref, { vehicleInfo: { eliteScanStatus: 'EXPIRED' }, eliteScanLedger: { expiredAtMs: nowMs, history } }, { merge: true });
    return true;
  });
  if (expired) await recordRenewalAudit({ type: 'ELITE_SCAN_EXPIRED', actor: 'system', subjectUid: uid, subjectKey: `ELITE_SCAN__${uid}` });
  return expired;
}

/* ------------------------------------------------------------------ Renewal Centre (aggregate) */

export interface RenewalItem {
  key: string;
  category: 'ELITE_SCAN' | 'OPERATING_LICENCE' | 'DRIVER_LICENCE' | 'PRDP' | 'VEHICLE_LICENCE_DISC' | 'VEHICLE_INSURANCE' | 'ELITE_OPERATING_DISC';
  label: string;
  status: RenewalStatus;
  statusLabel: string;
  validNow: boolean;
  expiryDate: string | null;
  daysUntil: number | null;
  verifiedAtMs?: number | null;
  nextAction: string;
  rejectionReason?: string | null;
  canSubmit: boolean;
  submitPath: string | null;
  vehicle?: { source: VehicleSource; vehicleId: string; plate: string };
}

export interface RenewalHistoryEntry {
  at: number;
  category: string;
  label: string;
  event: string;
  detail?: string | null;
}

function fromDocumentRow(row: any, policy: RenewalPolicyConfig, today: string): RenewalItem | null {
  if (row.status === 'NOT_REQUIRED') return null;
  const expiry = row.verified && row.expiryDate ? row.expiryDate : null;
  let submission: SubmissionState = 'NONE';
  if (row.renewalInProgress || row.status === 'RENEWAL_IN_REVIEW') submission = 'SUBMITTED';
  const c = classifyRenewal({ approvedExpiry: expiry, today, submission, config: policy, label: row.label });
  const category = ({
    DRIVING_LICENCE: 'DRIVER_LICENCE',
    PRDP: 'PRDP',
    OPERATING_DISC: 'ELITE_OPERATING_DISC',
    VEHICLE_LICENCE_DISC: 'VEHICLE_LICENCE_DISC',
    VEHICLE_INSURANCE: 'VEHICLE_INSURANCE',
  } as Record<string, RenewalItem['category']>)[row.kind];
  if (!category) return null;
  const renewable = ['DRIVING_LICENCE', 'PRDP', 'VEHICLE_LICENCE_DISC', 'VEHICLE_INSURANCE'].includes(row.kind);
  return {
    key: `DOC__${row.kind}`,
    category,
    label: row.label,
    status: c.status,
    statusLabel: RENEWAL_STATUS_LABEL[c.status],
    validNow: c.validNow,
    expiryDate: expiry,
    daysUntil: c.daysUntil,
    nextAction: row.kind === 'OPERATING_DISC' && !c.validNow ? 'Renew your Elite Go operating disc in the Disc section.' : c.nextAction,
    canSubmit: renewable && !c.pendingReview,
    submitPath: renewable ? `/api/v1/driver/document-expiry/${row.kind}/renewal` : null,
  };
}

export async function getRenewalCentre(uid: string, nowMs = Date.now()) {
  const policy = await loadRenewalPolicy();
  const today = todayJohannesburg(nowMs);
  const userSnap = await db.collection('users').doc(uid).get();
  const user = (userSnap.data() ?? {}) as Record<string, any>;
  const items: RenewalItem[] = [];
  const history: RenewalHistoryEntry[] = [];

  // Elite Scan
  if (user.role === 'DRIVER' || user.vehicleInfo?.eliteScanStatus) {
    const v = await eliteScanValidity(uid, user, nowMs, policy);
    items.push({
      key: 'ELITE_SCAN',
      category: 'ELITE_SCAN',
      label: 'Elite Scan vehicle verification',
      status: v.classification.status,
      statusLabel: RENEWAL_STATUS_LABEL[v.classification.status],
      validNow: v.classification.validNow,
      expiryDate: v.approvedExpiry,
      daysUntil: v.classification.daysUntil,
      verifiedAtMs: v.verifiedAtMs,
      nextAction: v.classification.nextAction,
      rejectionReason: v.rawStatus === 'REJECTED' || v.rawStatus === 'CORRECTIONS_REQUESTED' ? v.classification.nextAction : null,
      canSubmit: !v.classification.pendingReview,
      submitPath: null, // scans are taken in the app/web Elite Scan flow
    });
    const scans = { docs: await collectAll(db.collection('elite_scans').where('driverUid', '==', uid), { label: 'renewal-driver-elite-scans', ceiling: 20000 }) };
    for (const d of scans.docs) {
      const s = d.data();
      history.push({ at: toMs(s.decidedAt) || toMs(s.createdAt), category: 'ELITE_SCAN', label: 'Elite Scan', event: String(s.reviewStatus || 'SUBMITTED'), detail: s.adminNotes || null });
    }
    for (const h of Array.isArray(user.eliteScanLedger?.history) ? user.eliteScanLedger.history : []) {
      history.push({ at: Number(h.at) || 0, category: 'ELITE_SCAN', label: 'Elite Scan', event: String(h.event || 'EVENT') });
    }
  }

  // Standard documents (licence, PrDP, vehicle licence disc, insurance, Elite Go operating disc)
  if (user.role === 'DRIVER') {
    try {
      const { loadDriverDocumentStatus } = await import('../documentExpiryService');
      const doc = await loadDriverDocumentStatus(uid, nowMs);
      for (const row of doc.rows) {
        const item = fromDocumentRow(row, policy, today);
        if (item) items.push(item);
      }
    } catch {
      /* the rest of the centre must still render */
    }
    const renewals = { docs: await collectAll(db.collection('document_renewals').where('driverUid', '==', uid), { label: 'renewal-driver-doc-renewals', ceiling: 20000 }) };
    for (const d of renewals.docs) {
      const r = d.data();
      history.push({ at: Number(r.decidedAtMs || r.submittedAtMs) || 0, category: String(r.kind), label: String(r.kind).replace(/_/g, ' ').toLowerCase(), event: String(r.status), detail: r.decisionReason ?? null });
    }
  }

  // Operating licence: the driver's own vehicle and any taxi/fleet vehicles they own
  const vehicles: Array<{ source: VehicleSource; vehicleId: string; plate: string }> = [];
  if (user.role === 'DRIVER' && user.vehicleInfo?.registrationNumber) {
    vehicles.push({ source: 'DRIVER_VEHICLE', vehicleId: uid, plate: normalisePlate(user.vehicleInfo.registrationNumber) });
  }
  const taxi = { docs: await collectAll(db.collection('taxi_vehicles').where('ownerUid', '==', uid), { label: 'renewal-owner-vehicles', ceiling: 20000 }) };
  for (const t of taxi.docs) {
    if (['REMOVED', 'DUPLICATE_HELD'].includes(String(t.get('operatingStatus')))) continue;
    vehicles.push({ source: 'TAXI_VEHICLE', vehicleId: t.id, plate: normalisePlate(t.get('registration')) });
  }
  if (vehicles.length) {
    const states = await db.getAll(...vehicles.map((v) => db.collection(OP_LICENCE_STATE).doc(vehicleKey(v.source, v.vehicleId))));
    vehicles.forEach((veh, i) => {
      const view = viewOperatingLicenceState(vehicleKey(veh.source, veh.vehicleId), states[i].exists ? states[i].data()! : null, veh, today, policy);
      const c = view.classification;
      items.push({
        key: `OPERATING_LICENCE__${vehicleKey(veh.source, veh.vehicleId)}`,
        category: 'OPERATING_LICENCE',
        label: view.label,
        status: c.status,
        statusLabel: RENEWAL_STATUS_LABEL[c.status],
        validNow: c.validNow,
        expiryDate: view.approvedExpiry,
        daysUntil: c.daysUntil,
        nextAction: c.nextAction,
        rejectionReason: view.lastDecision === 'REJECTED' || view.lastDecision === 'CORRECTIONS_REQUESTED' ? states[i].get('lastReason') ?? null : null,
        canSubmit: !c.pendingReview,
        submitPath: '/api/v1/renewals/operating-licence',
        vehicle: veh,
      });
    });
    const recs = { docs: await collectAll(db.collection(OP_LICENCES).where('ownerUid', '==', uid), { label: 'renewal-owner-op-licences', ceiling: 20000 }) };
    for (const d of recs.docs) {
      const r = d.data();
      for (const h of (r.history as any[]) || []) {
        history.push({ at: Number(h.at) || 0, category: 'OPERATING_LICENCE', label: `Operating licence — ${r.plateOnVehicle || r.vehicleId}`, event: String(h.action), detail: h.reason ?? null });
      }
    }
  }

  items.sort((a, b) => RENEWAL_STATUS_PRIORITY[b.status] - RENEWAL_STATUS_PRIORITY[a.status]);
  history.sort((a, b) => b.at - a.at);
  const top = items.find((i) => RENEWAL_STATUS_PRIORITY[i.status] > 0) ?? null;
  const summary = {
    total: items.length,
    valid: items.filter((i) => i.status === 'VALID').length,
    attentionNeeded: items.filter((i) => RENEWAL_STATUS_PRIORITY[i.status] >= RENEWAL_STATUS_PRIORITY.RENEWAL_REQUIRED).length,
    awaitingReview: items.filter((i) => i.status === 'AWAITING_REVIEW').length,
  };
  return {
    today,
    summary,
    nextRequiredAction: top ? { key: top.key, label: top.label, status: top.status, text: top.nextAction } : { key: null, label: null, status: 'VALID' as RenewalStatus, text: 'Everything is up to date.' },
    items,
    outstanding: items.filter((i) => i.status === 'AWAITING_REVIEW' || i.status === 'ACTION_REQUIRED'),
    history: history.slice(0, 80),
    ocr: 'NOT_CONFIGURED' as const,
    guidance:
      'Uploading a document is not the same as approval. Staff check every document. We do not read documents automatically.',
  };
}
