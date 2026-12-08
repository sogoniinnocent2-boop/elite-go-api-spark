/**
 * Passenger vehicle-condition reports (Elite Go inclusive safety programme).
 * Creates an auditable defect report + linked safety support case.
 * Serious defects flag the driver vehicle for temporary review (does not silently auto-reinstate).
 */
import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { createSafetyLinkedSupportCase } from '../safety/safetyReportService';

export const VEHICLE_DEFECT_TYPES = [
  'DAMAGED_VEHICLE',
  'DIRTY_VEHICLE',
  'UNSAFE_TYRES',
  'BROKEN_SEATBELTS',
  'UNSAFE_DRIVING',
  'INCORRECT_VEHICLE',
  'REGISTRATION_MISMATCH',
] as const;

export type VehicleDefectType = (typeof VEHICLE_DEFECT_TYPES)[number];

const CRITICAL_DEFECTS: ReadonlySet<VehicleDefectType> = new Set([
  'UNSAFE_TYRES',
  'BROKEN_SEATBELTS',
  'UNSAFE_DRIVING',
  'REGISTRATION_MISMATCH',
  'DAMAGED_VEHICLE',
]);

function isDefectType(raw: string): raw is VehicleDefectType {
  return (VEHICLE_DEFECT_TYPES as readonly string[]).includes(raw);
}

export async function reportVehicleDefect(input: {
  passengerUid: string;
  tripId?: string;
  defectType: string;
  description: string;
  photoPaths?: string[];
  idempotencyKey?: string;
}) {
  const defectTypeRaw = String(input.defectType || '')
    .trim()
    .toUpperCase();
  if (!isDefectType(defectTypeRaw)) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Unknown vehicle defect type.'), {
      status: 400,
      code: 'UNKNOWN_VEHICLE_DEFECT',
    });
  }
  const defectType = defectTypeRaw;
  const description = String(input.description || '')
    .trim()
    .slice(0, 4000);
  if (description.length < 10) {
    throw Object.assign(new Error('INVALID_ARGUMENT: Description must be at least 10 characters.'), {
      status: 400,
      code: 'DESCRIPTION_TOO_SHORT',
    });
  }

  const idem = String(input.idempotencyKey || '').trim();
  if (idem) {
    const existing = await db
      .collection('vehicle_defect_reports')
      .where('passengerUid', '==', input.passengerUid)
      .where('idempotencyKey', '==', idem)
      .limit(1)
      .get();
    if (!existing.empty) {
      return existing.docs[0].data();
    }
  }

  let driverUid: string | null = null;
  let registrationNumber: string | null = null;
  const tripId = input.tripId ? String(input.tripId).trim() : '';
  if (tripId) {
    const tripSnap = await db.collection('trips').doc(tripId).get();
    if (!tripSnap.exists) {
      throw Object.assign(new Error('NOT_FOUND: Trip not found.'), { status: 404, code: 'TRIP_NOT_FOUND' });
    }
    const trip = tripSnap.data()!;
    if (trip.passengerUid !== input.passengerUid) {
      throw Object.assign(new Error('PERMISSION_DENIED: Trip ownership mismatch.'), {
        status: 403,
        code: 'TRIP_OWNERSHIP',
      });
    }
    driverUid = typeof trip.driverUid === 'string' ? trip.driverUid : null;
    const v = trip.vehicleInfo || trip.driverVehicle || {};
    registrationNumber =
      (typeof v.registrationNumber === 'string' && v.registrationNumber) ||
      (typeof trip.vehicleRegistration === 'string' && trip.vehicleRegistration) ||
      null;
  }

  const support = await createSafetyLinkedSupportCase({
    reporterUid: input.passengerUid,
    reporterRole: 'PASSENGER',
    category: 'VEHICLE_DRIVER_CONCERN',
    subject: `Vehicle defect: ${defectType.replace(/_/g, ' ').toLowerCase()}`,
    description: `[${defectType}] ${description}`,
    tripId: tripId || undefined,
    sourceContext: 'VEHICLE_DEFECT_REPORT',
    idempotencyKey: idem ? `vd-${idem}` : null,
  });

  const reportId = `vd-${crypto.randomBytes(8).toString('hex')}`;
  const critical = CRITICAL_DEFECTS.has(defectType);
  const report = {
    reportId,
    passengerUid: input.passengerUid,
    driverUid,
    tripId: tripId || null,
    registrationNumber,
    defectType,
    description,
    photoPaths: Array.isArray(input.photoPaths)
      ? input.photoPaths.map((p) => String(p).slice(0, 400)).slice(0, 8)
      : [],
    critical,
    status: critical ? 'REVIEW_REQUIRED' : 'OPEN',
    supportCaseId: (support as any)?.caseId || (support as any)?.id || null,
    idempotencyKey: idem || null,
    createdAt: Date.now(),
    createdAtServer: FieldValue.serverTimestamp(),
  };
  await db.collection('vehicle_defect_reports').doc(reportId).set(report);

  if (critical && driverUid) {
    const driverRef = db.collection('users').doc(driverUid);
    await driverRef.set(
      {
        vehicleInfo: {
          defectReviewStatus: 'PENDING_REVIEW',
          lastDefectReportId: reportId,
          lastDefectReportedAt: Date.now(),
        },
        // Temporary hold — Admin must clear after investigation. Does not approve critical Elite Scan failures.
        vehicleComplianceHold: {
          reason: `Passenger critical vehicle defect: ${defectType}`,
          reportId,
          setAt: Date.now(),
          active: true,
        },
      },
      { merge: true }
    );
    await db.collection('admin_audit_logs').doc().set({
      action: 'VEHICLE_DEFECT_CRITICAL_HOLD',
      actorUid: 'SYSTEM',
      targetType: 'driver',
      targetId: driverUid,
      meta: { reportId, defectType, tripId: tripId || null },
      createdAt: Date.now(),
    });
  }

  return {
    reportId,
    status: report.status,
    critical,
    supportCaseId: report.supportCaseId,
    note: critical
      ? 'Report recorded. Vehicle flagged for safety review until Admin investigation completes.'
      : 'Report recorded for Elite Go operations review.',
  };
}

export async function listVehicleDefectReports(opts: {
  status?: string;
  driverUid?: string;
  limit?: number;
}) {
  let q: FirebaseFirestore.Query = db.collection('vehicle_defect_reports').orderBy('createdAt', 'desc');
  if (opts.driverUid) q = q.where('driverUid', '==', opts.driverUid);
  if (opts.status) q = q.where('status', '==', opts.status);
  const snap = await q.limit(Math.min(Math.max(opts.limit || 50, 1), 100)).get();
  return snap.docs.map((d) => d.data());
}
