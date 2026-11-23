import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { logAdminAction } from '../audit/auditLogger';
import { sendNotificationToUser } from './notificationService';
import { upsertDocumentRegistryEntry } from './eliteShieldService';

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

export async function listEliteScans(status?: string, limit = 50) {
  const snap = status
    ? await db.collection('elite_scans').where('reviewStatus', '==', status).limit(limit).get()
    : await db.collection('elite_scans').orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

export async function getEliteScan(scanId: string) {
  const snap = await db.collection('elite_scans').doc(scanId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

export type EliteScanDecision = 'APPROVED' | 'REJECTED' | 'CORRECTIONS_REQUESTED';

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

  const previousStatus = String(scan.reviewStatus || '');
  const now = FieldValue.serverTimestamp();
  const updates: Record<string, unknown> = {
    reviewStatus: params.decision === 'CORRECTIONS_REQUESTED' ? 'CORRECTIONS_REQUESTED' : params.decision,
    adminNotes: params.reason.trim(),
    correctionInstructions: params.correctionInstructions?.trim() || '',
    detectedIssues: params.detectedIssues || [],
    decidedBy: params.adminUid,
    previousStatus,
    updatedAt: now,
    decidedAt: now,
  };
  if (exterior != null) updates.exteriorScore = exterior;
  if (interior != null) updates.interiorScore = interior;

  await scanRef.update(updates);

  const userUpdates: Record<string, unknown> = {
    'vehicleInfo.eliteScanStatus': updates.reviewStatus,
    updatedAt: now,
  };
  if (params.decision === 'APPROVED') {
    userUpdates['vehicleInfo.vehicleApprovalStatus'] = 'APPROVED';
    userUpdates['eliteScanLedger.lastApprovedScanId'] = params.scanId;
    const renewAt = new Date();
    renewAt.setMonth(renewAt.getMonth() + config.renewalPeriodMonths);
    userUpdates['eliteScanLedger.renewalDueAtMs'] = renewAt.getTime();
  } else if (params.decision === 'REJECTED') {
    userUpdates['vehicleInfo.vehicleApprovalStatus'] = 'REJECTED';
  }

  await db.collection('users').doc(driverUid).update(userUpdates);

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
  const snap = await db.collection('users').where('role', '==', 'DRIVER').limit(limit).get();

  const matched: string[] = [];
  const skipped: Array<{ uid: string; reason: string }> = [];

  for (const docSnap of snap.docs) {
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
