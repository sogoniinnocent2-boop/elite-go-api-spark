/**
 * Vehicle eligibility — registration evaluation, server-side sync, and the Admin review queue.
 *
 * Authority model:
 *  - The rules engine (`evaluateVehicleEligibility`) is the ONLY authority. Clients may preview
 *    with `evaluateDeclaredVehicle`, but a client verdict is never trusted: `syncDriverVehicleEligibility`
 *    re-reads the stored vehicle and re-evaluates it server-side, and go-online / Elite Scan approval
 *    re-evaluate again.
 *  - An uncertain vehicle (MANUAL_REVIEW) opens a queue entry. An Admin decision needs a written reason
 *    and is written to an append-only event log. A REJECTED evaluation can never be approved.
 *  - Admin approval of eligibility is NOT vehicle approval: Elite Scan inspection is still required.
 *  - Any change to the vehicle fingerprint (make/model/year/seats/declared type) voids a previous Admin confirmation.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { logAdminAction } from '../audit/auditLogger';
import {
  DEFAULT_MIN_TAXI_VEHICLE_YEAR,
  DEFAULT_MIN_VEHICLE_YEAR,
  evaluateVehicleEligibility,
  resolveVehicleYearFloors,
  type VehicleEligibilityResult,
  type VehicleRoleAudience,
} from './vehiclePolicy';

export const REVIEW_COLLECTION = 'vehicle_eligibility_reviews';
export const EVENTS_COLLECTION = 'vehicle_eligibility_events';

export const BODY_TYPES = [
  'SEDAN',
  'HATCHBACK',
  'SUV',
  'MPV',
  'STATION_WAGON',
  'PEOPLE_CARRIER',
  'MINIBUS',
  'OTHER',
] as const;
export type VehicleBodyType = (typeof BODY_TYPES)[number];

export class VehicleEligibilityError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function clip(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

export interface DeclaredVehicle {
  make: string;
  model: string;
  year: string;
  passengerCapacity: number | null;
  bodyType: VehicleBodyType | null;
  color: string;
}

/** Validate shape/size of a client-declared vehicle. Never decides eligibility. */
export function parseDeclaredVehicle(body: Record<string, unknown> | null | undefined): DeclaredVehicle {
  const b = body ?? {};
  const make = clip(b.make, 60);
  const model = clip(b.model, 80);
  const year = clip(b.year, 4);
  const colour = clip(b.color ?? b.colour, 40);
  const problems: string[] = [];
  if (!make) problems.push('Vehicle make is required.');
  if (!model) problems.push('Vehicle model is required.');
  if (!/^\d{4}$/.test(year)) problems.push('Vehicle year must be a four-digit model year.');

  let capacity: number | null = null;
  const rawCap = b.passengerCapacity ?? b.seatCapacity ?? b.capacity;
  if (rawCap !== undefined && rawCap !== null && String(rawCap).trim() !== '') {
    const n = typeof rawCap === 'number' ? rawCap : Number(String(rawCap).trim());
    if (!Number.isInteger(n)) problems.push('Seating capacity must be a whole number.');
    else capacity = n;
  } else {
    problems.push('Seating capacity is required.');
  }

  let bodyType: VehicleBodyType | null = null;
  const rawBody = clip(b.bodyType, 40).toUpperCase().replace(/[\s-]+/g, '_');
  if (rawBody) {
    if (!(BODY_TYPES as readonly string[]).includes(rawBody)) {
      problems.push(`Body type must be one of: ${BODY_TYPES.join(', ')}.`);
    } else {
      bodyType = rawBody as VehicleBodyType;
    }
  }

  if (problems.length) {
    throw new VehicleEligibilityError(400, 'VEHICLE_INPUT_INVALID', problems.join(' '), { problems });
  }
  return { make, model, year, passengerCapacity: capacity, bodyType, color: colour };
}

function toVehicleInfo(v: DeclaredVehicle): Record<string, unknown> {
  return {
    make: v.make,
    model: v.model,
    year: v.year,
    ...(v.passengerCapacity != null ? { passengerCapacity: v.passengerCapacity } : {}),
    // Stored under `vehicleType` (the key firestore.rules allows); the engine reads vehicleClass ?? vehicleType ?? bodyType.
    ...(v.bodyType ? { vehicleType: v.bodyType } : {}),
  };
}

export function presentEvaluation(r: VehicleEligibilityResult) {
  return {
    outcome: r.outcome,
    code: r.code,
    message: r.message,
    audience: r.audience,
    vehicleClass: r.vehicleClass,
    year: r.year,
    seats: r.seats,
    minYear: r.minYear,
    classificationSource: r.classificationSource,
    catalogueMatch: r.catalogueMatch,
    reasons: r.reasons,
  };
}

/** Stateless preview used by the registration forms. Persists nothing. */
export async function evaluateDeclaredVehicle(audienceRaw: unknown, body: Record<string, unknown>) {
  const audience = String(audienceRaw ?? 'DRIVER').toUpperCase();
  if (audience !== 'DRIVER' && audience !== 'TAXI') {
    throw new VehicleEligibilityError(400, 'AUDIENCE_INVALID', 'Audience must be DRIVER or TAXI.');
  }
  const declared = parseDeclaredVehicle(body);
  const floors = await resolveVehicleYearFloors();
  const result = evaluateVehicleEligibility({
    audience: audience as VehicleRoleAudience,
    vehicleInfo: toVehicleInfo(declared),
    minDriverYear: floors.driver,
    minTaxiYear: floors.taxi,
    // adminApprovedTaxiCategory is deliberately never accepted from a client.
  });
  return presentEvaluation(result);
}

export async function describePolicy() {
  const floors = await resolveVehicleYearFloors().catch(() => ({
    driver: DEFAULT_MIN_VEHICLE_YEAR,
    taxi: DEFAULT_MIN_TAXI_VEHICLE_YEAR,
  }));
  return {
    minYear: { DRIVER: floors.driver, TAXI: floors.taxi },
    categories: {
      SMALL_CAR: { seats: '2-5', DRIVER: true, TAXI: false },
      SIX_SEATER: { seats: '6', DRIVER: true, TAXI: true },
      SEVEN_SEATER: { seats: '7-9', DRIVER: true, TAXI: true },
      MINIBUS: { seats: '10+ (Quantum / minibus)', DRIVER: false, TAXI: true },
    },
    bodyTypes: BODY_TYPES,
    notes: [
      'Model year is the actual vehicle model year, not the registration date.',
      'Uncertain or conflicting vehicle data is sent to manual review and is never auto-approved.',
      'Eligibility is not approval: documents and the Elite Scan inspection are still required.',
    ],
  };
}

export function vehicleFingerprint(v: Record<string, unknown> | null | undefined): string {
  const x = v ?? {};
  const seats = x.passengerCapacity ?? x.seatCapacity ?? x.vehicleSeatCapacity ?? x.capacity ?? '';
  return [x.make, x.model ?? x.makeModel, x.year ?? x.vehicleYear, seats, x.vehicleType ?? x.bodyType ?? '']
    .map((p) => String(p ?? '').trim().toLowerCase())
    .join('|');
}

/** True when an Admin confirmed exactly the vehicle that is stored right now. */
export function adminConfirmedCurrentVehicle(user: Record<string, any>): boolean {
  const elig = user?.vehicleEligibility;
  if (!elig || elig.adminConfirmed !== true) return false;
  return typeof elig.fingerprint === 'string' && elig.fingerprint === vehicleFingerprint(user.vehicleInfo);
}

async function appendEvent(event: Record<string, unknown>): Promise<string> {
  const ref = db.collection(EVENTS_COLLECTION).doc();
  await ref.set({ ...event, eventId: ref.id, createdAt: Date.now() });
  return ref.id;
}

function isDriverRole(role: unknown): boolean {
  const r = String(role ?? '').toUpperCase();
  return r === 'DRIVER' || r === 'ELITE_DRIVER';
}

/**
 * Re-evaluate the vehicle stored on the signed-in driver's profile and record the verdict.
 * The caller supplies nothing but their identity — a client cannot choose the outcome.
 */
export async function syncDriverVehicleEligibility(uid: string) {
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) throw new VehicleEligibilityError(404, 'PROFILE_NOT_FOUND', 'Profile not found.');
  const user = snap.data() || {};
  if (!isDriverRole(user.role)) {
    throw new VehicleEligibilityError(403, 'NOT_A_DRIVER', 'Only Driver accounts have a Driver vehicle.');
  }
  const vehicle = (user.vehicleInfo ?? null) as Record<string, unknown> | null;
  if (!vehicle || !String(vehicle.registrationNumber ?? vehicle.make ?? '').trim()) {
    throw new VehicleEligibilityError(409, 'NO_VEHICLE', 'No vehicle has been registered yet.');
  }
  const floors = await resolveVehicleYearFloors();
  const result = evaluateVehicleEligibility({
    audience: 'DRIVER',
    vehicleInfo: { ...vehicle, vehicleSeatCapacity: user.vehicleSeatCapacity ?? vehicle.seatCapacity },
    minDriverYear: floors.driver,
    minTaxiYear: floors.taxi,
  });
  const fingerprint = vehicleFingerprint(vehicle);
  const previous = (user.vehicleEligibility ?? {}) as Record<string, any>;
  const keepConfirmation = previous.adminConfirmed === true && previous.fingerprint === fingerprint && result.outcome !== 'REJECTED';

  const summary = {
    ...presentEvaluation(result),
    fingerprint,
    adminConfirmed: keepConfirmation,
    ...(keepConfirmation ? { adminDecision: previous.adminDecision ?? null } : {}),
    evaluatedAt: Date.now(),
  };
  await userRef.update({ vehicleEligibility: summary, updatedAt: FieldValue.serverTimestamp() });

  const reviewRef = db.collection(REVIEW_COLLECTION).doc(uid);
  const reviewSnap = await reviewRef.get();
  const prevReview = reviewSnap.exists ? (reviewSnap.data() as Record<string, any>) : null;
  if (result.outcome === 'MANUAL_REVIEW' && !keepConfirmation) {
    const sameOpen = prevReview?.status === 'PENDING' && prevReview.fingerprint === fingerprint;
    if (!sameOpen) {
      await reviewRef.set({
        driverUid: uid,
        audience: 'DRIVER',
        status: 'PENDING',
        fingerprint,
        reasonCodes: result.reasons.map((r) => r.code),
        evaluation: presentEvaluation(result),
        vehicle: {
          make: vehicle.make ?? null,
          model: vehicle.model ?? null,
          year: vehicle.year ?? null,
          passengerCapacity: vehicle.passengerCapacity ?? null,
          bodyType: vehicle.vehicleType ?? vehicle.bodyType ?? null,
          registrationNumber: vehicle.registrationNumber ?? null,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await appendEvent({
        driverUid: uid,
        type: 'REVIEW_OPENED',
        actor: 'SYSTEM',
        outcome: result.outcome,
        code: result.code,
        reasonCodes: result.reasons.map((r) => r.code),
        fingerprint,
      });
    }
  } else if (prevReview?.status === 'PENDING') {
    await reviewRef.set({ status: 'SUPERSEDED', updatedAt: Date.now() }, { merge: true });
    await appendEvent({ driverUid: uid, type: 'REVIEW_SUPERSEDED', actor: 'SYSTEM', outcome: result.outcome, code: result.code, fingerprint });
  }
  if (!prevReview || prevReview.fingerprint !== fingerprint || previous.outcome !== result.outcome) {
    await appendEvent({
      driverUid: uid,
      type: 'EVALUATED',
      actor: 'SYSTEM',
      outcome: result.outcome,
      code: result.code,
      reasonCodes: result.reasons.map((r) => r.code),
      fingerprint,
    });
  }
  return { eligibility: summary };
}

export async function listReviewQueue(status = 'PENDING', limit = 100) {
  const wanted = String(status || 'PENDING').toUpperCase();
  // Whole queue, oldest request first, then cut (was: any N rows, so older requests could be hidden).
  const allDocs = await collectAll(
    wanted === 'ALL' ? db.collection(REVIEW_COLLECTION) : db.collection(REVIEW_COLLECTION).where('status', '==', wanted),
    { label: 'vehicle-eligibility-review-queue' }
  );
  const ts = (d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const v = d.data() as Record<string, any>;
    const n = Number(v.createdAt ?? v.requestedAt ?? v.createdAtMs ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  const snap = { docs: allDocs.sort((a, b) => ts(a) - ts(b)).slice(0, Math.min(limit, 200)) };
  const items = [] as Array<Record<string, unknown>>;
  for (const doc of snap.docs) {
    const review = doc.data() as Record<string, any>;
    const driverUid = String(review.driverUid || doc.id);
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() || {};
    // All of the driver's scans, newest three shown (was: any 10, which could omit the latest scan from the review).
    const scansSnap = { docs: await collectAll(db.collection('elite_scans').where('driverUid', '==', driverUid), { label: 'elite-scans-of-driver', ceiling: 20_000 }) };
    const scans = scansSnap.docs
      .map((d): Record<string, any> => ({ ...(d.data() as Record<string, any>), id: d.id }))
      .sort((a, b) => scanTime(b) - scanTime(a))
      .slice(0, 3)
      .map((s) => ({
        scanId: s.id,
        reviewStatus: s.reviewStatus ?? null,
        inspectionOutcome: s.inspectionOutcome ?? null,
        vehicleClass: s.vehicleClass ?? null,
        vehicleYear: s.vehicleYear ?? null,
        seatCapacity: s.seatCapacity ?? null,
        exteriorScore: s.exteriorScore ?? null,
        interiorScore: s.interiorScore ?? null,
        detectedIssues: Array.isArray(s.detectedIssues) ? s.detectedIssues : [],
        criticalFailures: Array.isArray(s.criticalFailures) ? s.criticalFailures : [],
        vehicleMatrixOutcome: s.vehicleMatrixOutcome ?? null,
      }));
    items.push({
      driverUid,
      driverName: user.fullName ?? null,
      status: review.status,
      audience: review.audience ?? 'DRIVER',
      vehicle: review.vehicle ?? {},
      currentVehicle: pickVehicle(user.vehicleInfo),
      evaluation: review.evaluation ?? null,
      liveEligibility: user.vehicleEligibility ?? null,
      eliteScans: scans,
      decision: review.decision ?? null,
      createdAt: review.createdAt ?? null,
      updatedAt: review.updatedAt ?? null,
    });
  }
  items.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  return { items, count: items.length };
}

function scanTime(s: Record<string, any>): number {
  const c = s.createdAt;
  if (c && typeof c.toMillis === 'function') return c.toMillis();
  if (c && typeof c._seconds === 'number') return c._seconds * 1000;
  return typeof c === 'number' ? c : 0;
}

function pickVehicle(v: Record<string, any> | undefined) {
  const x = v ?? {};
  return {
    make: x.make ?? null,
    model: x.model ?? null,
    year: x.year ?? null,
    passengerCapacity: x.passengerCapacity ?? x.seatCapacity ?? null,
    bodyType: x.vehicleType ?? x.bodyType ?? null,
    vehicleClass: x.vehicleClass ?? null,
    registrationNumber: x.registrationNumber ?? null,
    vehicleApprovalStatus: x.vehicleApprovalStatus ?? null,
    eliteScanStatus: x.eliteScanStatus ?? null,
  };
}

export async function decideDriverReview(params: {
  adminUid: string;
  driverUid: string;
  decision: unknown;
  reason: unknown;
  corrections?: { year?: unknown; capacity?: unknown; make?: unknown; model?: unknown; bodyType?: unknown } | null;
}) {
  const decision = String(params.decision ?? '').toUpperCase();
  if (decision !== 'APPROVE' && decision !== 'REJECT') {
    throw new VehicleEligibilityError(400, 'BAD_DECISION', 'Decision must be APPROVE or REJECT.');
  }
  const reason = String(params.reason ?? '').trim();
  if (reason.length < 10) {
    throw new VehicleEligibilityError(400, 'REASON_REQUIRED', 'A decision reason of at least 10 characters is required.');
  }
  const reviewRef = db.collection(REVIEW_COLLECTION).doc(params.driverUid);
  const reviewSnap = await reviewRef.get();
  if (!reviewSnap.exists || (reviewSnap.data() as any).status !== 'PENDING') {
    throw new VehicleEligibilityError(409, 'NOT_AWAITING_REVIEW', 'This vehicle is not awaiting an eligibility review.');
  }
  const userRef = db.collection('users').doc(params.driverUid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw new VehicleEligibilityError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');
  const user = userSnap.data() || {};
  const before = pickVehicle(user.vehicleInfo);

  const corrections = params.corrections ?? {};
  const corrected: Record<string, unknown> = { ...(user.vehicleInfo ?? {}) };
  const applied: Record<string, unknown> = {};
  if (corrections.make !== undefined) { corrected.make = clip(corrections.make, 60); applied.make = corrected.make; }
  if (corrections.model !== undefined) { corrected.model = clip(corrections.model, 80); applied.model = corrected.model; }
  if (corrections.year !== undefined) { corrected.year = clip(corrections.year, 4); applied.year = corrected.year; }
  if (corrections.capacity !== undefined) {
    const n = Number(corrections.capacity);
    if (!Number.isInteger(n)) throw new VehicleEligibilityError(400, 'CAPACITY_INVALID', 'Corrected capacity must be a whole number.');
    corrected.passengerCapacity = n;
    applied.passengerCapacity = n;
  }
  if (corrections.bodyType !== undefined) {
    const bt = clip(corrections.bodyType, 40).toUpperCase().replace(/[\s-]+/g, '_');
    if (!(BODY_TYPES as readonly string[]).includes(bt)) {
      throw new VehicleEligibilityError(400, 'BODY_TYPE_INVALID', `Body type must be one of: ${BODY_TYPES.join(', ')}.`);
    }
    corrected.vehicleType = bt;
    applied.vehicleType = bt;
  }

  const floors = await resolveVehicleYearFloors();
  const evaluation = evaluateVehicleEligibility({
    audience: 'DRIVER',
    vehicleInfo: { ...corrected, vehicleSeatCapacity: user.vehicleSeatCapacity ?? corrected.seatCapacity },
    minDriverYear: floors.driver,
    minTaxiYear: floors.taxi,
  });

  if (decision === 'APPROVE' && evaluation.outcome === 'REJECTED') {
    await appendEvent({
      driverUid: params.driverUid, type: 'APPROVAL_BLOCKED', actor: params.adminUid,
      code: evaluation.code, reason, reasonCodes: evaluation.reasons.map((r) => r.code),
    });
    await logAdminAction(params.adminUid, 'VEHICLE_ELIGIBILITY_APPROVAL_BLOCKED', REVIEW_COLLECTION, params.driverUid, { code: evaluation.code });
    throw new VehicleEligibilityError(422, evaluation.code, evaluation.message);
  }

  const now = Date.now();
  const fingerprint = vehicleFingerprint(corrected);
  const userUpdate: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
  for (const [k, v] of Object.entries(applied)) userUpdate[`vehicleInfo.${k}`] = v;
  const decisionRecord = { decision, reason, decidedBy: params.adminUid, decidedAt: now };
  if (decision === 'APPROVE') {
    userUpdate.vehicleEligibility = {
      ...presentEvaluation(evaluation),
      outcome: evaluation.outcome === 'MANUAL_REVIEW' ? 'ELIGIBLE' : evaluation.outcome,
      code: 'ADMIN_APPROVED',
      message: reason,
      fingerprint,
      adminConfirmed: true,
      adminDecision: decisionRecord,
      evaluatedAt: now,
    };
    userUpdate['vehicleInfo.vehicleApprovalStatus'] = 'PENDING_REVIEW';
  } else {
    userUpdate.vehicleEligibility = {
      ...presentEvaluation(evaluation),
      outcome: 'REJECTED',
      code: 'ADMIN_REJECTED',
      message: reason,
      fingerprint,
      adminConfirmed: false,
      adminDecision: decisionRecord,
      evaluatedAt: now,
    };
    userUpdate['vehicleInfo.vehicleApprovalStatus'] = 'REJECTED';
  }
  await userRef.update(userUpdate);
  await reviewRef.set(
    { status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', decision: decisionRecord, updatedAt: now },
    { merge: true }
  );
  await appendEvent({
    driverUid: params.driverUid,
    type: decision === 'APPROVE' ? 'ADMIN_APPROVED' : 'ADMIN_REJECTED',
    actor: params.adminUid,
    reason,
    before,
    corrections: applied,
    outcomeAfterCorrections: evaluation.outcome,
    reasonCodes: evaluation.reasons.map((r) => r.code),
    fingerprint,
  });
  await logAdminAction(
    params.adminUid,
    decision === 'APPROVE' ? 'VEHICLE_ELIGIBILITY_APPROVED' : 'VEHICLE_ELIGIBILITY_REJECTED',
    REVIEW_COLLECTION,
    params.driverUid,
    { reason, corrections: applied }
  );
  try {
    await db.collection('user_notifications').doc(params.driverUid).collection('items').add({
      title: decision === 'APPROVE' ? 'Vehicle eligibility confirmed' : 'Vehicle not eligible',
      body:
        decision === 'APPROVE'
          ? 'Your vehicle passed manual eligibility review. Documents and your Elite Scan inspection are still required.'
          : `Your vehicle was not accepted: ${reason}`,
      type: 'VEHICLE_ELIGIBILITY_DECISION',
      decision,
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch {
    /* notification failure must not roll back the decision */
  }
  return { success: true, driverUid: params.driverUid, decision, eligibility: userUpdate.vehicleEligibility };
}

export async function listDriverHistory(driverUid: string) {
  const snap = await db.collection(EVENTS_COLLECTION).where('driverUid', '==', driverUid).get();
  const events = snap.docs
    .map((d) => d.data() as Record<string, any>)
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  return { driverUid, events, count: events.length };
}
