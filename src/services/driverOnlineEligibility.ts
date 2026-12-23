import { db } from '../config/firebase';
import { todayJohannesburg } from '../validation/identity';
import {
  DEFAULT_MIN_VEHICLE_YEAR,
  evaluateVehicleEligibility,
  parseVehicleYear,
  resolveMinVehicleYear,
  vehicleClassBlocksDriverOnline,
} from './vehiclePolicy';
import { evaluateCompliance } from './vehicleCompliancePolicy';
import { collectAll } from './firestoreScan';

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
  | 'OPERATING_LICENCE'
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

export interface OnlineEligibilityCore {
  eligible: boolean;
  reasons: EligibilityReason[];
  checkedAt: number;
  dailySafetyDeclaration?: DailySafetyDeclarationStatus;
}

export type DriverOperatingStatus =
  | 'NOT_STARTED'
  | 'INCOMPLETE'
  | 'DOCUMENTS_UPLOADED'
  | 'UNDER_REVIEW'
  | 'ACTION_REQUIRED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'APPROVED'
  | 'SUSPENDED'
  | 'ELIGIBLE_TO_GO_ONLINE';

export type OutstandingAction = 'UPLOAD' | 'REPLACE' | 'RENEW' | 'CORRECT' | 'WAIT_FOR_REVIEW' | 'CONTACT_SUPPORT' | 'COMPLETE';

export interface OutstandingItem extends EligibilityReason {
  action: OutstandingAction;
}

export interface OnlineEligibility extends OnlineEligibilityCore {
  /** The ONE authoritative status. Only ELIGIBLE_TO_GO_ONLINE permits going online. */
  status?: DriverOperatingStatus;
  outstanding?: OutstandingItem[];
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
  /** Admin-recorded expiry (epoch ms) of the approved document. Past = expired, whatever the review state says. */
  expiryAt?: number | null;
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
export function slotApprovalState(slot: StudioSlotSnapshot | null | undefined, nowMs = Date.now()): 'APPROVED' | 'REJECTED' | 'PENDING' | 'MISSING' | 'EXPIRED' {
  if (!slot) return 'MISSING';
  const status = String(slot.status ?? '').toUpperCase();
  const review = String(slot.reviewStatus ?? '').toUpperCase();
  if (!status || status === 'MISSING') return 'MISSING';
  if (status === 'REJECTED' || review === 'REJECTED' || review === 'DOCS_REJECTED') return 'REJECTED';
  if (status === 'EXPIRED' || review === 'EXPIRED') return 'EXPIRED';
  if (review === 'APPROVED' || review === 'VERIFIED') {
    const expiry = Number(slot.expiryAt);
    return Number.isFinite(expiry) && expiry > 0 && expiry <= nowMs ? 'EXPIRED' : 'APPROVED';
  }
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
export function evaluateMandatoryDocumentSlots(slots: StudioSlotSnapshot[], nowMs = Date.now()): EligibilityReason[] {
  const bySlot = new Map(slots.map((s) => [String(s.slot || '').toUpperCase(), s]));
  const reasons: EligibilityReason[] = [];
  for (const slot of MANDATORY_ONLINE_DOCUMENT_SLOTS) {
    const state = slotApprovalState(bySlot.get(slot), nowMs);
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

const HOLD_STATES = new Set(['SUSPENDED', 'BLOCKED', 'DISABLED', 'RESTRICTED', 'REVOKED', 'UNDER_REVIEW_ACCOUNT']);

function actionFor(r: EligibilityReason): OutstandingAction {
  const st = String(r.status).toUpperCase();
  if (HOLD_STATES.has(st) || r.code === 'ACCOUNT_UNDER_REVIEW') return 'CONTACT_SUPPORT';
  if (st === 'EXPIRED') return 'RENEW';
  if (st === 'REJECTED') return 'REPLACE';
  if (st === 'CORRECTIONS_REQUESTED' || /CORRECTIONS/.test(r.code)) return 'CORRECT';
  if (st === 'PENDING' || st === 'UNDER_REVIEW' || /PENDING|NOT_APPROVED/.test(r.code)) return 'WAIT_FOR_REVIEW';
  if (st === 'MISSING' || st === 'INCOMPLETE_UPLOAD') return 'UPLOAD';
  return 'COMPLETE';
}

/**
 * Pure. Derives the single operating status from the evaluated reasons. Priority: a hold beats everything, then rejection,
 * expiry, required corrections, then how far registration has progressed. Only "no reasons at all" is ELIGIBLE_TO_GO_ONLINE;
 * uploaded or approved documents alone never produce it.
 */
export function describeOperatingStatus(core: OnlineEligibilityCore): { status: DriverOperatingStatus; outstanding: OutstandingItem[] } {
  const outstanding: OutstandingItem[] = core.reasons.map((r) => ({ ...r, action: actionFor(r) }));
  if (core.eligible && core.reasons.length === 0) return { status: 'ELIGIBLE_TO_GO_ONLINE', outstanding: [] };
  const states = core.reasons.map((r) => String(r.status).toUpperCase());
  const has = (s: string) => states.includes(s);
  let status: DriverOperatingStatus;
  if (core.reasons.some((r) => HOLD_STATES.has(String(r.status).toUpperCase()) || r.code === 'VEHICLE_DEFECT_HOLD' || r.code === 'ACCOUNT_UNDER_REVIEW')) status = 'SUSPENDED';
  else if (has('REJECTED')) status = 'REJECTED';
  else if (has('EXPIRED')) status = 'EXPIRED';
  else if (core.reasons.some((r) => r.status === 'CORRECTIONS_REQUESTED' || /CORRECTIONS/.test(r.code))) status = 'ACTION_REQUIRED';
  else {
    const missing = core.reasons.filter((r) => ['MISSING', 'INCOMPLETE_UPLOAD'].includes(String(r.status).toUpperCase()));
    const allMissing = core.reasons.length > 0 && missing.length === core.reasons.length;
    const waiting = core.reasons.filter((r) => /PENDING|UNDER_REVIEW/.test(String(r.status).toUpperCase()) || /NOT_APPROVED|_PENDING$/.test(r.code));
    const notSubmitted = core.reasons.some((r) => r.code === 'DRIVER_VERIFICATION_MISSING');
    if (allMissing && (notSubmitted || core.reasons.length >= 3)) status = 'NOT_STARTED'; // a single missing item on an otherwise-complete profile is INCOMPLETE, not NOT_STARTED
    else if (missing.length > 0) status = 'INCOMPLETE';
    else if (notSubmitted) status = 'DOCUMENTS_UPLOADED';
    else if (waiting.length > 0) status = 'UNDER_REVIEW';
    else status = 'APPROVED'; // documents approved; only non-document gates (e.g. today's safety declaration) remain
  }
  return { status, outstanding };
}

function decorate(core: OnlineEligibilityCore): OnlineEligibility {
  return { ...core, ...describeOperatingStatus(core) };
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
    return decorate({ eligible: false, reasons, checkedAt: nowMs });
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
    for (const reason of evaluateMandatoryDocumentSlots(studioSlots, nowMs)) {
      reasons.push(reason);
    }
    // The licence's own expiry date still applies when studio slots are present (an approved scan of an expired card is not valid).
    if (isPastDate(licenceInfo.expiryDate, today) && !reasons.some((r) => r.requirement === 'LICENCE')) {
      add('LICENCE', 'LICENCE_EXPIRED', 'EXPIRED', 'Your driving licence has expired. Submit the renewed document for review.');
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
    // Revalidate the vehicle as it stands now (covers a category/seat change after approval and
    // data the older checks above don't cover, e.g. an invalid seat count or model year).
    // Year-below-floor and minibus are already reported with their dedicated codes above.
    const revalidation = evaluateVehicleEligibility({
      audience: 'DRIVER',
      vehicleInfo: { ...vehicle, vehicleSeatCapacity: user.vehicleSeatCapacity ?? vehicle.seatCapacity },
      minDriverYear: minVehicleYear,
    });
    const uncovered = revalidation.reasons.find(
      (r) =>
        r.outcome === 'REJECTED' &&
        r.code !== 'VEHICLE_YEAR_BELOW_DRIVER_MIN' &&
        r.code !== 'VEHICLE_MINIBUS_NOT_DRIVER'
    );
    if (uncovered) {
      add('VEHICLE', 'VEHICLE_ELIGIBILITY_REJECTED', 'REJECTED', uncovered.message);
    }
  }

  const scan = String(vehicle?.eliteScanStatus ?? '').toUpperCase();
  if (scan !== 'APPROVED') {
    const scanCode =
      scan === 'EXPIRED' ? 'ELITE_SCAN_EXPIRED'
        : scan === 'REJECTED' ? 'ELITE_SCAN_REJECTED'
        : scan === 'CORRECTIONS_REQUESTED' ? 'ELITE_SCAN_CORRECTIONS_REQUESTED'
          : scan === '' || scan === 'INCOMPLETE_UPLOAD' ? 'ELITE_SCAN_MISSING'
            : 'ELITE_SCAN_PENDING';
    const messages: Record<string, string> = {
      ELITE_SCAN_EXPIRED: 'Your Elite Scan has expired. Renew it in the Renewal Centre.',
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
  return decorate({ eligible, reasons, checkedAt: nowMs });
}

export async function loadDriverDiscs(driverUid: string): Promise<DiscSnapshot[]> {
  const docs = await collectAll(db.collection('operatingDiscs').where('driverUid', '==', driverUid), {
    label: 'driver-operating-discs',
    ceiling: 5000,
  });
  return docs.map((d) => ({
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
    expiryAt: s.expiryAt ?? null,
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
    // The Operating Disc is gated once, by the core evaluator (DISC_*). The document-expiry layer
    // must not re-report the same disc condition as OPERATING_DISC_* (duplicate blocker for one fault);
    // its OPERATING_DISC_* reasons remain when the core gate has no disc reason (e.g. pending review).
    const coreDiscReported = base.reasons.some((x) => x.requirement === 'OPERATING_DISC');
    for (const r of documentOnlineEligibilityReasons(rows)) {
      if (coreDiscReported && String(r.code).startsWith('OPERATING_DISC_')) continue;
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

  // SA vehicle operating licence (separate from Elite Scan, the Elite Go disc and the vehicle registration).
  // Policy-driven: default TRACK_ONLY for ride-hailing drivers, so this only blocks when the owner enables ENFORCE/REQUIRE.
  try {
    const { operatingLicenceGate } = await import('./renewals/renewalService');
    const ol = await operatingLicenceGate('DRIVER_VEHICLE', driverUid, 'DRIVER');
    if (ol.blocked) {
      base.reasons.push({ requirement: 'OPERATING_LICENCE', code: ol.code || 'OPERATING_LICENCE_NOT_VALID', status: ol.status, message: ol.message || 'Your vehicle operating licence needs attention.' });
      base.eligible = false;
    }
  } catch {
    /* an unavailable renewal policy must not lock out drivers; the other gates remain authoritative */
  }

  // Identity registry gate: a restricted/suspended registration cannot go online, and (after the
  // configured cut-over) a Driver profile without a backend-held identity claim cannot either.
  try {
    const { claimGate } = await import('./identityRegistry');
    const created = Number((profile as any).createdAt?.toMillis ? (profile as any).createdAt.toMillis() : (profile as any).createdAt);
    const gate = await claimGate(driverUid, 'DRIVER', Number.isFinite(created) ? created : null);
    if (!gate.ok) {
      base.reasons.push({ requirement: 'IDENTITY', code: gate.code, status: 'BLOCKED', message: gate.message });
      base.eligible = false;
    }
  } catch {
    // Fail CLOSED once the registry is enforced (cut-over configured); before that, legacy drivers are not locked out.
    if (process.env.IDENTITY_CLAIM_CUTOVER_MS) {
      base.reasons.push({
        requirement: 'IDENTITY',
        code: 'IDENTITY_CHECK_UNAVAILABLE',
        status: 'BLOCKED',
        message: 'We could not check your identity registration right now. Please try again shortly.',
      });
      base.eligible = false;
    }
  }

  return { ...base, ...describeOperatingStatus(base), dailySafetyDeclaration };
}

/** Server-side offline switch used when a requirement lapses while a driver is online. */
export async function forceOfflineIfIneligible(driverUid: string, eligibility: OnlineEligibility, user?: Record<string, any> | null) {
  if (eligibility.eligible || user?.isOnline !== true) return;
  const { FieldValue } = await import('firebase-admin/firestore');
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
