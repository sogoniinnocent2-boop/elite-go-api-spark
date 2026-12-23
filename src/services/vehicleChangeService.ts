import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { assertVehicleYearEligible, evaluateVehicleEligibility, resolveMinVehicleYear } from './vehiclePolicy';
import { syncDriverVehicleEligibility } from './vehicleEligibilityReviewService';

/**
 * Drivers cannot edit `vehicleInfo` directly (Firestore rules). They submit a
 * change request; an admin decides. Approving a change of registration, make,
 * model or year sends the vehicle back to review, resets Elite Scan and takes the
 * driver offline — the new vehicle must be certified before the driver can go online.
 */

export const VEHICLE_CHANGE_COLLECTION = 'vehicle_change_requests';
export const VEHICLE_CHANGE_FIELDS = ['make', 'model', 'year', 'color', 'registrationNumber', 'passengerCapacity'] as const;
// passengerCapacity is included: changing seats changes the vehicle CATEGORY (e.g. 5 -> 15 = minibus),
// so the vehicle must be re-evaluated and re-scanned before it can be used again.
export const RECERTIFY_FIELDS = ['make', 'model', 'year', 'registrationNumber', 'passengerCapacity'] as const;
type VehicleChangeField = (typeof VEHICLE_CHANGE_FIELDS)[number];
export type VehicleChanges = Partial<Record<VehicleChangeField, string | number>>;

function text(value: unknown, field: string, max = 60): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max) throw new Error(`INVALID_ARGUMENT: ${field} must be 1 to ${max} characters.`);
  return v;
}

export function normaliseRegistration(value: unknown): string {
  const v = String(value ?? '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!/^[A-Z0-9][A-Z0-9 -]{1,11}$/.test(v)) {
    throw new Error('INVALID_ARGUMENT: registrationNumber must be 2 to 12 letters, digits, spaces or dashes.');
  }
  return v;
}

/** Validates the requested fields and drops any that equal the current value. */
export function parseVehicleChanges(
  body: Record<string, any>,
  current: Record<string, any> = {},
  minVehicleYear?: number
): VehicleChanges {
  const changes: VehicleChanges = {};
  for (const field of VEHICLE_CHANGE_FIELDS) {
    if (body[field] === undefined || body[field] === null || body[field] === '') continue;
    let value: string | number;
    switch (field) {
      case 'year': {
        const year = assertVehicleYearEligible(String(body.year), 'Vehicle year', minVehicleYear);
        if (year == null) throw new Error('INVALID_ARGUMENT: year must be a model year.');
        value = String(year);
        break;
      }
      case 'registrationNumber':
        value = normaliseRegistration(body.registrationNumber);
        break;
      case 'passengerCapacity': {
        const seats = Number(body.passengerCapacity);
        if (!Number.isInteger(seats) || seats < 1 || seats > 22) {
          throw new Error('INVALID_ARGUMENT: passengerCapacity must be a whole number from 1 to 22.');
        }
        value = seats;
        break;
      }
      default:
        value = text(body[field], field);
    }
    if (String(current[field] ?? '') !== String(value)) changes[field] = value;
  }
  if (!Object.keys(changes).length) {
    throw new Error('INVALID_ARGUMENT: No vehicle details differ from what is on record.');
  }
  // Evaluate the vehicle AS IT WOULD BE after the change against the Driver rules. Only a hard
  // REJECTED stops the request here; uncertain data is left for the Admin to review.
  const evaluation = evaluateVehicleEligibility({
    audience: 'DRIVER',
    vehicleInfo: { ...current, ...changes },
    minDriverYear: minVehicleYear,
  });
  if (evaluation.outcome === 'REJECTED') {
    throw new Error(`INVALID_ARGUMENT: ${evaluation.message}`);
  }
  return changes;
}

/** Keys the eligibility evaluator may read instead of the fields a change request edits; they go stale when seats/model change. */
const STALE_ON_RECERTIFY = ['vehicleClass', 'vehicleType', 'bodyType', 'seatCapacity', 'vehicleSeatCapacity', 'capacity', 'seats'] as const;

export function requiresRecertification(changes: VehicleChanges): boolean {
  return RECERTIFY_FIELDS.some((f) => changes[f] !== undefined);
}

export async function submitVehicleChangeRequest(driverUid: string, body: Record<string, any>) {
  const userRef = db.collection('users').doc(driverUid);
  const userSnap = await userRef.get();
  const user = userSnap.data();
  if (!userSnap.exists || user?.role !== 'DRIVER') throw new Error('PERMISSION_DENIED: Only Elite Drivers can request vehicle changes.');
  if (!user.vehicleInfo) throw new Error('FAILED_PRECONDITION: No vehicle is on record yet.');

  const minVehicleYear = await resolveMinVehicleYear();
  const changes = parseVehicleChanges(body ?? {}, user.vehicleInfo, minVehicleYear);
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : '';

  const pending = await db
    .collection(VEHICLE_CHANGE_COLLECTION)
    .where('driverUid', '==', driverUid)
    .where('status', '==', 'PENDING')
    .limit(1)
    .get();
  if (!pending.empty) throw new Error('FAILED_PRECONDITION: You already have a vehicle change waiting for review.');

  const now = Date.now();
  const current: Record<string, unknown> = {};
  for (const field of Object.keys(changes)) current[field] = user.vehicleInfo[field] ?? null;
  const ref = db.collection(VEHICLE_CHANGE_COLLECTION).doc();
  const record = {
    id: ref.id,
    driverUid,
    status: 'PENDING',
    changes,
    previous: current,
    requiresRecertification: requiresRecertification(changes),
    note: note || null,
    createdAt: now,
    updatedAt: now,
  };
  await ref.set(record);
  return record;
}

export async function listOwnVehicleChangeRequests(driverUid: string) {
  // The driver's own history, newest first, then the 20 most recent (was: any 20 rows, sorted afterwards).
  const docs = await collectAll(db.collection(VEHICLE_CHANGE_COLLECTION).where('driverUid', '==', driverUid), { label: 'own-vehicle-changes', ceiling: 5000 });
  return docs.map((d) => d.data()).sort((a, b) => Number(b.createdAt) - Number(a.createdAt)).slice(0, 20);
}

export async function adminListVehicleChangeRequests(status = 'PENDING') {
  // Oldest first across the WHOLE queue, then cut to 100 (was: any 100 rows, so the oldest could be hidden).
  const docs = await collectAll(db.collection(VEHICLE_CHANGE_COLLECTION).where('status', '==', status), { label: 'vehicle-change-queue' });
  return docs.map((d) => d.data()).sort((a, b) => Number(a.createdAt) - Number(b.createdAt)).slice(0, 100);
}

export async function adminDecideVehicleChangeRequest(
  adminUid: string,
  requestId: string,
  decision: unknown,
  reasonRaw: unknown
) {
  const verdict = String(decision ?? '').toUpperCase();
  if (verdict !== 'APPROVED' && verdict !== 'REJECTED') {
    throw new Error('INVALID_ARGUMENT: decision must be APPROVED or REJECTED.');
  }
  const reason = typeof reasonRaw === 'string' ? reasonRaw.trim().slice(0, 500) : '';
  if (verdict === 'REJECTED' && reason.length < 5) {
    throw new Error('INVALID_ARGUMENT: A rejection reason of at least 5 characters is required.');
  }

  const minVehicleYear = verdict === 'APPROVED' ? await resolveMinVehicleYear() : undefined;
  const requestRef = db.collection(VEHICLE_CHANGE_COLLECTION).doc(requestId);
  const result: Record<string, any> = await db.runTransaction(async (tx) => {
    const reqSnap = await tx.get(requestRef);
    if (!reqSnap.exists) throw new Error('NOT_FOUND: Vehicle change request not found.');
    const request = reqSnap.data() as Record<string, any>;
    if (request.status !== 'PENDING') throw new Error('FAILED_PRECONDITION: This request has already been decided.');
    const userRef = db.collection('users').doc(request.driverUid);
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) throw new Error('NOT_FOUND: Driver not found.');
    const now = Date.now();

    if (verdict === 'APPROVED') {
      const changes = request.changes as VehicleChanges;
      const recertify = requiresRecertification(changes);
      // Re-check the policy NOW, against the vehicle as it will be after this change. A request that was valid when
      // submitted (or was edited / stored under an older policy) must never be able to apply an ineligible vehicle.
      const after: Record<string, any> = { ...(userSnap.data()?.vehicleInfo ?? {}), ...changes };
      if (recertify) for (const k of STALE_ON_RECERTIFY) delete after[k];
      const evaluation = evaluateVehicleEligibility({ audience: 'DRIVER', vehicleInfo: after, minDriverYear: minVehicleYear });
      if (evaluation.outcome === 'REJECTED') throw new Error(`INVALID_ARGUMENT: ${evaluation.message}`);
      const update: Record<string, unknown> = { updatedAt: now };
      for (const [field, value] of Object.entries(changes)) update[`vehicleInfo.${field}`] = value;
      if (recertify) {
        for (const k of STALE_ON_RECERTIFY) update[`vehicleInfo.${k}`] = FieldValue.delete();
        update['vehicleInfo.vehicleApprovalStatus'] = 'PENDING_REVIEW';
        update['vehicleInfo.eliteScanStatus'] = 'INCOMPLETE_UPLOAD';
        update['documentReview.vehicle.status'] = 'PENDING_REVIEW';
        update['documentReview.overallStatus'] = 'PENDING_REVIEW';
        update.vehicleSeatCapacity = FieldValue.delete();
        update.isOnline = false;
        update.onlineBlockedAt = now;
        update.onlineBlockedReasons = ['VEHICLE_PENDING', 'ELITE_SCAN_MISSING'];
      }
      tx.update(userRef, update);
    }

    tx.update(requestRef, {
      status: verdict,
      decidedByUid: adminUid,
      decidedAt: now,
      decisionReason: reason || null,
      updatedAt: now,
    });
    return { ...request, status: verdict, decisionReason: reason || null, decidedAt: now };
  });

  // Refresh the stored eligibility verdict for the new vehicle (best effort: approval has already been applied).
  if (verdict === 'APPROVED' && result.requiresRecertification === true) {
    try { await syncDriverVehicleEligibility(result.driverUid); } catch (e) { console.warn('[vehicleChange] eligibility sync failed', (e as Error)?.message); }
  }

  await db.collection('admin_audit_logs').add({
    action: 'VEHICLE_CHANGE_DECIDED',
    adminUid,
    driverUid: result.driverUid,
    requestId,
    decision: verdict,
    changedFields: Object.keys(result.changes ?? {}),
    requiresRecertification: result.requiresRecertification === true,
    reason: reason || null,
    timestamp: FieldValue.serverTimestamp(),
  });
  return result;
}
