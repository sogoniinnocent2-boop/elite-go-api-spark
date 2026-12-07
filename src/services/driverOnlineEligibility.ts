import { db } from '../config/firebase';
import { todayJohannesburg } from '../validation/identity';
import { MIN_VEHICLE_YEAR, parseVehicleYear, vehicleClassBlocksDriverOnline } from './vehiclePolicy';

/**
 * Elite Driver go-online gate (users.role == DRIVER only).
 * Taxi drivers use taxi/engine.explainOnlineEligibility; fleet owners never go online.
 * Every requirement must pass — pending, rejected, expired or missing blocks online.
 */

export type EligibilityRequirement =
  | 'ACCOUNT'
  | 'DRIVER_VERIFICATION'
  | 'IDENTITY'
  | 'LICENCE'
  | 'PRDP'
  | 'VEHICLE'
  | 'ELITE_SCAN'
  | 'OPERATING_DISC';

export interface EligibilityReason {
  code: string;
  requirement: EligibilityRequirement;
  status: string;
  message: string;
}

export interface OnlineEligibility {
  eligible: boolean;
  reasons: EligibilityReason[];
  checkedAt: number;
}

export interface DiscSnapshot {
  status: string;
  expiresAt: number;
}

function reviewState(raw: unknown): 'APPROVED' | 'REJECTED' | 'PENDING' | 'MISSING' {
  const v = String(raw ?? '').toUpperCase();
  if (v === 'APPROVED' || v === 'VERIFIED') return 'APPROVED';
  if (v === 'REJECTED' || v === 'DOCS_REJECTED') return 'REJECTED';
  if (!v) return 'MISSING';
  return 'PENDING';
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
  nowMs = Date.now()
): OnlineEligibility {
  const reasons: EligibilityReason[] = [];
  const add = (requirement: EligibilityRequirement, code: string, status: string, message: string) =>
    reasons.push({ requirement, code, status, message });
  const today = todayJohannesburg(nowMs);

  if (!user || user.role !== 'DRIVER') {
    add('ACCOUNT', 'NOT_AN_ELITE_DRIVER', 'MISSING', 'Only Elite Driver accounts can go online here.');
    return { eligible: false, reasons, checkedAt: nowMs };
  }

  if (user.status === 'SUSPENDED' || user.accountStatus === 'SUSPENDED') {
    add('ACCOUNT', 'ACCOUNT_SUSPENDED', 'SUSPENDED', 'Your account is suspended. Contact Elite Go support.');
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

  const identity = reviewState(user.documentReview?.identity?.status ?? user.identityVerificationStatus);
  if (identity !== 'APPROVED') {
    add(
      'IDENTITY',
      `IDENTITY_${identity}`,
      identity,
      identity === 'REJECTED'
        ? 'Your identity document was rejected. Upload a clear, valid document.'
        : identity === 'MISSING'
          ? 'Your identity document is missing.'
          : 'Your identity document is waiting for review.'
    );
  }
  if (user.identityDocumentType === 'PASSPORT' && isPastDate(user.identityExpiryDate, today)) {
    add('IDENTITY', 'IDENTITY_DOCUMENT_EXPIRED', 'EXPIRED', 'Your passport has expired. Submit a valid passport for review.');
  }

  const licenceInfo = user.licenceInfo ?? {};
  const docReview = user.documentReview ?? {};
  const docChecks: Array<{ key: 'licence' | 'prdp'; requirement: 'LICENCE' | 'PRDP'; label: string; expiry: unknown; fallback: unknown; number: unknown }> = [
    { key: 'licence', requirement: 'LICENCE', label: 'driving licence', expiry: licenceInfo.expiryDate, fallback: licenceInfo.licenceReviewStatus, number: licenceInfo.licenceNumber },
    { key: 'prdp', requirement: 'PRDP', label: 'PrDP', expiry: licenceInfo.prdpExpiryDate, fallback: licenceInfo.prdpReviewStatus, number: licenceInfo.prdpNumber },
  ];
  for (const doc of docChecks) {
    const state = reviewState(docReview[doc.key]?.status ?? doc.fallback);
    if (!String(doc.number ?? '').trim() || !hasDate(doc.expiry)) {
      add(doc.requirement, `${doc.requirement}_MISSING`, 'MISSING', `Your ${doc.label} details or expiry date are missing.`);
      continue;
    }
    if (isPastDate(doc.expiry, today)) {
      add(doc.requirement, `${doc.requirement}_EXPIRED`, 'EXPIRED', `Your ${doc.label} has expired. Submit the renewed document for review.`);
    }
    if (state !== 'APPROVED') {
      add(
        doc.requirement,
        `${doc.requirement}_${state === 'MISSING' ? 'PENDING' : state}`,
        state === 'MISSING' ? 'PENDING' : state,
        state === 'REJECTED'
          ? `Your ${doc.label} was rejected. Upload a clear, valid document.`
          : `Your ${doc.label} is waiting for review.`
      );
    }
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
    if (year != null && year < MIN_VEHICLE_YEAR) {
      add('VEHICLE', 'VEHICLE_TOO_OLD', 'REJECTED', `Vehicles older than ${MIN_VEHICLE_YEAR} cannot be used on Elite Go.`);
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

  return { eligible: reasons.length === 0, reasons, checkedAt: nowMs };
}

export async function loadDriverDiscs(driverUid: string): Promise<DiscSnapshot[]> {
  const snap = await db.collection('operatingDiscs').where('driverUid', '==', driverUid).limit(20).get();
  return snap.docs.map((d) => ({
    status: String(d.data().status || ''),
    expiresAt: Number(d.data().expiresAt || 0),
  }));
}

export async function checkEliteDriverOnlineEligibility(
  driverUid: string,
  user?: Record<string, any> | null
): Promise<OnlineEligibility> {
  const profile = user ?? (await db.collection('users').doc(driverUid).get()).data() ?? null;
  const discs = profile?.role === 'DRIVER' ? await loadDriverDiscs(driverUid) : [];
  return evaluateEliteDriverEligibility(profile, discs);
}

/** Server-side offline switch used when a requirement lapses while a driver is online. */
export async function forceOfflineIfIneligible(driverUid: string, eligibility: OnlineEligibility, user?: Record<string, any> | null) {
  if (eligibility.eligible || user?.isOnline !== true) return;
  await db.collection('users').doc(driverUid).set(
    {
      isOnline: false,
      onlineBlockedAt: Date.now(),
      onlineBlockedReasons: eligibility.reasons.map((r) => r.code),
    },
    { merge: true }
  );
}
