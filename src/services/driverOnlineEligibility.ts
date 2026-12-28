import { db } from '../config/firebase';
import { todayJohannesburg } from '../validation/identity';
import {
  DEFAULT_MIN_VEHICLE_YEAR,
  parseVehicleYear,
  resolveMinVehicleYear,
  vehicleClassBlocksDriverOnline,
} from './vehiclePolicy';
import { evaluateCompliance } from './vehicleCompliancePolicy';
import { isStagingTestFixture, stagingFixtureEligibilityNote } from './stagingTestFixture';

/**
 * Elite Driver go-online gate (users.role == DRIVER only).
 * Taxi drivers use taxi/engine.explainOnlineEligibility; fleet owners never go online.
 * Every requirement must pass — pending, rejected, expired or missing blocks online.
 *
 * Account approval (verificationStatus) never substitutes for individually approved
 * mandatory documents (selfie, identity document, licence).
 */

export type EligibilityRequirement =
  | 'ACCOUNT'
  | 'DRIVER_VERIFICATION'
  | 'DOCUMENTS'
  | 'SELFIE'
  | 'IDENTITY'
  | 'LICENCE'
  | 'PRDP'
  | 'VEHICLE'
  | 'ELITE_SCAN'
  | 'OPERATING_DISC'
  | 'DAILY_SAFETY_DECLARATION';

/** Canonical mandatory document slots for go-online / matching. */
export const MANDATORY_ONLINE_DOCUMENT_SLOTS = ['SELFIE', 'IDENTITY_DOCUMENT', 'LICENCE'] as const;
export type MandatoryOnlineDocumentSlot = (typeof MANDATORY_ONLINE_DOCUMENT_SLOTS)[number];

export interface EligibilityReason {
  code: string;
  requirement: EligibilityRequirement;
  status: string;
  message: string;
}

export interface DailySafetyDeclarationStatus {
  required: boolean;
  satisfied: boolean;
  date: string;
}

export interface OnlineEligibility {
  eligible: boolean;
  reasons: EligibilityReason[];
  checkedAt: number;
  dailySafetyDeclaration?: DailySafetyDeclarationStatus;
  stagingTestFixture?: boolean;
  legalVerification?: boolean;
  note?: string;
}

export interface DiscSnapshot {
  status: string;
  expiresAt: number;
}

/** Verification Studio (or registration-derived) slot as seen by eligibility. */
export interface StudioSlotSnapshot {
  slot: string;
  status?: string | null;
  reviewStatus?: string | null;
}

function reviewState(raw: unknown): 'APPROVED' | 'REJECTED' | 'PENDING' | 'MISSING' | 'EXPIRED' {
  const v = String(raw ?? '').toUpperCase();
  if (v === 'APPROVED' || v === 'VERIFIED') return 'APPROVED';
  if (v === 'REJECTED' || v === 'DOCS_REJECTED') return 'REJECTED';
  if (v === 'EXPIRED') return 'EXPIRED';
  if (!v) return 'MISSING';
  return 'PENDING';
}

/**
 * Uploaded ≠ approved. Only an explicit APPROVED/VERIFIED review satisfies the slot.
 */
export function slotApprovalState(slot: StudioSlotSnapshot | null | undefined): 'APPROVED' | 'REJECTED' | 'PENDING' | 'MISSING' | 'EXPIRED' {
  if (!slot) return 'MISSING';
  const status = String(slot.status ?? '').toUpperCase();
  const review = String(slot.reviewStatus ?? '').toUpperCase();
  if (!status || status === 'MISSING') return 'MISSING';
  if (status === 'REJECTED' || review === 'REJECTED' || review === 'DOCS_REJECTED') return 'REJECTED';
  if (status === 'EXPIRED' || review === 'EXPIRED') return 'EXPIRED';
  if (review === 'APPROVED' || review === 'VERIFIED') return 'APPROVED';
  return 'PENDING';
}

function mandatorySlotRequirement(slot: MandatoryOnlineDocumentSlot): EligibilityRequirement {
  if (slot === 'SELFIE') return 'SELFIE';
  if (slot === 'LICENCE') return 'LICENCE';
  return 'IDENTITY';
}

function mandatorySlotLabel(slot: MandatoryOnlineDocumentSlot): string {
  if (slot === 'SELFIE') return 'selfie';
  if (slot === 'LICENCE') return "driver's licence";
  return 'identity document';
}

/** Pure — used by unit tests and by evaluateEliteDriverEligibility when studio slots are supplied. */
export function evaluateMandatoryDocumentSlots(slots: StudioSlotSnapshot[]): EligibilityReason[] {
  const bySlot = new Map(slots.map((s) => [String(s.slot || '').toUpperCase(), s]));
  const reasons: EligibilityReason[] = [];
  for (const slot of MANDATORY_ONLINE_DOCUMENT_SLOTS) {
    const state = slotApprovalState(bySlot.get(slot));
    if (state === 'APPROVED') continue;
    const requirement = mandatorySlotRequirement(slot);
    const label = mandatorySlotLabel(slot);
    const message =
      state === 'REJECTED'
        ? `Your ${label} was rejected. Upload a clear, valid document.`
        : state === 'EXPIRED'
          ? `Your ${label} has expired. Submit a renewed document for review.`
          : state === 'MISSING'
            ? `Your ${label} is missing.`
            : `Your ${label} is still waiting for approval. Uploading is not enough.`;
    reasons.push({
      requirement,
      code: state === 'PENDING' ? 'DOCUMENTS_NOT_APPROVED' : `DOCUMENTS_${slot}_${state}`,
      status: state,
      message,
    });
  }
  return reasons;
}

function isPastDate(date: unknown, today: string): boolean {
  const d = String(date ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < today;
}

function hasDate(date: unknown): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '').trim());
}

/** Pure evaluation — unit-testable without Firestore. */
export function evaluateEliteDriverEligibility(
  user: Record<string, any> | null | undefined,
  discs: DiscSnapshot[],
  nowMs = Date.now(),
  studioSlots?: StudioSlotSnapshot[] | null,
  minVehicleYear: number = DEFAULT_MIN_VEHICLE_YEAR
): OnlineEligibility {
  const reasons: EligibilityReason[] = [];
  const add = (requirement: EligibilityRequirement, code: string, status: string, message: string) =>
    reasons.push({ requirement, code, status, message });
  const today = todayJohannesburg(nowMs);

  if (!user || user.role !== 'DRIVER') {
    add('ACCOUNT', 'NOT_AN_ELITE_DRIVER', 'MISSING', 'Only Elite Driver accounts can go online here.');
    return { eligible: false, reasons, checkedAt: nowMs };
  }

  const accountStanding = String(user.accountStatus || user.status || 'ACTIVE').toUpperCase();
  if (accountStanding === 'SUSPENDED') {
    add('ACCOUNT', 'ACCOUNT_SUSPENDED', 'SUSPENDED', 'Your account is suspended. Contact Elite Go support.');
  } else if (accountStanding === 'RESTRICTED') {
    add(
      'ACCOUNT',
      'ACCOUNT_RESTRICTED',
      'RESTRICTED',
      'Your driver account is restricted. You cannot receive or accept new ride requests. Contact Elite Go support.'
    );
  } else if (accountStanding === 'DISABLED') {
    add(
      'ACCOUNT',
      'ACCOUNT_DISABLED',
      'DISABLED',
      'Your driver account is disabled. You cannot go online or accept rides.'
    );
  } else if (accountStanding === 'UNDER_REVIEW') {
    add(
      'ACCOUNT',
      'ACCOUNT_UNDER_REVIEW',
      'UNDER_REVIEW',
      'Your driver account is under review. You cannot go online until the review is complete.'
    );
  }

  const verification = reviewState(user.verificationStatus);
  if (verification !== 'APPROVED') {
    add(
      'DRIVER_VERIFICATION',
      `DRIVER_VERIFICATION_${verification}`,
      verification,
      verification === 'REJECTED'
        ? 'Your driver application was rejected. Resolve the review notes before going online.'
        : verification === 'MISSING'
          ? 'Your driver application has not been submitted for review.'
          : 'Your driver application is still under review.'
    );
  }

  const licenceInfo = user.licenceInfo ?? {};
  const docReview = user.documentReview ?? {};

  if (studioSlots && studioSlots.length > 0) {
    // Studio / registration-derived slots are authoritative for selfie, ID and licence.
    // Account approval must never mark these as approved by itself.
    for (const reason of evaluateMandatoryDocumentSlots(studioSlots)) {
      reasons.push(reason);
    }
  } else {
    // Fallback path for pure unit tests without studio snapshots.
    const selfie = reviewState(docReview.selfie?.status ?? (user.selfiePath ? 'PENDING_REVIEW' : ''));
    if (selfie !== 'APPROVED') {
      add(
        'SELFIE',
        selfie === 'PENDING' ? 'DOCUMENTS_NOT_APPROVED' : `DOCUMENTS_SELFIE_${selfie}`,
        selfie,
        selfie === 'REJECTED'
          ? 'Your selfie was rejected. Upload a clear selfie for review.'
          : selfie === 'MISSING'
            ? 'Your selfie is missing.'
            : 'Your selfie is still waiting for approval. Uploading is not enough.'
      );
    }

    // Prefer individual documentReview over coarse identityVerificationStatus.
    const identity = reviewState(docReview.identity?.status ?? user.identityVerificationStatus);
    if (identity !== 'APPROVED') {
      add(
        'IDENTITY',
        identity === 'PENDING' ? 'DOCUMENTS_NOT_APPROVED' : `IDENTITY_${identity}`,
        identity,
        identity === 'REJECTED'
          ? 'Your identity document was rejected. Upload a clear, valid document.'
          : identity === 'MISSING'
            ? 'Your identity document is missing.'
            : 'Your identity document is still waiting for approval. Uploading is not enough.'
      );
    }

    const licenceState = reviewState(docReview.licence?.status ?? licenceInfo.licenceReviewStatus);
    if (!String(licenceInfo.licenceNumber ?? '').trim() || !hasDate(licenceInfo.expiryDate)) {
      add('LICENCE', 'LICENCE_MISSING', 'MISSING', 'Your driving licence details or expiry date are missing.');
    } else if (isPastDate(licenceInfo.expiryDate, today)) {
      add('LICENCE', 'LICENCE_EXPIRED', 'EXPIRED', 'Your driving licence has expired. Submit the renewed document for review.');
    } else if (licenceState !== 'APPROVED') {
      add(
        'LICENCE',
        licenceState === 'PENDING' ? 'DOCUMENTS_NOT_APPROVED' : `LICENCE_${licenceState}`,
        licenceState === 'MISSING' ? 'PENDING' : licenceState,
        licenceState === 'REJECTED'
          ? 'Your driving licence was rejected. Upload a clear, valid document.'
          : 'Your driving licence is still waiting for approval. Uploading is not enough.'
      );
    }
  }

  if (user.identityDocumentType === 'PASSPORT' && isPastDate(user.identityExpiryDate, today)) {
    add('IDENTITY', 'IDENTITY_DOCUMENT_EXPIRED', 'EXPIRED', 'Your passport has expired. Submit a valid passport for review.');
  }

  // PrDP remains a separate mandatory commercial requirement.
  const prdpState = reviewState(docReview.prdp?.status ?? licenceInfo.prdpReviewStatus);
  if (!String(licenceInfo.prdpNumber ?? '').trim() || !hasDate(licenceInfo.prdpExpiryDate)) {
    add('PRDP', 'PRDP_MISSING', 'MISSING', 'Your PrDP details or expiry date are missing.');
  } else if (isPastDate(licenceInfo.prdpExpiryDate, today)) {
    add('PRDP', 'PRDP_EXPIRED', 'EXPIRED', 'Your PrDP has expired. Submit the renewed document for review.');
  } else if (prdpState !== 'APPROVED') {
    add(
      'PRDP',
      `PRDP_${prdpState === 'MISSING' ? 'PENDING' : prdpState}`,
      prdpState === 'MISSING' ? 'PENDING' : prdpState,
      prdpState === 'REJECTED'
        ? 'Your PrDP was rejected. Upload a clear, valid document.'
        : 'Your PrDP is waiting for review.'
    );
  }

  const vehicle = user.vehicleInfo ?? null;
  if (!vehicle || !String(vehicle.registrationNumber ?? '').trim()) {
    add('VEHICLE', 'VEHICLE_MISSING', 'MISSING', 'Add your vehicle details.');
  } else {
    const vehicleState = reviewState(vehicle.vehicleApprovalStatus);
    if (vehicleState !== 'APPROVED') {
      add(
        'VEHICLE',
        `VEHICLE_${vehicleState === 'MISSING' ? 'PENDING' : vehicleState}`,
        vehicleState === 'MISSING' ? 'PENDING' : vehicleState,
        vehicleState === 'REJECTED' ? 'Your vehicle was rejected.' : 'Your vehicle is waiting for approval.'
      );
    }
    const year = parseVehicleYear(vehicle.year);
    if (year != null && year < minVehicleYear) {
      add(
        'VEHICLE',
        'VEHICLE_TOO_OLD',
        'REJECTED',
        `Vehicles older than ${minVehicleYear} cannot be used on Elite Go. Model year ${minVehicleYear}+ may apply; approval still requires documents and vehicle inspection.`
      );
    }
    const classBlocker = vehicleClassBlocksDriverOnline({ ...vehicle, vehicleSeatCapacity: user.vehicleSeatCapacity ?? vehicle.seatCapacity });
    if (classBlocker) {
      add('VEHICLE', 'VEHICLE_MINIBUS_TAXI_ONLY', 'REJECTED', classBlocker);
    }
  }

  const scan = String(vehicle?.eliteScanStatus ?? '').toUpperCase();
  if (scan !== 'APPROVED') {
    const scanCode =
      scan === 'REJECTED' ? 'ELITE_SCAN_REJECTED'
        : scan === 'CORRECTIONS_REQUESTED' ? 'ELITE_SCAN_CORRECTIONS_REQUESTED'
          : scan === '' || scan === 'INCOMPLETE_UPLOAD' ? 'ELITE_SCAN_MISSING'
            : 'ELITE_SCAN_PENDING';
    const messages: Record<string, string> = {
      ELITE_SCAN_REJECTED: 'Your Elite Scan was rejected.',
      ELITE_SCAN_CORRECTIONS_REQUESTED: 'Your Elite Scan needs corrections. Resubmit the requested photos.',
      ELITE_SCAN_MISSING: 'Complete your Elite Scan vehicle photographs.',
      ELITE_SCAN_PENDING: 'Your Elite Scan is waiting for review.',
    };
    add('ELITE_SCAN', scanCode, scan || 'MISSING', messages[scanCode]);
  } else {
    const renewalDue = Number(user.eliteScanLedger?.renewalDueAtMs);
    if (Number.isFinite(renewalDue) && renewalDue > 0 && renewalDue < nowMs) {
      add('ELITE_SCAN', 'ELITE_SCAN_EXPIRED', 'EXPIRED', 'Your Elite Scan renewal is overdue. Book a new scan.');
    }
  }

  const activeValid = discs.find((d) => d.status === 'ACTIVE' && Number(d.expiresAt) > nowMs);
  if (!activeValid) {
    const expired = discs.find((d) => d.status === 'EXPIRED' || (d.status === 'ACTIVE' && Number(d.expiresAt) <= nowMs));
    const suspended = discs.find((d) => d.status === 'SUSPENDED');
    const revoked = discs.find((d) => d.status === 'REVOKED');
    if (suspended) add('OPERATING_DISC', 'DISC_SUSPENDED', 'SUSPENDED', 'Your Operating Disc is suspended.');
    else if (expired) add('OPERATING_DISC', 'DISC_EXPIRED', 'EXPIRED', 'Your Operating Disc has expired. Renew it before going online.');
    else if (revoked) add('OPERATING_DISC', 'DISC_REVOKED', 'REVOKED', 'Your Operating Disc was revoked.');
    else add('OPERATING_DISC', 'DISC_MISSING', 'MISSING', 'You do not have an Operating Disc yet.');
  }

  const vehicleCompliance = evaluateCompliance(user, nowMs, user.vehicleComplianceOverride);
  for (const comp of vehicleCompliance.reasons.filter((r) => r.status === 'EXPIRED' || r.status === 'MISSING')) {
    add('VEHICLE', comp.code, comp.status, comp.message);
  }

  const defectHold = user.vehicleComplianceHold;
  if (defectHold && defectHold.active === true) {
    add(
      'VEHICLE',
      'VEHICLE_DEFECT_HOLD',
      'SUSPENDED',
      String(defectHold.reason || 'Vehicle flagged after a passenger safety report. Awaiting Admin review.')
    );
  }

  const eligible = reasons.length === 0 && !vehicleCompliance.blocked && !(defectHold && defectHold.active === true);
  return { eligible, reasons, checkedAt: nowMs };
}

export async function loadDriverDiscs(driverUid: string): Promise<DiscSnapshot[]> {
  const snap = await db.collection('operatingDiscs').where('driverUid', '==', driverUid).limit(20).get();
  return snap.docs.map((d) => ({
    status: String(d.data().status || ''),
    expiresAt: Number(d.data().expiresAt || 0),
  }));
}

export async function loadMandatoryDocumentSlots(driverUid: string): Promise<StudioSlotSnapshot[]> {
  // Lazy import avoids a circular dependency with driverExcellenceService.
  const { listVerificationStudio } = await import('./driverExcellenceService');
  const studio = await listVerificationStudio(driverUid);
  return (studio.slots || []).map((s: any) => ({
    slot: String(s.slot || ''),
    status: s.status ?? null,
    reviewStatus: s.reviewStatus ?? null,
  }));
}

export async function checkEliteDriverOnlineEligibility(
  driverUid: string,
  user?: Record<string, any> | null
): Promise<OnlineEligibility> {
  const profile = user ?? (await db.collection('users').doc(driverUid).get()).data() ?? null;
  const nowMs = Date.now();
  if (!profile || profile.role !== 'DRIVER') {
    return evaluateEliteDriverEligibility(profile, [], nowMs);
  }
  if (isStagingTestFixture(profile) && String(profile.role) === 'DRIVER') {
    const base = evaluateEliteDriverEligibility(profile, [], nowMs);
    return {
      ...base,
      eligible: false,
      stagingTestFixture: true,
      legalVerification: false,
      note: stagingFixtureEligibilityNote(),
    };
  }
  const [discs, studioSlots, identityChallengeReason, minVehicleYear, declarationLoad] = await Promise.all([
    loadDriverDiscs(driverUid),
    loadMandatoryDocumentSlots(driverUid),
    import('./identityChallengeService')
      .then((m) => m.loadIdentityChallengeEligibilityReason(driverUid))
      .catch(() => null),
    resolveMinVehicleYear(),
    import('./dailySafetyDeclarationService')
      .then((m) => m.loadDailySafetyDeclarationSatisfied(driverUid, nowMs))
      .catch(() => ({ date: todayJohannesburg(nowMs), satisfied: false })),
  ]);
  const base = evaluateEliteDriverEligibility(profile, discs, nowMs, studioSlots, minVehicleYear);
  if (identityChallengeReason) {
    base.reasons.push(identityChallengeReason);
    base.eligible = false;
  }
  const { buildDailySafetyDeclarationStatus, dailySafetyDeclarationEligibilityReason } = await import(
    './dailySafetyDeclarationService'
  );
  const dailySafetyDeclaration = buildDailySafetyDeclarationStatus({
    role: String(profile.role || ''),
    date: declarationLoad.date,
    satisfied: declarationLoad.satisfied,
  });
  const declarationReason = dailySafetyDeclarationEligibilityReason(
    dailySafetyDeclaration.satisfied,
    dailySafetyDeclaration.date
  );
  if (declarationReason) {
    base.reasons.push(declarationReason);
    base.eligible = false;
  }

  // Applicable document-expiry rows (async import avoids circular dependency with documentExpiryService).
  try {
    const {
      buildDocumentSnapshots,
      describeDocumentRows,
      documentOnlineEligibilityReasons,
      johannesburgDate,
    } = await import('./documentExpiryService');
    let insuranceRequiredDefault = false;
    try {
      const { getVehiclePolicyConfig } = await import('./vehiclePolicy');
      insuranceRequiredDefault = (await getVehiclePolicyConfig()).insuranceRequiredDefault === true;
    } catch {
      insuranceRequiredDefault = false;
    }
    const rows = describeDocumentRows(
      buildDocumentSnapshots(profile, discs, { insuranceRequiredDefault }),
      johannesburgDate(nowMs)
    );
    for (const r of documentOnlineEligibilityReasons(rows)) {
      base.reasons.push({
        requirement: (r.requirement as EligibilityRequirement) || 'DOCUMENTS',
        code: r.code,
        status: r.status,
        message: r.message,
      });
      base.eligible = false;
    }
  } catch {
    /* disc/vehicle/identity gates above remain authoritative */
  }

  return { ...base, dailySafetyDeclaration };
}

/** Server-side offline switch used when a requirement lapses while a driver is online. */
export async function forceOfflineIfIneligible(driverUid: string, eligibility: OnlineEligibility, user?: Record<string, any> | null) {
  if (eligibility.eligible || user?.isOnline !== true) return;
  const { FieldValue } = await import('../db/firestoreCompat');
  await db.collection('users').doc(driverUid).set(
    {
      isOnline: false,
      onlineBlockedAt: Date.now(),
      onlineBlockedReasons: eligibility.reasons.map((r) => r.code),
      // Strip pilot/matching pins so restricted / Identity Shield drivers cannot keep receiving radius matches.
      matchingLocation: FieldValue.delete(),
    },
    { merge: true }
  );
}
