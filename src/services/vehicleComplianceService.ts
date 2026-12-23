/**
 * Vehicle compliance expiry monitoring — Firestore sync, reminders, admin desk, overrides.
 */

import { ScanCeilingExceeded, scanAll } from './firestoreScan';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { logAdminAction } from '../audit/auditLogger';
import { sendNotificationToUser } from './notificationService';
import { applicableReminder } from './documentExpiryPolicy';
import { johannesburgDate } from './documentExpiryService';

import {
  buildVehicleComplianceSnapshots,
  evaluateCompliance,
  expiryMsToYmd,
  parseComplianceExpiry,
  type ComplianceOverrideState,
  type VehicleComplianceEvaluation,
  type VehicleComplianceKind,
  VEHICLE_COMPLIANCE_REMINDER_DAYS,
  vehicleCompliancePushCopy,
  vehicleComplianceReminderId,
} from './vehicleCompliancePolicy';

const COLLECTION = 'vehicle_compliance';

export type { VehicleComplianceEvaluation, ComplianceOverrideState, VehicleComplianceKind };

export function mirrorComplianceOnUser(
  vehicleInfo: Record<string, unknown>,
  ledger: Record<string, unknown> | null | undefined
): Record<string, number | null> {
  return {
    roadworthyExpiresAt:
      parseComplianceExpiry(vehicleInfo.roadworthyExpiresAt) ??
      parseComplianceExpiry(vehicleInfo.roadworthyExpiryDate),
    operatingLicenceExpiresAt:
      parseComplianceExpiry(vehicleInfo.operatingLicenceExpiresAt) ??
      parseComplianceExpiry(vehicleInfo.operatingLicenceExpiryDate),
    insuranceExpiresAt:
      parseComplianceExpiry(vehicleInfo.insuranceExpiresAt) ??
      parseComplianceExpiry(vehicleInfo.insuranceExpiryDate),
    eliteScanExpiresAt:
      parseComplianceExpiry(vehicleInfo.eliteScanExpiresAt) ?? parseComplianceExpiry(ledger?.renewalDueAtMs),
  };
}

export async function upsertVehicleComplianceFromUser(driverUid: string): Promise<void> {
  const snap = await db.collection('users').doc(driverUid).get();
  if (!snap.exists) return;
  const user = snap.data() ?? {};
  const vehicle = (user.vehicleInfo ?? {}) as Record<string, unknown>;
  const ledger = (user.eliteScanLedger ?? {}) as Record<string, unknown>;
  const mirrored = mirrorComplianceOnUser(vehicle, ledger);
  const ref = db.collection(COLLECTION).doc(driverUid);
  await ref.set(
    {
      driverUid,
      ...mirrored,
      vehicleRegistration: String(vehicle.registrationNumber ?? '').trim() || null,
      vehicleMake: vehicle.make ?? null,
      vehicleModel: vehicle.model ?? null,
      vehicleYear: vehicle.year ?? null,
      eliteScanStatus: vehicle.eliteScanStatus ?? null,
      vehicleApprovalStatus: vehicle.vehicleApprovalStatus ?? null,
      complianceOverride: user.vehicleComplianceOverride ?? null,
      updatedAt: FieldValue.serverTimestamp(),
      updatedAtMs: Date.now(),
    },
    { merge: true }
  );
}

export async function loadComplianceOverride(driverUid: string): Promise<ComplianceOverrideState | null> {
  const compSnap = await db.collection(COLLECTION).doc(driverUid).get();
  const fromComp = compSnap.data()?.complianceOverride as ComplianceOverrideState | undefined;
  if (fromComp) return fromComp;
  const userSnap = await db.collection('users').doc(driverUid).get();
  return (userSnap.data()?.vehicleComplianceOverride as ComplianceOverrideState | undefined) ?? null;
}

export async function evaluateDriverVehicleCompliance(
  driverUid: string,
  nowMs = Date.now()
): Promise<VehicleComplianceEvaluation> {
  const userSnap = await db.collection('users').doc(driverUid).get();
  const user = userSnap.data() ?? {};
  const override = await loadComplianceOverride(driverUid);
  return evaluateCompliance({ ...user, _vehicleComplianceMirror: user.vehicleCompliance ?? {} }, nowMs, override);
}

export function complianceEligibilityReasons(
  evaluation: VehicleComplianceEvaluation
): Array<{ requirement: 'VEHICLE'; code: string; status: string; message: string }> {
  if (evaluation.overrideActive) return [];
  return evaluation.reasons
    .filter((r) => r.status === 'EXPIRED')
    .map((r) => ({
      requirement: 'VEHICLE' as const,
      code: r.code,
      status: r.status,
      message: r.message,
    }));
}

export async function setVehicleComplianceOverride(params: {
  driverUid: string;
  adminUid: string;
  reason: string;
  expiresAtMs: number;
}): Promise<ComplianceOverrideState> {
  const reason = String(params.reason || '').trim();
  if (reason.length < 8) {
    throw Object.assign(new Error('Override reason must be at least 8 characters.'), { status: 400 });
  }
  if (!(params.expiresAtMs > Date.now())) {
    throw Object.assign(new Error('Override expiry must be in the future.'), { status: 400 });
  }
  const override: ComplianceOverrideState = {
    active: true,
    reason,
    expiresAtMs: params.expiresAtMs,
    grantedBy: params.adminUid,
    grantedAtMs: Date.now(),
  };
  const batch = db.batch();
  const userRef = db.collection('users').doc(params.driverUid);
  const compRef = db.collection(COLLECTION).doc(params.driverUid);
  batch.set(userRef, { vehicleComplianceOverride: override, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  batch.set(compRef, { complianceOverride: override, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await batch.commit();
  await logAdminAction(params.adminUid, 'VEHICLE_COMPLIANCE_OVERRIDE_SET', COLLECTION, params.driverUid, {
    expiresAtMs: params.expiresAtMs,
    reason,
  });
  return override;
}

export async function clearVehicleComplianceOverride(driverUid: string, adminUid: string): Promise<void> {
  const cleared = { active: false, reason: '', expiresAtMs: 0 };
  const batch = db.batch();
  batch.set(
    db.collection('users').doc(driverUid),
    { vehicleComplianceOverride: cleared, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
  batch.set(
    db.collection(COLLECTION).doc(driverUid),
    { complianceOverride: cleared, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
  await batch.commit();
  await logAdminAction(adminUid, 'VEHICLE_COMPLIANCE_OVERRIDE_CLEARED', COLLECTION, driverUid, {});
}

export interface AdminVehicleComplianceRow {
  driverUid: string;
  vehicleRegistration: string | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  vehicleYear: string | number | null;
  eliteScanStatus: string | null;
  vehicleApprovalStatus: string | null;
  roadworthyExpiresAt: number | null;
  operatingLicenceExpiresAt: number | null;
  insuranceExpiresAt: number | null;
  eliteScanExpiresAt: number | null;
  compliance: VehicleComplianceEvaluation;
  complianceOverride: ComplianceOverrideState | null;
  dailyDeclarationFailed?: boolean;
  criticalFailures?: string[];
}

function matchesFilter(row: AdminVehicleComplianceRow, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  if (!f) return true;
  const hay = [
    row.driverUid,
    row.vehicleRegistration,
    row.vehicleMake,
    row.vehicleModel,
    String(row.vehicleYear ?? ''),
    row.eliteScanStatus,
    row.vehicleApprovalStatus,
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(f);
}

export async function listAdminVehicleCompliance(params: {
  deskFilter?: string;
  q?: string;
  registration?: string;
  driverUid?: string;
  limit?: number;
}): Promise<{ items: AdminVehicleComplianceRow[] }> {
  const limit = Math.min(200, Math.max(1, params.limit ?? 80));
  let query = db.collection(COLLECTION).orderBy('updatedAtMs', 'desc').limit(limit);

  if (params.driverUid) {
    const snap = await db.collection(COLLECTION).doc(params.driverUid).get();
    if (!snap.exists) {
      await upsertVehicleComplianceFromUser(params.driverUid);
      const again = await db.collection(COLLECTION).doc(params.driverUid).get();
      if (!again.exists) return { items: [] };
    }
    query = db.collection(COLLECTION).where('driverUid', '==', params.driverUid).limit(5);
  } else if (params.registration) {
    query = db
      .collection(COLLECTION)
      .where('vehicleRegistration', '==', params.registration.trim().toUpperCase())
      .limit(limit);
  }

  const snap = await query.get();
  const nowMs = Date.now();
  const desk = String(params.deskFilter || 'ALL').toUpperCase();
  const items: AdminVehicleComplianceRow[] = [];

  for (const doc of snap.docs) {
    const data = doc.data();
    const driverUid = String(data.driverUid || doc.id);
    const userSnap = await db.collection('users').doc(driverUid).get();
    const user = userSnap.data() ?? {};
    const override = (data.complianceOverride ?? user.vehicleComplianceOverride) as ComplianceOverrideState | null;
    const evaluation = evaluateCompliance(
      {
        ...user,
        vehicleInfo: { ...(user.vehicleInfo ?? {}), ...data },
        _vehicleComplianceMirror: data,
      },
      nowMs,
      override
    );

    const scanStatus = String(data.eliteScanStatus ?? user.vehicleInfo?.eliteScanStatus ?? '').toUpperCase();
    const row: AdminVehicleComplianceRow = {
      driverUid,
      vehicleRegistration: data.vehicleRegistration ?? user.vehicleInfo?.registrationNumber ?? null,
      vehicleMake: data.vehicleMake ?? user.vehicleInfo?.make ?? null,
      vehicleModel: data.vehicleModel ?? user.vehicleInfo?.model ?? null,
      vehicleYear: data.vehicleYear ?? user.vehicleInfo?.year ?? null,
      eliteScanStatus: scanStatus || null,
      vehicleApprovalStatus: data.vehicleApprovalStatus ?? user.vehicleInfo?.vehicleApprovalStatus ?? null,
      roadworthyExpiresAt: parseComplianceExpiry(data.roadworthyExpiresAt),
      operatingLicenceExpiresAt: parseComplianceExpiry(data.operatingLicenceExpiresAt),
      insuranceExpiresAt: parseComplianceExpiry(data.insuranceExpiresAt),
      eliteScanExpiresAt: parseComplianceExpiry(data.eliteScanExpiresAt),
      compliance: evaluation,
      complianceOverride: override,
    };

    if (!matchesFilter(row, params.q || '')) continue;

    if (desk === 'EXPIRING_DOCS') {
      if (evaluation.expiringSoon.length === 0) continue;
    } else if (desk === 'CRITICAL_FAILURES') {
      const failures = Array.isArray(user.lastEliteScanCriticalFailures) ? user.lastEliteScanCriticalFailures : [];
      if (failures.length === 0) continue;
      row.criticalFailures = failures.map(String);
    } else if (desk === 'PENDING_SCANS') {
      if (!['AWAITING_MANUAL_REVIEW', 'PENDING_REVIEW', 'INCOMPLETE_UPLOAD'].includes(scanStatus)) continue;
    } else if (desk === 'APPROVED') {
      if (scanStatus !== 'APPROVED' || row.vehicleApprovalStatus !== 'APPROVED') continue;
    } else if (desk === 'REJECTED') {
      if (scanStatus !== 'REJECTED') continue;
    } else if (desk === 'SUSPENDED') {
      if (user.accountStatus !== 'SUSPENDED' && user.status !== 'SUSPENDED') continue;
    } else if (desk === 'AWAITING_REINSPECTION') {
      if (scanStatus !== 'CORRECTIONS_REQUESTED') continue;
    } else if (desk === 'DAILY_DECLARATION_FAILURES') {
      const { loadDailySafetyDeclarationSatisfied } = await import('./dailySafetyDeclarationService');
      const decl = await loadDailySafetyDeclarationSatisfied(driverUid, nowMs);
      if (decl.satisfied) continue;
      row.dailyDeclarationFailed = true;
    } else if (desk === 'BLOCKED_COMPLIANCE') {
      if (!evaluation.blocked) continue;
    }

    items.push(row);
  }

  return { items };
}

async function deliverVehicleComplianceReminder(params: {
  driverUid: string;
  kind: VehicleComplianceKind;
  expiresAtMs: number;
  intervalDays: number;
  daysUntil: number;
}): Promise<'SENT' | 'ALREADY_SENT' | 'SKIPPED'> {
  const claimId = vehicleComplianceReminderId(params.driverUid, params.kind, params.expiresAtMs, params.intervalDays);
  const claimRef = db.collection('vehicleComplianceReminderDeliveries').doc(claimId);
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(claimRef);
    if (snap.exists) return false;
    tx.create(claimRef, {
      driverUid: params.driverUid,
      kind: params.kind,
      expiresAtMs: params.expiresAtMs,
      intervalDays: params.intervalDays,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (!claimed) return 'ALREADY_SENT';

  const expiryYmd = expiryMsToYmd(params.expiresAtMs);
  const copy = vehicleCompliancePushCopy(params.kind, params.daysUntil, expiryYmd);
  await sendNotificationToUser(
    params.driverUid,
    'DRIVER',
    {
      title: copy.title,
      body: copy.body,
      data: {
        screen: 'DriverDocuments',
        flow: 'VEHICLE_COMPLIANCE',
        kind: params.kind,
        intervalDays: String(params.intervalDays),
      },
    },
    {
      eventType: 'VEHICLE_COMPLIANCE_REMINDER',
      idempotencyKey: claimId,
      subjectId: `${params.kind}:${params.expiresAtMs}:${params.intervalDays}`,
    }
  );
  return 'SENT';
}

export interface VehicleComplianceTickSummary {
  drivers: number;
  reminders: number;
  alreadySent: number;
  blockedOffline: number;
  errors: number;
}

export async function runVehicleComplianceTick(
  nowMs = Date.now(),
  options?: { driverUids?: string[] }
): Promise<VehicleComplianceTickSummary> {
  const summary: VehicleComplianceTickSummary = {
    drivers: 0,
    reminders: 0,
    alreadySent: 0,
    blockedOffline: 0,
    errors: 0,
  };

  let driverUids = options?.driverUids;
  if (!driverUids) {
    // EVERY driver with a registration is swept (cursor-paginated). A fixed cap would re-check the same first drivers every
    // tick and never reach the rest. Only the document ids are downloaded.
    const driverQuery = db
      .collection('users')
      .where('role', '==', 'DRIVER')
      .where('vehicleInfo.registrationNumber', '>', '')
      .orderBy('vehicleInfo.registrationNumber');
    const ids: string[] = [];
    try {
      await scanAll(driverQuery.select('vehicleInfo.registrationNumber', 'role'), (d) => { ids.push(d.id); }, { label: 'vehicleCompliance:drivers' });
    } catch (err) {
      if (err instanceof ScanCeilingExceeded) throw err;
      ids.length = 0;
      await scanAll(db.collection('users').where('role', '==', 'DRIVER').select('role'), (d) => { ids.push(d.id); }, { label: 'vehicleCompliance:driversFallback' });
    }
    driverUids = ids;
  }

  const todayYmd = johannesburgDate(nowMs);

  for (const driverUid of driverUids) {
    summary.drivers += 1;
    try {
      await upsertVehicleComplianceFromUser(driverUid);
      const userSnap = await db.collection('users').doc(driverUid).get();
      const user = userSnap.data() ?? {};
      if (user.role !== 'DRIVER') continue;

      const override = await loadComplianceOverride(driverUid);
      const evaluation = evaluateCompliance(user, nowMs, override);
      const snapshots = buildVehicleComplianceSnapshots(user);

      for (const snap of snapshots) {
        if (!snap.mandatoryForService || !snap.verified || snap.expiresAtMs == null || snap.renewalInProgress) continue;
        const expiryYmd = expiryMsToYmd(snap.expiresAtMs);
        const daysUntil = Math.round(
          (Date.parse(`${expiryYmd}T00:00:00Z`) - Date.parse(`${todayYmd}T00:00:00Z`)) / 86_400_000
        );
        if (daysUntil < 0) continue;
        const reminder = applicableReminder(daysUntil, VEHICLE_COMPLIANCE_REMINDER_DAYS);
        if (!reminder) continue;
        const result = await deliverVehicleComplianceReminder({
          driverUid,
          kind: snap.kind,
          expiresAtMs: snap.expiresAtMs,
          intervalDays: reminder.intervalDays,
          daysUntil,
        });
        if (result === 'SENT') summary.reminders += 1;
        else if (result === 'ALREADY_SENT') summary.alreadySent += 1;
      }

      if (!evaluation.overrideActive && evaluation.blocked && user.isOnline === true) {
        await db.collection('users').doc(driverUid).set(
          {
            isOnline: false,
            onlineBlockedAt: nowMs,
            onlineBlockedReasons: evaluation.reasons
              .filter((r) => r.status === 'EXPIRED')
              .map((r) => r.code),
          },
          { merge: true }
        );
        summary.blockedOffline += 1;
      }
    } catch {
      summary.errors += 1;
    }
  }

  return summary;
}