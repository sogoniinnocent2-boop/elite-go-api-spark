import { db } from '../config/firebase';
import { FieldValue } from '../db/firestoreCompat';
import { logAdminAction } from '../audit/auditLogger';
import { collectAll } from './firestoreScan';
import { VehicleEligibilityError, evaluateDeclaredVehicle } from './registrationVehicleEligibility';

const REVIEWS = 'vehicle_eligibility_reviews';
const EVENTS = 'vehicle_eligibility_events';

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
  };
}

async function evaluate(v: Record<string, any>) {
  try {
    return await evaluateDeclaredVehicle('DRIVER', {
      make: v.make,
      model: v.model,
      year: v.year,
      passengerCapacity: v.passengerCapacity ?? v.seatCapacity,
      bodyType: v.vehicleType || v.bodyType,
    });
  } catch (err) {
    if (!(err instanceof VehicleEligibilityError)) throw err;
    return {
      outcome: 'MANUAL_REVIEW',
      code: 'VEHICLE_DETAILS_INCOMPLETE',
      message: err.message,
      vehicleClass: 'UNKNOWN',
      year: null,
      seats: null,
      minYear: 0,
      catalogueMatch: null,
      reasons: [{ code: 'VEHICLE_DETAILS_INCOMPLETE', message: err.message, outcome: 'MANUAL_REVIEW' }],
    };
  }
}

function millis(c: any): number {
  if (typeof c?.toMillis === 'function') return c.toMillis();
  return typeof c === 'number' ? c : 0;
}

export async function listReviewQueue(status = 'PENDING') {
  const wanted = String(status || 'PENDING').toUpperCase();
  const [drivers, reviews] = await Promise.all([
    collectAll(db.collection('users').where('role', '==', 'DRIVER'), { label: 'vehicle-eligibility-drivers' }),
    collectAll(db.collection(REVIEWS), { label: 'vehicle-eligibility-reviews' }),
  ]);
  const byDriver = new Map(reviews.map((r) => [r.id, r.data() as Record<string, any>]));
  const items: Record<string, unknown>[] = [];
  for (const doc of drivers) {
    const user = doc.data() as Record<string, any>;
    if (!user.vehicleInfo || user.stagingTestData === true) continue;
    const review = byDriver.get(doc.id);
    const evaluation = await evaluate(user.vehicleInfo);
    const current = review?.status ?? (evaluation.outcome === 'ELIGIBLE' ? null : 'PENDING');
    if (!current || (wanted !== 'ALL' && current !== wanted)) continue;
    const scans = (await db.collection('elite_scans').where('driverUid', '==', doc.id).get()).docs
      .map((s): Record<string, any> => ({ ...s.data(), id: s.id }))
      .sort((a, b) => millis(b.createdAt) - millis(a.createdAt))
      .slice(0, 3)
      .map((s) => ({
        scanId: s.id,
        reviewStatus: s.reviewStatus ?? null,
        inspectionOutcome: s.inspectionOutcome ?? null,
        exteriorScore: s.exteriorScore ?? null,
        interiorScore: s.interiorScore ?? null,
        detectedIssues: Array.isArray(s.detectedIssues) ? s.detectedIssues : [],
        criticalFailures: Array.isArray(s.criticalFailures) ? s.criticalFailures : [],
        vehicleMatrixOutcome: s.vehicleMatrixOutcome ?? null,
      }));
    items.push({
      driverUid: doc.id,
      driverName: user.fullName ?? null,
      status: current,
      vehicle: review?.vehicle ?? pickVehicle(user.vehicleInfo),
      currentVehicle: pickVehicle(user.vehicleInfo),
      evaluation: review?.evaluation ?? evaluation,
      liveEligibility: { ...evaluation, adminConfirmed: user.vehicleEligibility?.adminConfirmed === true },
      eliteScans: scans,
      decision: review?.decision ?? null,
    });
    if (items.length >= 100) break;
  }
  return { items, count: items.length };
}

export async function decideDriverReview(params: { adminUid: string; driverUid: string; decision: unknown; reason: unknown; corrections?: Record<string, unknown> | null }) {
  const decision = String(params.decision ?? '').toUpperCase();
  if (decision !== 'APPROVE' && decision !== 'REJECT') throw new VehicleEligibilityError(400, 'BAD_DECISION', 'Decision must be APPROVE or REJECT.');
  const reason = String(params.reason ?? '').trim().slice(0, 500);
  if (reason.length < 10) throw new VehicleEligibilityError(400, 'REASON_REQUIRED', 'A decision reason of at least 10 characters is required.');
  if (params.adminUid === params.driverUid) throw new VehicleEligibilityError(403, 'SELF_REVIEW_FORBIDDEN', 'You cannot review your own vehicle.');
  const userRef = db.collection('users').doc(params.driverUid);
  const reviewRef = db.collection(REVIEWS).doc(params.driverUid);
  const [userSnap, reviewSnap] = await Promise.all([userRef.get(), reviewRef.get()]);
  const user = userSnap.data() as Record<string, any> | undefined;
  if (!user || user.role !== 'DRIVER' || !user.vehicleInfo) throw new VehicleEligibilityError(404, 'DRIVER_NOT_FOUND', 'Driver vehicle not found.');
  const original = await evaluate(user.vehicleInfo);
  const current = reviewSnap.data()?.status ?? (original.outcome === 'ELIGIBLE' ? null : 'PENDING');
  if (current !== 'PENDING') throw new VehicleEligibilityError(409, 'NOT_AWAITING_REVIEW', 'This vehicle is not awaiting an eligibility review.');

  const c = params.corrections ?? {};
  const applied: Record<string, unknown> = {};
  if (c.make !== undefined) applied.make = String(c.make).trim().slice(0, 60);
  if (c.model !== undefined) applied.model = String(c.model).trim().slice(0, 80);
  if (c.year !== undefined) applied.year = String(c.year).trim().slice(0, 4);
  if (c.capacity !== undefined) applied.passengerCapacity = Number(c.capacity);
  const evaluation = await evaluate({ ...user.vehicleInfo, ...applied });
  const now = Date.now();
  if (decision === 'APPROVE' && evaluation.outcome !== 'ELIGIBLE') {
    await db.collection(EVENTS).add({ driverUid: params.driverUid, type: 'APPROVAL_BLOCKED', actor: params.adminUid, code: evaluation.code, reason, createdAt: now });
    throw new VehicleEligibilityError(422, evaluation.code, evaluation.message);
  }
  const approved = decision === 'APPROVE';
  const record = { decision, reason, decidedBy: params.adminUid, decidedAt: now };
  const eligibility = { ...evaluation, outcome: approved ? 'ELIGIBLE' : 'REJECTED', code: approved ? 'ADMIN_APPROVED' : 'ADMIN_REJECTED', message: reason, adminConfirmed: approved, adminDecision: record, evaluatedAt: now };
  const update: Record<string, unknown> = { vehicleEligibility: eligibility, updatedAt: now };
  if (approved) for (const [k, v] of Object.entries(applied)) update[`vehicleInfo.${k}`] = v;
  else {
    update['vehicleInfo.vehicleApprovalStatus'] = 'REJECTED';
    update.isOnline = false;
  }
  await userRef.update(update);
  await reviewRef.set({ driverUid: params.driverUid, status: approved ? 'APPROVED' : 'REJECTED', vehicle: pickVehicle(user.vehicleInfo), evaluation: original, decision: record, createdAt: reviewSnap.data()?.createdAt ?? now, updatedAt: now });
  await db.collection(EVENTS).add({ driverUid: params.driverUid, type: eligibility.code, actor: params.adminUid, reason, corrections: applied, createdAt: now });
  await logAdminAction(params.adminUid, `VEHICLE_ELIGIBILITY_${approved ? 'APPROVED' : 'REJECTED'}`, REVIEWS, params.driverUid, { reason, corrections: applied });
  await db.collection('user_notifications').doc(params.driverUid).collection('items').add({
    title: approved ? 'Vehicle eligibility confirmed' : 'Vehicle not eligible',
    body: approved ? 'Your vehicle passed eligibility review. Documents and your Elite Scan inspection are still required.' : `Your vehicle was not accepted: ${reason}`,
    type: 'VEHICLE_ELIGIBILITY_DECISION',
    read: false,
    createdAt: FieldValue.serverTimestamp(),
  }).catch(() => undefined);
  return { success: true, driverUid: params.driverUid, decision, eligibility };
}

export async function listDriverHistory(driverUid: string) {
  const snap = await db.collection(EVENTS).where('driverUid', '==', driverUid).get();
  const events = snap.docs.map((d) => d.data() as Record<string, any>).sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  return { driverUid, events, count: events.length };
}
