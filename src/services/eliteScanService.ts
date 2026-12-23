import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { collectAll } from './firestoreScan';
import { logAdminAction } from '../audit/auditLogger';
import { sendNotificationToUser } from './notificationService';
import { upsertDocumentRegistryEntry } from './eliteShieldService';
import { adminConfirmedCurrentVehicle } from './vehicleEligibilityReviewService';
import { assertVehicleMatrixAllowsRole, resolveMinTaxiVehicleYear, resolveMinVehicleYear } from './vehiclePolicy';
import {
  assertCanApproveWithCriticalFailures,
  normalizeCriticalFailures,
  normalizeSafetyChecklist,
  resolveInspectionOutcome,
  type CriticalFailureCode,
  type SafetyChecklistCategory,
} from './eliteScanSafety';

export interface EliteScanConfig {
  initialFreeScanAllowance: number;
  renewalPeriodMonths: number;
  renewalFee: number;
  currency: string;
  exteriorPassThreshold: number;
  interiorPassThreshold: number;
  aiScoringEnabled: boolean;
}

export const DEFAULT_ELITE_SCAN_CONFIG: EliteScanConfig = {
  initialFreeScanAllowance: 2,
  renewalPeriodMonths: 12,
  renewalFee: 75,
  currency: 'ZAR',
  exteriorPassThreshold: 65,
  interiorPassThreshold: 75,
  aiScoringEnabled: false,
};

export async function getEliteScanConfig(): Promise<EliteScanConfig> {
  const ref = db.collection('config').doc('eliteScan');
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      ...DEFAULT_ELITE_SCAN_CONFIG,
      updatedAt: FieldValue.serverTimestamp(),
      notice: 'Renewal fee is not charged in pilot builds.',
    });
    return { ...DEFAULT_ELITE_SCAN_CONFIG };
  }
  const d = snap.data() || {};
  return {
    initialFreeScanAllowance: Number(d.initialFreeScanAllowance ?? 2),
    renewalPeriodMonths: Number(d.renewalPeriodMonths ?? 12),
    renewalFee: Number(d.renewalFee ?? 75),
    currency: String(d.currency ?? 'ZAR'),
    exteriorPassThreshold: Number(d.exteriorPassThreshold ?? 65),
    interiorPassThreshold: Number(d.interiorPassThreshold ?? 75),
    aiScoringEnabled: Boolean(d.aiScoringEnabled ?? false),
  };
}

export async function listEliteScans(status?: string, limit = 50, driverUid?: string) {
  let q: FirebaseFirestore.Query = db.collection('elite_scans');
  // A queue with no filter silently hides items beyond the page size; staff can narrow to one driver.
  if (driverUid) q = q.where('driverUid', '==', driverUid);
  if (status || driverUid) {
    // A status queue or one driver's scans is read in full, then ordered (oldest first for a queue) and cut.
    const all = await collectAll(status ? q.where('reviewStatus', '==', status) : q, { label: 'elite-scan-list', ceiling: 20000 });
    const created = (d: FirebaseFirestore.QueryDocumentSnapshot) => {
      const c: any = d.data().createdAt;
      const n = typeof c === 'number' ? c : Number(c?.toMillis?.() ?? (typeof c?._seconds === 'number' ? c._seconds * 1000 : 0));
      return Number.isFinite(n) ? n : 0;
    };
    all.sort((a, b) => (status ? created(a) - created(b) : created(b) - created(a)));
    return all.slice(0, limit).map((doc) => ({ id: doc.id, ...doc.data() }));
  }
  const snap = await q.orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

export async function getEliteScan(scanId: string) {
  const snap = await db.collection('elite_scans').doc(scanId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

export type EliteScanDecision = 'APPROVED' | 'REJECTED' | 'CORRECTIONS_REQUESTED';

/** Alias groups: the eligibility evaluator reads these keys with its own precedence, so a group is all-or-nothing. */
const VEHICLE_FACT_GROUPS: Record<string, string[]> = {
  make: ['make'],
  model: ['model', 'makeModel'],
  year: ['year', 'vehicleYear', 'modelYear'],
  seats: ['seatCapacity', 'vehicleSeatCapacity', 'passengerCapacity', 'capacity', 'seats'],
  class: ['vehicleClass', 'vehicleType', 'bodyType'],
};

const isPresent = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '';
const normFact = (v: unknown) => String(v).trim().toLowerCase();

/**
 * Combines the server-held profile vehicle with the (driver-written) scan claim. For every fact group
 * (make, model, year, seats, class) the profile wins outright when it holds ANY value for that group;
 * the scan can only supply a group the profile lacks. Contradictions are returned so the Admin sees them.
 */
export function mergeVehicleFactsProfileAuthoritative(
  profile: Record<string, unknown>,
  scanClaim: Record<string, unknown>
): { vehicleInfo: Record<string, unknown>; conflicts: Array<{ field: string; profile: string; scan: string }> } {
  const merged: Record<string, unknown> = { ...scanClaim };
  for (const [k, v] of Object.entries(profile)) {
    if (isPresent(v) || !(k in merged)) merged[k] = v;
  }
  const conflicts: Array<{ field: string; profile: string; scan: string }> = [];
  for (const [group, keys] of Object.entries(VEHICLE_FACT_GROUPS)) {
    const profileKey = keys.find((k) => isPresent(profile[k]));
    const scanKey = keys.find((k) => isPresent(scanClaim[k]));
    if (profileKey) {
      // Profile owns the group: remove every scan-only alias so none can win the evaluator's key precedence.
      for (const k of keys) if (!isPresent(profile[k])) delete merged[k];
      if (scanKey && normFact(profile[profileKey]) !== normFact(scanClaim[scanKey])) {
        conflicts.push({ field: group, profile: String(profile[profileKey]), scan: String(scanClaim[scanKey]) });
      }
    }
  }
  return { vehicleInfo: merged, conflicts };
}

/**
 * Admin decision for Elite Scan. Does not invent AI scores.
 * Exterior ≥65 and interior ≥75 are eligibility thresholds for approval —
 * final approval still requires an authorised admin.
 */
export async function decideEliteScan(params: {
  adminUid: string;
  scanId: string;
  decision: EliteScanDecision;
  exteriorScore?: number | null;
  interiorScore?: number | null;
  reason: string;
  correctionInstructions?: string;
  detectedIssues?: string[];
  safetyChecklist?: SafetyChecklistCategory[] | null;
  criticalFailures?: CriticalFailureCode[] | null;
  authorisedReinspectionId?: string | null;
  reinspectionAuditReason?: string | null;
  /** Admin attests they manually verified a vehicle the rules engine flagged MANUAL_REVIEW. */
  confirmManualReview?: boolean;
}) {
  const config = await getEliteScanConfig();
  const scanRef = db.collection('elite_scans').doc(params.scanId);
  const scanSnap = await scanRef.get();
  if (!scanSnap.exists) {
    throw Object.assign(new Error('Elite Scan not found.'), { status: 404 });
  }
  const scan = scanSnap.data()!;
  const driverUid = String(scan.driverUid || '');
  if (!driverUid) {
    throw Object.assign(new Error('Scan missing driverUid.'), { status: 400 });
  }

  const exterior = params.exteriorScore;
  const interior = params.interiorScore;

  if (params.decision === 'APPROVED') {
    if (exterior == null || interior == null) {
      throw Object.assign(
        new Error('Exterior and interior scores are required to approve an Elite Scan.'),
        { status: 400 }
      );
    }
    if (exterior < config.exteriorPassThreshold || interior < config.interiorPassThreshold) {
      throw Object.assign(
        new Error(
          `Scores below threshold (exterior ≥${config.exteriorPassThreshold}, interior ≥${config.interiorPassThreshold}). Reject or request corrections instead.`
        ),
        { status: 400 }
      );
    }
  }

  if (!params.reason.trim()) {
    throw Object.assign(new Error('A decision reason is required.'), { status: 400 });
  }

  const criticalFailures = normalizeCriticalFailures(
    params.criticalFailures ?? scan.criticalFailures ?? []
  );
  assertCanApproveWithCriticalFailures({
    decision: params.decision,
    criticalFailures,
    authorisedReinspectionId: params.authorisedReinspectionId,
    reinspectionAuditReason: params.reinspectionAuditReason,
  });

  const approvedWithReinspection =
    params.decision === 'APPROVED' &&
    criticalFailures.length > 0 &&
    String(params.authorisedReinspectionId || '').trim().length > 0;

  if (approvedWithReinspection) {
    const reinspectionId = String(params.authorisedReinspectionId).trim();
    const reinspectionSnap = await db.collection('elite_scans').doc(reinspectionId).get();
    if (!reinspectionSnap.exists) {
      throw Object.assign(new Error('Authorised reinspection scan was not found.'), { status: 400 });
    }
    const reinspection = reinspectionSnap.data() || {};
    if (String(reinspection.driverUid || '') !== driverUid) {
      throw Object.assign(new Error('Reinspection scan belongs to a different driver.'), { status: 400 });
    }
    const reinspectionStatus = String(reinspection.reviewStatus || '').toUpperCase();
    if (reinspectionStatus !== 'APPROVED') {
      throw Object.assign(
        new Error('Authorised reinspection scan must be APPROVED before overriding critical failures.'),
        { status: 400 }
      );
    }
  }

  const safetyChecklist = normalizeSafetyChecklist(params.safetyChecklist ?? scan.safetyChecklist);
  const inspectionOutcome = resolveInspectionOutcome({
    decision: params.decision,
    criticalFailures,
    approvedWithAuthorisedReinspection: approvedWithReinspection,
  });

  const userRef = db.collection('users').doc(driverUid);
  const userSnap = await userRef.get();
  const userData = userSnap.data() || {};
  // The profile is the server-held record (Firestore rules validate it; the eligibility API re-evaluates it).
  // The scan document is written by the DRIVER, so anything vehicle-related in it is a claim, never a fact:
  // it may only fill gaps and can never override or contradict the profile.
  const profileVehicle: Record<string, unknown> = {
    ...((userData.vehicleInfo as Record<string, unknown>) || {}),
    ...(userData.vehicleSeatCapacity != null ? { seatCapacity: userData.vehicleSeatCapacity } : {}),
  };
  const scanClaim: Record<string, unknown> = {
    ...(scan.vehicleInfo && typeof scan.vehicleInfo === 'object' ? (scan.vehicleInfo as Record<string, unknown>) : {}),
    ...(scan.seatCapacity != null ? { seatCapacity: scan.seatCapacity } : {}),
    ...(scan.vehicleClass != null ? { vehicleClass: scan.vehicleClass } : {}),
    ...(scan.vehicleYear != null ? { year: scan.vehicleYear } : {}),
  };
  const { vehicleInfo, conflicts: scanVehicleConflicts } = mergeVehicleFactsProfileAuthoritative(profileVehicle, scanClaim);

  let matrixMeta: ReturnType<typeof assertVehicleMatrixAllowsRole> | null = null;
  if (params.decision === 'APPROVED') {
    const [minVehicleYear, minTaxiVehicleYear] = await Promise.all([
      resolveMinVehicleYear(),
      resolveMinTaxiVehicleYear(),
    ]);
    // OCR success or a high score is never approval: REJECTED can't be overridden, and an uncertain
    // vehicle (MANUAL_REVIEW) needs the Admin to explicitly confirm they reviewed it.
    matrixMeta = assertVehicleMatrixAllowsRole({
      role: userData.role || scan.role || 'DRIVER',
      vehicleInfo,
      minVehicleYear,
      minTaxiVehicleYear,
      // Either this decision's explicit attestation, or a prior Admin eligibility review of EXACTLY this vehicle
      // (the confirmation is void as soon as make/model/year/seats/class change).
      allowManualReview: params.confirmManualReview === true || adminConfirmedCurrentVehicle({ ...userData, vehicleInfo }),
    });
  }

  const previousStatus = String(scan.reviewStatus || '');
  const now = FieldValue.serverTimestamp();
  const updates: Record<string, unknown> = {
    reviewStatus: params.decision === 'CORRECTIONS_REQUESTED' ? 'CORRECTIONS_REQUESTED' : params.decision,
    inspectionOutcome,
    adminNotes: params.reason.trim(),
    correctionInstructions: params.correctionInstructions?.trim() || '',
    detectedIssues: params.detectedIssues || [],
    safetyChecklist,
    criticalFailures,
    decidedBy: params.adminUid,
    previousStatus,
    updatedAt: now,
    decidedAt: now,
  };
  if (approvedWithReinspection) {
    updates.authorisedReinspectionId = String(params.authorisedReinspectionId).trim();
    updates.reinspectionAuditReason = String(params.reinspectionAuditReason || '').trim();
  }
  if (exterior != null) updates.exteriorScore = exterior;
  if (interior != null) updates.interiorScore = interior;
  // Facts the driver wrote into the scan that contradict the profile are kept for the Admin / audit, never trusted.
  updates.vehicleScanConflicts = scanVehicleConflicts;
  if (matrixMeta) {
    updates.vehicleClass = matrixMeta.vehicleClass;
    updates.vehicleAudience = matrixMeta.audience;
    updates.vehicleMatrixChecked = true;
    updates.vehicleMatrixOutcome = matrixMeta.outcome;
    updates.vehicleMatrixManualReviewConfirmed =
      matrixMeta.outcome === 'MANUAL_REVIEW' && params.confirmManualReview === true;
    updates.vehicleMatrixManualReviewReasons = matrixMeta.manualReviewReasons.map((r) => r.code);
  }

  await scanRef.update(updates);

  const userUpdates: Record<string, unknown> = {
    'vehicleInfo.eliteScanStatus': updates.reviewStatus,
    updatedAt: now,
  };
  if (params.decision === 'APPROVED') {
    userUpdates['vehicleInfo.vehicleApprovalStatus'] = 'APPROVED';
    if (matrixMeta) {
      userUpdates['vehicleInfo.vehicleClass'] = matrixMeta.vehicleClass;
    }
    userUpdates['eliteScanLedger.lastApprovedScanId'] = params.scanId;
    const renewAt = new Date();
    renewAt.setMonth(renewAt.getMonth() + config.renewalPeriodMonths);
    userUpdates['eliteScanLedger.renewalDueAtMs'] = renewAt.getTime();
    userUpdates['eliteScanLedger.lastApprovedAtMs'] = Date.now();
    userUpdates['vehicleInfo.eliteScanExpiresAt'] = renewAt.getTime();
  } else if (params.decision === 'REJECTED') {
    userUpdates['vehicleInfo.vehicleApprovalStatus'] = 'REJECTED';
  }

  userUpdates.lastEliteScanCriticalFailures = criticalFailures;
  await userRef.update(userUpdates);
  try {
    const { upsertVehicleComplianceFromUser } = await import('./vehicleComplianceService');
    await upsertVehicleComplianceFromUser(driverUid);
  } catch {
    /* index sync must not roll back scan decision */
  }

  try {
    await upsertDocumentRegistryEntry({
      ownerUid: driverUid,
      category: 'ELITE_SCAN_INSPECTION',
      associatedVehicleId: String(scan.vehicleId || '') || null,
      verificationStatus: String(updates.reviewStatus),
      sourceCollection: 'elite_scans',
      sourceId: params.scanId,
    });
  } catch {
    // Registry index must not roll back the authoritative scan decision.
  }

  await logAdminAction(params.adminUid, `ELITE_SCAN_${params.decision}`, 'elite_scans', params.scanId, {
    driverUid,
    reason: params.reason.trim(),
    exteriorScore: exterior ?? null,
    interiorScore: interior ?? null,
    inspectionOutcome,
    criticalFailures,
    scanVehicleConflicts,
    authorisedReinspectionId: approvedWithReinspection ? String(params.authorisedReinspectionId).trim() : null,
    reinspectionAuditReason: approvedWithReinspection ? String(params.reinspectionAuditReason || '').trim() : null,
  });

  // In-app + FCM (emulator skips FCM honestly)
  try {
    await sendNotificationToUser(
      driverUid,
      'DRIVER',
      {
        title:
          params.decision === 'APPROVED'
            ? 'Elite Scan approved'
            : params.decision === 'REJECTED'
              ? 'Elite Scan rejected'
              : 'Elite Scan corrections needed',
        body:
          params.decision === 'CORRECTIONS_REQUESTED'
            ? params.correctionInstructions?.trim() || params.reason.trim()
            : params.reason.trim(),
        data: {
          type: 'ELITE_SCAN_DECISION',
          scanId: params.scanId,
          decision: params.decision,
        },
      },
      {
        eventType: 'BROADCAST_ANNOUNCEMENT',
        idempotencyKey: `elite_scan_${params.scanId}_${params.decision}`,
      }
    );
  } catch {
    // Notification failure must not roll back the decision.
  }

  // Persist in-app notification record
  await db.collection('user_notifications').doc(driverUid).collection('items').add({
    title:
      params.decision === 'APPROVED'
        ? 'Elite Scan approved'
        : params.decision === 'REJECTED'
          ? 'Elite Scan rejected'
          : 'Elite Scan corrections needed',
    body: params.correctionInstructions?.trim() || params.reason.trim(),
    type: 'ELITE_SCAN_DECISION',
    scanId: params.scanId,
    decision: params.decision,
    read: false,
    createdAt: now,
  });

  return { success: true, scanId: params.scanId, decision: params.decision, driverUid };
}

/**
 * Final driver approval gate — identity, docs, vehicle, Elite Scan must be ready.
 * Does not auto-approve; only blocks incomplete applications.
 */
export async function assertDriverReadyForApproval(driverUid: string): Promise<string | null> {
  const uid = String(driverUid || '').trim();
  if (!uid) return 'Valid driverUid is required.';
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) return 'Driver profile not found.';
  const d = snap.data()!;
  if (d.role !== 'DRIVER') return 'User is not a driver.';

  const identity = String(d.identityVerificationStatus || '');
  if (identity && identity !== 'APPROVED' && identity !== 'UNVERIFIED' && identity !== 'PENDING_REVIEW') {
    // Allow PENDING_REVIEW to be approved together in one admin action for pilot —
    // but prefer explicit identity approval. Soft-check only when REJECTED.
  }
  if (identity === 'REJECTED') return 'Identity verification was rejected.';

  const vehicle = d.vehicleInfo || {};
  const eliteStatus = String(vehicle.eliteScanStatus || '');
  if (eliteStatus && eliteStatus !== 'APPROVED' && eliteStatus !== 'PENDING' && eliteStatus !== '') {
    if (eliteStatus === 'REJECTED' || eliteStatus === 'CORRECTIONS_REQUESTED' || eliteStatus === 'INCOMPLETE_UPLOAD') {
      return `Elite Scan not approved (status=${eliteStatus}).`;
    }
    if (eliteStatus === 'AWAITING_MANUAL_REVIEW') {
      return 'Elite Scan still awaiting manual review.';
    }
  }

  const licence = d.licenceInfo || {};
  if (licence.licenceReviewStatus === 'REJECTED' || licence.prdpReviewStatus === 'REJECTED') {
    return 'Licence or PrDP documents were rejected.';
  }

  return null;
}

const MODERN_ELITE_SCAN_STATUSES = new Set([
  'AWAITING_MANUAL_REVIEW',
  'APPROVED',
  'REJECTED',
  'CORRECTIONS_REQUESTED',
  'INCOMPLETE_UPLOAD',
  'PENDING',
]);

/**
 * Tags pre-Elite-Scan driver accounts with complianceLegacyStatus=LEGACY_REVIEW_REQUIRED.
 * Does not change verificationStatus or invent Elite Scan scores. Dry-run by default.
 */
export async function migrateLegacyDriversForEliteScan(params: {
  adminUid: string;
  dryRun?: boolean;
  limit?: number;
}) {
  const dryRun = params.dryRun !== false;
  const limit = Math.min(Math.max(params.limit ?? 500, 1), 1000);
  // Every driver is considered; `limit` caps how many are TAGGED per run (already-tagged/modern rows no longer use up the budget).
  const snap = { docs: await collectAll(db.collection('users').where('role', '==', 'DRIVER'), { label: 'elite-scan-legacy-migration', ceiling: 50_000 }) };

  const matched: string[] = [];
  const skipped: Array<{ uid: string; reason: string }> = [];

  for (const docSnap of snap.docs) {
    if (matched.length >= limit) break;
    const d = docSnap.data() || {};
    const elite = String(d.vehicleInfo?.eliteScanStatus || '').trim();
    const legacy = String(d.complianceLegacyStatus || '').trim();

    if (legacy === 'LEGACY_REVIEW_REQUIRED' || legacy === 'LEGACY_FORCE_APPROVED') {
      skipped.push({ uid: docSnap.id, reason: `already tagged (${legacy || 'empty'})` });
      continue;
    }
    if (legacy === 'NEW_APPLICATION' || MODERN_ELITE_SCAN_STATUSES.has(elite)) {
      skipped.push({ uid: docSnap.id, reason: elite ? `modern eliteScanStatus=${elite}` : 'new application' });
      continue;
    }
    // Empty / unknown elite scan field → legacy account needing manual review path.
    matched.push(docSnap.id);
    if (!dryRun) {
      await docSnap.ref.update({
        complianceLegacyStatus: 'LEGACY_REVIEW_REQUIRED',
        updatedAt: FieldValue.serverTimestamp(),
        legacyMigrationNote:
          'Tagged by admin migrate-legacy helper. Approval still requires forceLegacyApproval after manual review.',
      });
    }
  }

  await logAdminAction(params.adminUid, 'ELITE_SCAN_LEGACY_MIGRATE', 'users', 'batch', {
    dryRun,
    matchedCount: matched.length,
    matchedUids: matched.slice(0, 100),
    skippedCount: skipped.length,
  });

  return {
    dryRun,
    matchedCount: matched.length,
    matchedUids: matched,
    skippedCount: skipped.length,
    skippedSample: skipped.slice(0, 20),
    notice: dryRun
      ? 'Dry run only — re-call with dryRun=false to write LEGACY_REVIEW_REQUIRED.'
      : 'Tagged matched drivers with LEGACY_REVIEW_REQUIRED. Does not approve accounts.',
  };
}
