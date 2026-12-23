/**
 * ELITE SHIELD — central trust / risk layer.
 *
 * Reuses existing identity, documentReview, Elite Scan, discs and taxi Fresh Certification.
 * Does not invent verification results or approve accounts.
 *
 * Three separate outcomes (never collapsed into one green tick):
 * - Identity Verified
 * - Documents Verified
 * - Vehicle Certified
 */

import { createHash } from 'crypto';
import { db } from '../config/firebase';
import { logAdminAction } from '../audit/auditLogger';
import { IDENTITY_COLLECTION, maskedIdentityView } from './identityService';
import { todayJohannesburg } from '../validation/identity';
import { collectAll, countOf } from './firestoreScan';

export const SHIELD_FINDINGS = 'elite_shield_findings';
export const SHIELD_DOCUMENTS = 'elite_shield_documents';
export const SHIELD_APPEALS = 'elite_shield_appeals';

export type ShieldSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type ShieldFindingStatus =
  | 'OPEN'
  | 'REVIEW_REQUIRED'
  | 'CLEAR'
  | 'DOCUMENT_REJECTED'
  | 'VERIFICATION_FAILED'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'BLOCKED'
  | 'RESOLVED';

export type TrustOutcomeStatus =
  | 'NOT_SUBMITTED'
  | 'PENDING_REVIEW'
  | 'VERIFIED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'UNVERIFIABLE'
  | 'CLEAR'
  | 'REVIEW_REQUIRED'
  | 'FAILED'
  | 'CERTIFIED'
  | 'NOT_CERTIFIED'
  | 'INSPECTION_REQUIRED';

export interface TrustOutcomes {
  identityVerified: {
    status: TrustOutcomeStatus;
    detail: string;
    evidenceRefs: string[];
  };
  documentsVerified: {
    status: TrustOutcomeStatus;
    detail: string;
    licence?: string;
    prdp?: string;
    evidenceRefs: string[];
  };
  vehicleCertified: {
    status: TrustOutcomeStatus;
    detail: string;
    eliteScanStatus?: string;
    freshCertified?: boolean;
    evidenceRefs: string[];
  };
  /** Overall is NEVER "verified" unless all applicable parts pass — and CLEAR ≠ authentic identity. */
  overallGate: {
    status: 'CLEAR' | 'REVIEW_REQUIRED' | 'BLOCKED' | 'PARTIAL';
    message: string;
    notice: string;
  };
}

export interface ShieldFinding {
  findingId: string;
  category: string;
  severity: ShieldSeverity;
  status: ShieldFindingStatus;
  reason: string;
  subjectUid: string | null;
  subjectRole: string | null;
  vehicleId: string | null;
  evidenceRefs: string[];
  createdAt: number;
  updatedAt: number;
  reviewerUid: string | null;
  reviewerDecision: string | null;
  resolutionStatus: string;
  fingerprint: string;
}

function reviewState(raw: unknown): 'APPROVED' | 'REJECTED' | 'PENDING' | 'MISSING' {
  const v = String(raw ?? '').toUpperCase();
  if (v === 'APPROVED' || v === 'VERIFIED' || v === 'CLEAR') return 'APPROVED';
  if (v === 'REJECTED' || v === 'DOCS_REJECTED' || v === 'FAILED') return 'REJECTED';
  if (!v || v === 'NOT_SUBMITTED') return 'MISSING';
  return 'PENDING';
}

function isPastDate(date: unknown, today: string): boolean {
  const d = String(date ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < today;
}

/** Privacy-safe fingerprint — never the raw ID number. */
export function identityFingerprint(documentType: string, number: string): string {
  const norm = `${String(documentType).toUpperCase()}:${String(number).toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
  return createHash('sha256').update(norm).digest('hex');
}

export function computeTrustOutcomes(
  user: Record<string, any>,
  opts?: { freshCertified?: boolean; taxiOperatingStatus?: string; scanId?: string | null }
): TrustOutcomes {
  const today = todayJohannesburg();
  const review = user.documentReview ?? {};
  const licenceInfo = user.licenceInfo ?? {};
  const vehicle = user.vehicleInfo ?? {};

  const identityState = reviewState(review.identity?.status ?? user.identityVerificationStatus);
  let identityStatus: TrustOutcomeStatus =
    identityState === 'APPROVED'
      ? 'VERIFIED'
      : identityState === 'REJECTED'
        ? 'REJECTED'
        : identityState === 'MISSING'
          ? 'NOT_SUBMITTED'
          : 'PENDING_REVIEW';
  let identityDetail =
    identityStatus === 'VERIFIED'
      ? 'Identity review recorded as approved. Does not prove absolute authenticity without an authoritative issuer check.'
      : identityStatus === 'REJECTED'
        ? 'Identity document was rejected by a reviewer.'
        : identityStatus === 'NOT_SUBMITTED'
          ? 'No identity verification record yet.'
          : 'Identity awaiting review or external verification.';
  if (user.identityDocumentType === 'PASSPORT' && isPastDate(user.identityExpiryDate, today)) {
    identityStatus = 'EXPIRED';
    identityDetail = 'Passport expiry date is in the past.';
  }

  const licenceState = reviewState(review.licence?.status ?? licenceInfo.licenceReviewStatus);
  const prdpState = reviewState(review.prdp?.status ?? licenceInfo.prdpReviewStatus);
  const licenceExpired = isPastDate(licenceInfo.expiryDate, today);
  const prdpExpired = isPastDate(licenceInfo.prdpExpiryDate, today);

  let docsStatus: TrustOutcomeStatus = 'PENDING_REVIEW';
  let docsDetail = 'Licence and/or PrDP still under review.';
  if (licenceExpired || prdpExpired) {
    docsStatus = 'EXPIRED';
    docsDetail = licenceExpired ? 'Driving licence expired.' : 'PrDP expired.';
  } else if (licenceState === 'REJECTED' || prdpState === 'REJECTED') {
    docsStatus = 'REJECTED';
    docsDetail = 'One or more driver documents were rejected.';
  } else if (licenceState === 'MISSING' && prdpState === 'MISSING') {
    docsStatus = 'NOT_SUBMITTED';
    docsDetail = 'Licence/PrDP not submitted.';
  } else if (licenceState === 'APPROVED' && prdpState === 'APPROVED') {
    docsStatus = 'VERIFIED';
    docsDetail =
      'Licence and PrDP reviews are approved. Document verification is separate from identity and vehicle certification.';
  }

  const scan = String(vehicle.eliteScanStatus || '').toUpperCase();
  const vehicleApproval = reviewState(vehicle.vehicleApprovalStatus ?? review.vehicle?.status);
  const fresh =
    opts?.freshCertified === true &&
    String(opts?.taxiOperatingStatus || '').toUpperCase() === 'FRESH_CERTIFIED';

  let vehicleStatus: TrustOutcomeStatus = 'NOT_CERTIFIED';
  let vehicleDetail = 'Vehicle has not completed certification.';
  if (fresh) {
    vehicleStatus = 'CERTIFIED';
    vehicleDetail =
      'Taxi/fleet Fresh Certification recorded. Inspection photographs are not mechanical roadworthiness proof.';
  } else if (scan === 'APPROVED' && vehicleApproval === 'APPROVED') {
    vehicleStatus = 'CERTIFIED';
    vehicleDetail =
      'Elite Scan and vehicle approval recorded. This is inspection/eligibility certification, not a government roadworthy certificate.';
  } else if (scan === 'REJECTED' || vehicleApproval === 'REJECTED') {
    vehicleStatus = 'FAILED';
    vehicleDetail = 'Vehicle scan or approval was rejected.';
  } else if (scan === 'CORRECTIONS_REQUESTED' || scan === 'AWAITING_MANUAL_REVIEW' || scan === 'PENDING') {
    vehicleStatus = 'INSPECTION_REQUIRED';
    vehicleDetail = `Elite Scan status: ${scan || 'PENDING'}.`;
  } else if (!scan || scan === 'INCOMPLETE_UPLOAD' || scan === 'NOT_SUBMITTED') {
    vehicleStatus = 'NOT_SUBMITTED';
    vehicleDetail = 'Elite Scan photographs not submitted.';
  }

  const blockers: string[] = [];
  if (!['VERIFIED', 'CLEAR'].includes(identityStatus)) blockers.push('identity');
  if (!['VERIFIED', 'CLEAR'].includes(docsStatus) && user.role === 'DRIVER') blockers.push('documents');
  if (!['CERTIFIED'].includes(vehicleStatus) && (user.role === 'DRIVER' || user.role === 'TAXI_DRIVER')) {
    blockers.push('vehicle');
  }

  let overall: TrustOutcomes['overallGate']['status'] = 'CLEAR';
  let message = 'Applicable trust checks currently clear on recorded reviews.';
  if (blockers.length === 3 || identityStatus === 'REJECTED' || docsStatus === 'REJECTED' || vehicleStatus === 'FAILED') {
    overall = 'BLOCKED';
    message = `Blocked pending: ${blockers.join(', ') || 'review'}.`;
  } else if (blockers.length > 0) {
    overall = blockers.length === 1 ? 'PARTIAL' : 'REVIEW_REQUIRED';
    message = `Outstanding: ${blockers.join(', ')}.`;
  }

  return {
    identityVerified: {
      status: identityStatus,
      detail: identityDetail,
      evidenceRefs: [`users/${user.uid || 'unknown'}/identity`],
    },
    documentsVerified: {
      status: docsStatus,
      detail: docsDetail,
      licence: licenceState,
      prdp: prdpState,
      evidenceRefs: [`users/${user.uid || 'unknown'}/documentReview`],
    },
    vehicleCertified: {
      status: vehicleStatus,
      detail: vehicleDetail,
      eliteScanStatus: scan || undefined,
      freshCertified: fresh || false,
      evidenceRefs: opts?.scanId
        ? [`elite_scans/${opts.scanId}`]
        : [`users/${user.uid || 'unknown'}/vehicleInfo`],
    },
    overallGate: {
      status: overall,
      message,
      notice:
        'CLEAR means recorded checks have no outstanding flags — not a guarantee of identity authenticity or mechanical roadworthiness. External issuer/liveness providers are not active until approved.',
    },
  };
}

function findingDocId(fingerprint: string): string {
  return fingerprint.slice(0, 40);
}

async function upsertFinding(partial: Omit<ShieldFinding, 'findingId' | 'createdAt' | 'updatedAt'> & { fingerprint: string }) {
  const id = findingDocId(partial.fingerprint);
  const ref = db.collection(SHIELD_FINDINGS).doc(id);
  const existing = await ref.get();
  const now = Date.now();
  const payload = {
    ...partial,
    findingId: id,
    updatedAt: now,
    createdAt: existing.exists ? Number(existing.data()?.createdAt || now) : now,
  };
  await ref.set(payload, { merge: true });
  return payload as ShieldFinding;
}

/** Build a document registry row from existing evidence — does not replace elite_scans / documentReview. */
export async function upsertDocumentRegistryEntry(params: {
  ownerUid: string;
  category: string;
  associatedVehicleId?: string | null;
  storagePath?: string | null;
  issueDate?: string | null;
  expiryDate?: string | null;
  verificationStatus: string;
  sourceCollection: string;
  sourceId: string;
}) {
  const id = createHash('sha256')
    .update(`${params.sourceCollection}:${params.sourceId}:${params.category}`)
    .digest('hex')
    .slice(0, 40);
  const ref = db.collection(SHIELD_DOCUMENTS).doc(id);
  const existing = await ref.get();
  const now = Date.now();
  await ref.set(
    {
      documentId: id,
      category: params.category,
      ownerUid: params.ownerUid,
      associatedVehicleId: params.associatedVehicleId || null,
      storagePath: params.storagePath || null,
      uploadedAt: existing.exists ? existing.data()?.uploadedAt || now : now,
      issueDate: params.issueDate || null,
      expiryDate: params.expiryDate || null,
      verificationStatus: params.verificationStatus,
      sourceCollection: params.sourceCollection,
      sourceId: params.sourceId,
      updatedAt: now,
      notice: 'Registry index only — authoritative review remains on the source record.',
    },
    { merge: true }
  );
  return id;
}

export async function getSubjectTrustPassport(uid: string) {
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) {
    throw Object.assign(new Error('Subject not found.'), { status: 404, code: 'NOT_FOUND' });
  }
  const user = { uid, ...userSnap.data() } as Record<string, any>;

  let scanId: string | null = user.eliteScanLedger?.lastScanId || user.eliteScanLedger?.lastApprovedScanId || null;
  let freshCertified = false;
  let taxiOperatingStatus = '';

  // Taxi vehicles owned or assigned — compliance history stays linked by vehicle id.
  const vehicleSnaps = { docs: await collectAll(db.collection('taxi_vehicles').where('ownerUid', '==', uid), { label: 'shield-owner-vehicles', ceiling: 20000 }) };
  const vehicles = vehicleSnaps.docs.map((d) => ({ id: d.id, ...d.data() }));
  const certified = vehicles.find(
    (v: any) => v.freshCertified === true && String(v.operatingStatus).toUpperCase() === 'FRESH_CERTIFIED'
  );
  if (certified) {
    freshCertified = true;
    taxiOperatingStatus = 'FRESH_CERTIFIED';
  } else if (vehicles[0]) {
    taxiOperatingStatus = String((vehicles[0] as any).operatingStatus || '');
  }

  const outcomes = computeTrustOutcomes(user, { freshCertified, taxiOperatingStatus, scanId });
  const identity = maskedIdentityView(
    (await db.collection(IDENTITY_COLLECTION).doc(uid).get()).data() || null
  );

  const openFindings = await db
    .collection(SHIELD_FINDINGS)
    .where('subjectUid', '==', uid)
    .where('resolutionStatus', 'in', ['OPEN', 'REVIEW_REQUIRED'])
    .get()
    .catch(() => null);

  // Fallback without composite index
  let findings: any[] = [];
  if (openFindings) {
    findings = openFindings.docs.map((d) => d.data());
  } else {
    const all = { docs: await collectAll(db.collection(SHIELD_FINDINGS).where('subjectUid', '==', uid), { label: 'shield-findings-of-subject', ceiling: 20_000 }) };
    findings = all.docs
      .map((d) => d.data())
      .filter((f) => ['OPEN', 'REVIEW_REQUIRED'].includes(String(f.resolutionStatus || f.status)));
  }

  return {
    uid,
    role: user.role || null,
    accountStatus: user.status || user.accountStatus || 'ACTIVE',
    verificationStatus: user.verificationStatus || null,
    identityMasked: identity,
    trustOutcomes: outcomes,
    openFindings: findings,
    vehicleComplianceHistory: vehicles.map((v: any) => ({
      vehicleId: v.id,
      registrationNumber: v.registrationNumber || v.registration || null,
      operatingStatus: v.operatingStatus || null,
      freshCertified: v.freshCertified === true,
      criticalDefectOpen: v.criticalDefectOpen === true,
      lastInspectionId: v.lastInspectionId || null,
      updatedAt: v.updatedAt || null,
    })),
    limitations: [
      'No paid identity issuer or liveness provider is active.',
      'OCR/selfie match is not claimed as proof of identity.',
      'CLEAR overallGate is not a guarantee of authenticity.',
      'Inspection is separate from official roadworthy certification.',
    ],
  };
}

/** Scan existing records and upsert explainable risk findings. */
export async function runShieldRiskScan(params: { adminUid: string; limit?: number }) {
  // params.limit is accepted for API compatibility only: risk scans now read every record (see collectAll below).
  const today = todayJohannesburg();
  const now = Date.now();
  const created: ShieldFinding[] = [];

  // Duplicate identity fingerprints from identity_private (API-only collection).
  // Duplicate detection must see EVERY record: a duplicate pair split across a page boundary would be missed.
  const idDocs = await collectAll(db.collection(IDENTITY_COLLECTION), { label: 'shield:identity' });
  const byFp = new Map<string, string[]>();
  for (const doc of idDocs) {
    const d = doc.data() || {};
    const number = String(d.number || '');
    const documentType = String(d.documentType || '');
    if (!number || !documentType) continue;
    const fp = identityFingerprint(documentType, number);
    const list = byFp.get(fp) || [];
    list.push(doc.id);
    byFp.set(fp, list);
  }
  for (const [fp, keys] of byFp) {
    if (keys.length < 2) continue;
    const finding = await upsertFinding({
      category: 'DUPLICATE_IDENTITY',
      severity: 'CRITICAL',
      status: 'REVIEW_REQUIRED',
      reason: `Same identity document fingerprint appears on ${keys.length} private records. Investigate — do not auto-ban.`,
      subjectUid: keys[0].startsWith('app_') ? null : keys[0],
      subjectRole: null,
      vehicleId: null,
      evidenceRefs: keys.map((k) => `${IDENTITY_COLLECTION}/${k}`),
      reviewerUid: null,
      reviewerDecision: null,
      resolutionStatus: 'OPEN',
      fingerprint: `dup-id-${fp}`,
    });
    created.push(finding);
  }

  const driverDocs = await collectAll(db.collection('users').where('role', '==', 'DRIVER'), { label: 'shield:drivers' });
  for (const doc of driverDocs) {
    const user = { uid: doc.id, ...doc.data() } as Record<string, any>;
    const licenceInfo = user.licenceInfo ?? {};
    const vehicle = user.vehicleInfo ?? {};

    if (isPastDate(licenceInfo.expiryDate, today)) {
      created.push(
        await upsertFinding({
          category: 'EXPIRED_LICENCE',
          severity: 'HIGH',
          status: 'EXPIRED',
          reason: 'Driving licence expiry date is in the past.',
          subjectUid: doc.id,
          subjectRole: 'DRIVER',
          vehicleId: null,
          evidenceRefs: [`users/${doc.id}`],
          reviewerUid: null,
          reviewerDecision: null,
          resolutionStatus: 'OPEN',
          fingerprint: `exp-lic-${doc.id}`,
        })
      );
    }
    if (isPastDate(licenceInfo.prdpExpiryDate, today)) {
      created.push(
        await upsertFinding({
          category: 'EXPIRED_PRDP',
          severity: 'HIGH',
          status: 'EXPIRED',
          reason: 'PrDP expiry date is in the past.',
          subjectUid: doc.id,
          subjectRole: 'DRIVER',
          vehicleId: null,
          evidenceRefs: [`users/${doc.id}`],
          reviewerUid: null,
          reviewerDecision: null,
          resolutionStatus: 'OPEN',
          fingerprint: `exp-prdp-${doc.id}`,
        })
      );
    }

    const scan = String(vehicle.eliteScanStatus || '').toUpperCase();
    if (scan === 'AWAITING_MANUAL_REVIEW' || scan === 'CORRECTIONS_REQUESTED') {
      created.push(
        await upsertFinding({
          category: 'ELITE_SCAN_PENDING',
          severity: 'MEDIUM',
          status: 'REVIEW_REQUIRED',
          reason: `Elite Scan requires reviewer attention (status=${scan}).`,
          subjectUid: doc.id,
          subjectRole: 'DRIVER',
          vehicleId: null,
          evidenceRefs: [`users/${doc.id}/vehicleInfo`],
          reviewerUid: null,
          reviewerDecision: null,
          resolutionStatus: 'OPEN',
          fingerprint: `scan-${doc.id}-${scan}`,
        })
      );
    }

    if (user.identityVerificationStatus === 'PENDING_REVIEW' || user.identityVerificationStatus === 'PENDING') {
      created.push(
        await upsertFinding({
          category: 'IDENTITY_PENDING',
          severity: 'MEDIUM',
          status: 'REVIEW_REQUIRED',
          reason: 'Identity verification is awaiting review. No external issuer check is configured.',
          subjectUid: doc.id,
          subjectRole: user.role || 'DRIVER',
          vehicleId: null,
          evidenceRefs: [`users/${doc.id}`],
          reviewerUid: null,
          reviewerDecision: null,
          resolutionStatus: 'OPEN',
          fingerprint: `id-pending-${doc.id}`,
        })
      );
    }

    // Document registry sync from profile review fields
    await upsertDocumentRegistryEntry({
      ownerUid: doc.id,
      category: 'DRIVING_LICENCE',
      expiryDate: licenceInfo.expiryDate || null,
      verificationStatus: String(user.documentReview?.licence?.status || licenceInfo.licenceReviewStatus || 'NOT_SUBMITTED'),
      sourceCollection: 'users',
      sourceId: `${doc.id}:licence`,
    });
    await upsertDocumentRegistryEntry({
      ownerUid: doc.id,
      category: 'PRDP',
      expiryDate: licenceInfo.prdpExpiryDate || null,
      verificationStatus: String(user.documentReview?.prdp?.status || licenceInfo.prdpReviewStatus || 'NOT_SUBMITTED'),
      sourceCollection: 'users',
      sourceId: `${doc.id}:prdp`,
    });
  }

  // Duplicate / conflicting vehicle registrations (elite drivers)
  const regMap = new Map<string, string[]>();
  for (const doc of driverDocs) {
    const reg = String(doc.data()?.vehicleInfo?.registrationNumber || '')
      .toUpperCase()
      .replace(/\s+/g, '');
    if (!reg) continue;
    const list = regMap.get(reg) || [];
    list.push(doc.id);
    regMap.set(reg, list);
  }
  for (const [reg, uids] of regMap) {
    if (uids.length < 2) continue;
    created.push(
      await upsertFinding({
        category: 'DUPLICATE_VEHICLE',
        severity: 'HIGH',
        status: 'REVIEW_REQUIRED',
        reason: `Registration ${reg.slice(0, 3)}*** appears on ${uids.length} driver profiles.`,
        subjectUid: uids[0],
        subjectRole: 'DRIVER',
        vehicleId: null,
        evidenceRefs: uids.map((u) => `users/${u}`),
        reviewerUid: null,
        reviewerDecision: null,
        resolutionStatus: 'OPEN',
        fingerprint: `dup-veh-${createHash('sha256').update(reg).digest('hex').slice(0, 24)}`,
      })
    );
  }

  // Taxi vehicles awaiting Fresh Certification
  const taxiVeh = await collectAll(db.collection('taxi_vehicles'), { label: 'shield:taxiVehicles' });
  {
    for (const doc of taxiVeh) {
      const v = doc.data() || {};
      const status = String(v.operatingStatus || '');
      if (status === 'FRESH_CERTIFIED' && v.freshCertified === true) continue;
      if (status === 'REMOVED' || status === 'DUPLICATE_HELD') continue;
      created.push(
        await upsertFinding({
          category: 'TAXI_FRESH_CERT_PENDING',
          severity: 'HIGH',
          status: 'REVIEW_REQUIRED',
          reason: `Taxi vehicle not Fresh Certified (operatingStatus=${status || 'UNKNOWN'}). Inspection ≠ roadworthy certificate.`,
          subjectUid: v.ownerUid || null,
          subjectRole: 'FLEET_OWNER',
          vehicleId: doc.id,
          evidenceRefs: [`taxi_vehicles/${doc.id}`],
          reviewerUid: null,
          reviewerDecision: null,
          resolutionStatus: 'OPEN',
          fingerprint: `taxi-fc-${doc.id}`,
        })
      );
    }
  }

  // Operating discs nearing expiry / expired
  const discDocs = await collectAll(db.collection('operatingDiscs'), { label: 'shield:discs' });
  {
    const in60 = now + 60 * 24 * 60 * 60 * 1000;
    for (const doc of discDocs) {
      const d = doc.data() || {};
      const expiresAt = Number(d.expiresAt || 0);
      if (!expiresAt) continue;
      if (expiresAt <= now) {
        created.push(
          await upsertFinding({
            category: 'OPERATING_DISC_EXPIRED',
            severity: 'CRITICAL',
            status: 'EXPIRED',
            reason: 'Operating disc expiry timestamp is in the past.',
            subjectUid: d.driverUid || d.ownerUid || null,
            subjectRole: null,
            vehicleId: d.vehicleId || null,
            evidenceRefs: [`operatingDiscs/${doc.id}`],
            reviewerUid: null,
            reviewerDecision: null,
            resolutionStatus: 'OPEN',
            fingerprint: `disc-exp-${doc.id}`,
          })
        );
      } else if (expiresAt <= in60) {
        created.push(
          await upsertFinding({
            category: 'OPERATING_DISC_EXPIRING',
            severity: 'MEDIUM',
            status: 'REVIEW_REQUIRED',
            reason: 'Operating disc expires within 60 days.',
            subjectUid: d.driverUid || d.ownerUid || null,
            subjectRole: null,
            vehicleId: d.vehicleId || null,
            evidenceRefs: [`operatingDiscs/${doc.id}`],
            reviewerUid: null,
            reviewerDecision: null,
            resolutionStatus: 'OPEN',
            fingerprint: `disc-soon-${doc.id}`,
          })
        );
      }
      await upsertDocumentRegistryEntry({
        ownerUid: String(d.driverUid || d.ownerUid || 'unknown'),
        category: 'OPERATING_DISC',
        associatedVehicleId: d.vehicleId || null,
        expiryDate: expiresAt ? new Date(expiresAt).toISOString().slice(0, 10) : null,
        verificationStatus: String(d.status || 'UNKNOWN'),
        sourceCollection: 'operatingDiscs',
        sourceId: doc.id,
      });
    }
  }

  await logAdminAction(params.adminUid, 'ELITE_SHIELD_RISK_SCAN', 'elite_shield_findings', 'batch', {
    findingsUpserted: created.length,
    scannedAt: now,
    notice: 'Findings are investigation signals, not automatic fraud convictions.',
  });

  return {
    scannedAt: now,
    findingsUpserted: created.length,
    categories: summarizeCategories(created),
    notice:
      'Elite Shield risk scan completed. Findings require human review. No account was auto-approved or auto-banned.',
  };
}

function summarizeCategories(findings: ShieldFinding[]) {
  const map: Record<string, number> = {};
  for (const f of findings) {
    map[f.category] = (map[f.category] || 0) + 1;
  }
  return map;
}

export async function getShieldOverview() {
  const [
    pendingScans,
    pendingIdentity,
    openFindingsSnap,
    criticalSnap,
    auditSnap,
  ] = await Promise.all([
    // Queue sizes are exact server-side counts / full reads (was: capped at 100 / 200, so a long queue looked short).
    countOf(db.collection('elite_scans').where('reviewStatus', '==', 'AWAITING_MANUAL_REVIEW')).then((n) => ({ size: n })),
    countOf(db.collection('users').where('identityVerificationStatus', '==', 'PENDING_REVIEW')).then((n) => ({ size: n })),
    countOf(db.collection(SHIELD_FINDINGS).where('resolutionStatus', '==', 'OPEN')).then((n) => ({ size: n })).catch(() => null),
    collectAll(db.collection(SHIELD_FINDINGS).where('severity', '==', 'CRITICAL'), { label: 'shield-critical-findings', ceiling: 50_000 }).then((docs) => ({ docs })).catch(() => null),
    db.collection('admin_audit_logs').orderBy('timestamp', 'desc').limit(25).get().catch(() => null),
  ]);

  let openFindings = openFindingsSnap ? openFindingsSnap.size : 0;
  let criticalOpen = 0;
  if (criticalSnap) {
    criticalOpen = criticalSnap.docs.filter((d) => {
      const s = String(d.data().resolutionStatus || d.data().status || '');
      return s === 'OPEN' || s === 'REVIEW_REQUIRED';
    }).length;
  }

  // Expiry centre from registry
  const today = todayJohannesburg();
  // Every registered document is checked for expiry (was: the first 200, so later documents never counted as expiring).
  const docsSnap = await collectAll(db.collection(SHIELD_DOCUMENTS), { label: 'shield-documents-expiry', ceiling: 100_000 })
    .then((docs) => ({ docs }))
    .catch(() => null);
  let expiringDocs = 0;
  let expiredDocs = 0;
  if (docsSnap) {
    for (const d of docsSnap.docs) {
      const exp = String(d.data().expiryDate || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) continue;
      if (exp < today) expiredDocs += 1;
      else if (exp <= addDays(today, 60)) expiringDocs += 1;
    }
  }

  return {
    generatedAt: Date.now(),
    queues: {
      identityPendingReview: pendingIdentity.size,
      eliteScanAwaitingReview: pendingScans.size,
      openRiskFindings: openFindings,
      criticalFindings: criticalOpen,
      documentsExpiringSoon: expiringDocs,
      documentsExpired: expiredDocs,
    },
    trustModel: {
      separateOutcomes: ['identityVerified', 'documentsVerified', 'vehicleCertified'],
      notice:
        'A driver may have verified identity with expired PrDP, or valid vehicle documents with an unverified operating licence. Those must not receive overall approval.',
    },
    externalProviders: {
      identityIssuer: 'BLOCKED — not configured',
      liveness: 'BLOCKED — not configured',
      documentAuthenticityAi: 'DISABLED — aiScoringEnabled defaults false',
      operatingAuthorityApi: 'BLOCKED — no authorised issuer integration',
    },
    recentAudit: auditSnap
      ? auditSnap.docs.map((d) => {
          const x = d.data();
          return {
            logId: x.logId || d.id,
            action: x.action,
            adminUid: x.adminUid,
            targetCollection: x.targetCollection,
            targetId: x.targetId,
            timestamp: x.timestamp || null,
          };
        })
      : [],
    honesty: [
      'Statistics come from live Firestore queries in EMULATOR_PILOT — not fabricated.',
      'CLEAR ≠ guaranteed identity authenticity.',
      'Inspection photographs ≠ mechanical roadworthiness.',
      'Operating disc OCR ≠ issuer-confirmed permit.',
    ],
  };
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00+02:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function listShieldFindings(filters: {
  status?: string;
  severity?: string;
  category?: string;
  limit?: number;
}) {
  const limit = Math.min(Math.max(filters.limit ?? 80, 1), 200);
  let query: FirebaseFirestore.Query = db.collection(SHIELD_FINDINGS);
  if (filters.status) query = query.where('resolutionStatus', '==', filters.status);
  else if (filters.severity) query = query.where('severity', '==', filters.severity);
  else if (filters.category) query = query.where('category', '==', filters.category);

  // Only one filter is pushed to Firestore (no composite indexes); the rest are applied here. The pushed query is read in
  // FULL before the remaining filters run (was: one arbitrary page first, so a combined filter could hide matching findings).
  const docs = await collectAll(query, { label: 'shield-findings-list', ceiling: 50_000 });
  let items = docs.map((d) => ({ id: d.id, ...d.data() }));
  if (filters.category) items = items.filter((i: any) => i.category === filters.category);
  if (filters.severity) items = items.filter((i: any) => i.severity === filters.severity);
  if (filters.status) items = items.filter((i: any) => (i.resolutionStatus || i.status) === filters.status);
  const total = items.length;
  items = items.slice(0, limit);
  return { items, count: items.length, total, truncated: total > items.length };
}

export async function decideShieldFinding(params: {
  adminUid: string;
  findingId: string;
  decision: 'CLEAR' | 'BLOCKED' | 'SUSPENDED' | 'RESOLVED' | 'REVIEW_REQUIRED';
  reason: string;
}) {
  const why = params.reason.trim();
  if (why.length < 5) {
    throw Object.assign(new Error('A decision reason of at least 5 characters is required.'), {
      status: 400,
      code: 'REASON_REQUIRED',
    });
  }
  const ref = db.collection(SHIELD_FINDINGS).doc(params.findingId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Finding not found.'), { status: 404, code: 'NOT_FOUND' });
  }
  const prev = snap.data() || {};
  await ref.set(
    {
      status: params.decision,
      resolutionStatus: params.decision === 'REVIEW_REQUIRED' ? 'OPEN' : params.decision,
      reviewerUid: params.adminUid,
      reviewerDecision: params.decision,
      decisionReason: why.slice(0, 1000),
      decidedAt: Date.now(),
      updatedAt: Date.now(),
      previousStatus: prev.status || null,
      actionHistory: [
        ...(Array.isArray(prev.actionHistory) ? prev.actionHistory : []),
        {
          action: params.decision,
          actor: params.adminUid,
          at: Date.now(),
          note: why.slice(0, 500),
          from: prev.status || null,
        },
      ].slice(-100),
    },
    { merge: true }
  );
  await logAdminAction(params.adminUid, `ELITE_SHIELD_FINDING_${params.decision}`, SHIELD_FINDINGS, params.findingId, {
    reason: why.slice(0, 500),
    category: prev.category || null,
    subjectUid: prev.subjectUid || null,
  });
  return { success: true, findingId: params.findingId, decision: params.decision };
}

export async function listDocumentRegistry(filters: { ownerUid?: string; category?: string; limit?: number }) {
  const limit = Math.min(Math.max(filters.limit ?? 80, 1), 200);
  let query: FirebaseFirestore.Query = db.collection(SHIELD_DOCUMENTS);
  if (filters.ownerUid) query = query.where('ownerUid', '==', filters.ownerUid);
  else if (filters.category) query = query.where('category', '==', filters.category);
  const [snap, total] = await Promise.all([query.limit(limit).get(), countOf(query)]);
  return { items: snap.docs.map((d) => ({ id: d.id, ...d.data() })), count: snap.size, total, truncated: total > snap.size };
}

export async function createShieldAppeal(params: {
  subjectUid: string;
  findingId?: string;
  message: string;
}) {
  const message = params.message.trim();
  if (message.length < 10) {
    throw Object.assign(new Error('Appeal message must be at least 10 characters.'), {
      status: 400,
      code: 'MESSAGE_REQUIRED',
    });
  }
  const ref = db.collection(SHIELD_APPEALS).doc();
  const row = {
    appealId: ref.id,
    subjectUid: params.subjectUid,
    findingId: params.findingId || null,
    message: message.slice(0, 2000),
    status: 'OPEN',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    reviewerUid: null,
    resolution: null,
  };
  await ref.set(row);
  return row;
}

export async function listShieldAppeals(limit = 50) {
  const snap = await db.collection(SHIELD_APPEALS).orderBy('createdAt', 'desc').limit(limit).get();
  return { items: snap.docs.map((d) => d.data()), count: snap.size };
}
