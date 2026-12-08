/**
 * Vehicle compliance expiry — pure policy (no Firestore).
 * Reminder windows: 30 / 14 / 7 / 3 / 0 days before expiry.
 */

import { applicableReminder, daysBetween, isYmd, type ReminderLevel } from './documentExpiryPolicy';

export const VEHICLE_COMPLIANCE_REMINDER_DAYS: readonly number[] = [30, 14, 7, 3, 0];

export type VehicleComplianceKind =
  | 'ROADWORTHY'
  | 'OPERATING_LICENCE'
  | 'INSURANCE'
  | 'ELITE_SCAN';

export const VEHICLE_COMPLIANCE_LABELS: Record<VehicleComplianceKind, string> = {
  ROADWORTHY: 'Roadworthy certificate',
  OPERATING_LICENCE: 'Vehicle operating licence',
  INSURANCE: 'Vehicle insurance',
  ELITE_SCAN: 'Elite Scan renewal',
};

export interface VehicleComplianceSnapshot {
  kind: VehicleComplianceKind;
  expiresAtMs: number | null;
  mandatoryForService: boolean;
  verified: boolean;
  renewalInProgress: boolean;
}

export interface VehicleComplianceReason {
  kind: VehicleComplianceKind;
  code: string;
  status: 'EXPIRED' | 'MISSING' | 'EXPIRING';
  message: string;
  daysUntil: number | null;
  expiresAtMs: number | null;
}

export interface VehicleComplianceEvaluation {
  blocked: boolean;
  reasons: VehicleComplianceReason[];
  expiringSoon: VehicleComplianceReason[];
  checkedAtMs: number;
  overrideActive: boolean;
}

export interface ComplianceOverrideState {
  active: boolean;
  reason: string;
  expiresAtMs: number;
  grantedBy?: string;
  grantedAtMs?: number;
}

export function expiryMsToYmd(expiresAtMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(expiresAtMs));
}

export function parseComplianceExpiry(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (isYmd(trimmed)) return Date.parse(`${trimmed}T23:59:59.999Z`);
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function reviewApproved(raw: unknown): boolean {
  const v = String(raw ?? '').toUpperCase();
  return v === 'APPROVED' || v === 'VERIFIED';
}

function renewalInReview(review: Record<string, unknown> | undefined): boolean {
  return String(review?.renewalStatus ?? '').toUpperCase() === 'SUBMITTED';
}

export function buildVehicleComplianceSnapshots(
  user: Record<string, any>,
  options?: { insuranceRequiredDefault?: boolean }
): VehicleComplianceSnapshot[] {
  const vehicle = (user.vehicleInfo ?? {}) as Record<string, unknown>;
  const review = (user.documentReview ?? {}) as Record<string, Record<string, unknown>>;
  const ledger = (user.eliteScanLedger ?? {}) as Record<string, unknown>;
  const complianceDoc = (user._vehicleComplianceMirror ?? {}) as Record<string, unknown>;
  const insuranceDefault = options?.insuranceRequiredDefault === true;
  const insuranceMandatory =
    vehicle.insuranceRequired === true ||
    (vehicle.insuranceRequired !== false && insuranceDefault);

  const roadworthyMs =
    parseComplianceExpiry(complianceDoc.roadworthyExpiresAt) ??
    parseComplianceExpiry(vehicle.roadworthyExpiresAt) ??
    parseComplianceExpiry(vehicle.roadworthyExpiryDate);
  const operatingLicenceMs =
    parseComplianceExpiry(complianceDoc.operatingLicenceExpiresAt) ??
    parseComplianceExpiry(vehicle.operatingLicenceExpiresAt) ??
    parseComplianceExpiry(vehicle.operatingLicenceExpiryDate);
  const insuranceMs =
    parseComplianceExpiry(complianceDoc.insuranceExpiresAt) ??
    parseComplianceExpiry(vehicle.insuranceExpiresAt) ??
    parseComplianceExpiry(vehicle.insuranceExpiryDate);
  const eliteScanMs =
    parseComplianceExpiry(complianceDoc.eliteScanExpiresAt) ??
    parseComplianceExpiry(vehicle.eliteScanExpiresAt) ??
    parseComplianceExpiry(ledger.renewalDueAtMs);

  const hasVehicle = Boolean(String(vehicle.registrationNumber ?? '').trim());

  return [
    {
      kind: 'ROADWORTHY',
      expiresAtMs: roadworthyMs,
      mandatoryForService: hasVehicle,
      verified:
        reviewApproved(vehicle.roadworthyReviewStatus ?? review.vehicleRoadworthy?.status) ||
        roadworthyMs != null,
      renewalInProgress: renewalInReview(review.vehicleRoadworthy),
    },
    {
      kind: 'OPERATING_LICENCE',
      expiresAtMs: operatingLicenceMs,
      mandatoryForService: hasVehicle,
      verified:
        reviewApproved(vehicle.operatingLicenceReviewStatus ?? review.vehicleOperatingLicence?.status) ||
        operatingLicenceMs != null,
      renewalInProgress: renewalInReview(review.vehicleOperatingLicence),
    },
    {
      kind: 'INSURANCE',
      expiresAtMs: insuranceMs,
      // Align with documentExpiryService: insurance is opt-in mandatory only when policy says so.
      mandatoryForService: hasVehicle && insuranceMandatory,
      verified:
        reviewApproved(vehicle.insuranceReviewStatus ?? review.vehicleInsurance?.status) || insuranceMs != null,
      renewalInProgress: renewalInReview(review.vehicleInsurance),
    },
    {
      kind: 'ELITE_SCAN',
      expiresAtMs: eliteScanMs,
      mandatoryForService: hasVehicle && String(vehicle.eliteScanStatus ?? '').toUpperCase() === 'APPROVED',
      verified: String(vehicle.eliteScanStatus ?? '').toUpperCase() === 'APPROVED' || eliteScanMs != null,
      renewalInProgress: false,
    },
  ];
}

export function complianceOverrideActive(
  override: ComplianceOverrideState | null | undefined,
  nowMs: number
): boolean {
  if (!override?.active) return false;
  return Number(override.expiresAtMs) > nowMs;
}

export function evaluateCompliance(
  user: Record<string, any> | null | undefined,
  nowMs = Date.now(),
  override?: ComplianceOverrideState | null,
  options?: { insuranceRequiredDefault?: boolean }
): VehicleComplianceEvaluation {
  const snapshots = buildVehicleComplianceSnapshots(user ?? {}, options);
  const todayYmd = expiryMsToYmd(nowMs);
  const overrideActive = complianceOverrideActive(override ?? null, nowMs);
  const reasons: VehicleComplianceReason[] = [];
  const expiringSoon: VehicleComplianceReason[] = [];

  for (const snap of snapshots) {
    if (!snap.mandatoryForService) continue;
    const label = VEHICLE_COMPLIANCE_LABELS[snap.kind];
    const codePrefix = `VEHICLE_COMPLIANCE_${snap.kind}`;

    if (snap.expiresAtMs == null) {
      reasons.push({
        kind: snap.kind,
        code: `${codePrefix}_MISSING`,
        status: 'MISSING',
        message: `${label} expiry is not on record.`,
        daysUntil: null,
        expiresAtMs: null,
      });
      continue;
    }

    if (!snap.verified) continue;

    const expiryYmd = expiryMsToYmd(snap.expiresAtMs);
    const daysUntil = daysBetween(todayYmd, expiryYmd);

    if (daysUntil < 0) {
      reasons.push({
        kind: snap.kind,
        code: `${codePrefix}_EXPIRED`,
        status: 'EXPIRED',
        message: `${label} expired. Renew before going online.`,
        daysUntil,
        expiresAtMs: snap.expiresAtMs,
      });
      continue;
    }

    if (snap.renewalInProgress) continue;

    const reminder = applicableReminder(daysUntil, VEHICLE_COMPLIANCE_REMINDER_DAYS);
    if (reminder) {
      expiringSoon.push({
        kind: snap.kind,
        code: `${codePrefix}_EXPIRING_${reminder.intervalDays}D`,
        status: 'EXPIRING',
        message: `${label} expires in ${daysUntil} day(s).`,
        daysUntil,
        expiresAtMs: snap.expiresAtMs,
      });
    }
  }

  // Mandatory missing or expired compliance docs block Online (override can still clear).
  const blocked =
    !overrideActive && reasons.some((r) => r.status === 'EXPIRED' || r.status === 'MISSING');

  return {
    blocked,
    reasons,
    expiringSoon,
    checkedAtMs: nowMs,
    overrideActive,
  };
}

export function vehicleComplianceReminderId(
  driverUid: string,
  kind: VehicleComplianceKind,
  expiresAtMs: number,
  intervalDays: number
): string {
  return `vcomp-${driverUid}-${kind}-${expiresAtMs}-${intervalDays}`;
}

export function vehicleCompliancePushCopy(
  kind: VehicleComplianceKind,
  daysUntil: number,
  expiryYmd: string
): { title: string; body: string } {
  const label = VEHICLE_COMPLIANCE_LABELS[kind];
  if (daysUntil <= 0) {
    return {
      title: `${label} expires today`,
      body: `Your ${label.toLowerCase()} expires on ${expiryYmd}. Renew immediately to stay online.`,
    };
  }
  return {
    title: `${label} renewal reminder`,
    body: `Your ${label.toLowerCase()} expires in ${daysUntil} day(s) (${expiryYmd}).`,
  };
}

export type { ReminderLevel };
