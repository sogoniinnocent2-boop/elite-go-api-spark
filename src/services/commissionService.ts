/**
 * Elite Go — Commission Service (Stage 6)
 *
 * All monetary amounts are in integer CENTS (ZAR).
 * Never use floating-point arithmetic for commission calculations.
 *
 * Rules:
 *  - Standard commission: 10%
 *  - High-demand commission: 15%
 *  - Tips are excluded from commission
 *  - Cancelled / uncompleted trips do not attract completed-trip commission
 *  - The rate is locked to the trip at creation and cannot change retrospectively
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';

// ─── Types ────────────────────────────────────────────────────────────────────

export type CommissionRateType = 'STANDARD' | 'HIGH_DEMAND';

export interface CommissionResult {
  grossFareCents: number;
  commissionRatePercent: number;    // 10 or 15
  commissionRateType: CommissionRateType;
  commissionAmountCents: number;    // integer, rounded half-up
  driverNetCents: number;           // grossFareCents - commissionAmountCents
  tipsExcludedCents: number;        // always 0 at booking; tips credited separately
}

export interface CommissionRule {
  ruleId: string;
  rateType: CommissionRateType;
  ratePercent: number;               // 10 or 15 (integer)
  effectiveFrom: number;             // Unix ms
  effectiveTo: number | null;
  isActive: boolean;
  createdByUid: string;
  createdAt: number;
  notes: string;
}

// ─── Default rates (fallback when no DB rule is configured) ──────────────────

const DEFAULT_STANDARD_RATE = 10;
const DEFAULT_HIGH_DEMAND_RATE = 15;

// ─── Pure calculation (no I/O — easy to unit-test) ───────────────────────────

/**
 * Calculates commission using integer-cent arithmetic.
 * Rounding: half-up (standard commercial rounding).
 *
 * @param grossFareCents - fare in integer cents (e.g. 10230 for R102.30)
 * @param ratePercent    - commission rate as integer (10 or 15)
 * @param rateType       - 'STANDARD' | 'HIGH_DEMAND'
 * @param tipsCents      - tips amount in cents (excluded from commission base)
 */
export function calculateCommission(
  grossFareCents: number,
  ratePercent: number,
  rateType: CommissionRateType,
  tipsCents = 0
): CommissionResult {
  if (!Number.isInteger(grossFareCents) || grossFareCents < 0) {
    throw new Error(`[Commission] grossFareCents must be a non-negative integer, got ${grossFareCents}`);
  }
  if (!Number.isInteger(ratePercent) || ratePercent < 0 || ratePercent > 100) {
    throw new Error(`[Commission] ratePercent must be an integer 0-100, got ${ratePercent}`);
  }
  if (!Number.isInteger(tipsCents) || tipsCents < 0) {
    throw new Error(`[Commission] tipsCents must be a non-negative integer, got ${tipsCents}`);
  }

  // Commission base = gross fare ONLY (tips excluded)
  const commissionBase = grossFareCents - tipsCents;
  if (commissionBase < 0) {
    throw new Error(`[Commission] Commission base cannot be negative (fare=${grossFareCents}, tips=${tipsCents})`);
  }

  // Integer half-up rounding: Math.round(commissionBase * ratePercent / 100)
  // To avoid floating point: multiply first, then integer-divide
  // commissionBase * ratePercent  could be large but stays within safe integer range for any realistic fare
  const commissionAmountCents = Math.round((commissionBase * ratePercent) / 100);
  const driverNetCents = grossFareCents - commissionAmountCents;

  return {
    grossFareCents,
    commissionRatePercent: ratePercent,
    commissionRateType: rateType,
    commissionAmountCents,
    driverNetCents,
    tipsExcludedCents: tipsCents,
  };
}

/**
 * Converts a float fare (e.g. 102.30) to integer cents.
 * Uses rounding to absorb floating-point imprecision.
 */
export function fareToCents(fareFloat: number): number {
  return Math.round(fareFloat * 100);
}

/**
 * Converts integer cents back to a display float.
 * Never use the result in further calculations.
 */
export function centsToFloat(cents: number): number {
  return cents / 100;
}

// ─── Active commission rule (DB-backed) ──────────────────────────────────────

/**
 * Returns the active commission rule for the given rate type at the current time.
 * Falls back to hardcoded defaults if no rule exists.
 */
export async function getActiveCommissionRate(
  rateType: CommissionRateType,
  asOfMs?: number
): Promise<{ ratePercent: number; ruleId: string | null }> {
  const now = asOfMs ?? Date.now();
  try {
    const snap = await db
      .collection('commissionRules')
      .where('rateType', '==', rateType)
      .where('isActive', '==', true)
      .where('effectiveFrom', '<=', now)
      .orderBy('effectiveFrom', 'desc')
      .limit(1)
      .get();

    if (!snap.empty) {
      const rule = snap.docs[0].data() as CommissionRule;
      // Check effectiveTo
      if (rule.effectiveTo == null || rule.effectiveTo > now) {
        return { ratePercent: rule.ratePercent, ruleId: snap.docs[0].id };
      }
    }
  } catch {
    // DB unavailable — use defaults
  }
  const defaultRate = rateType === 'HIGH_DEMAND' ? DEFAULT_HIGH_DEMAND_RATE : DEFAULT_STANDARD_RATE;
  return { ratePercent: defaultRate, ruleId: null };
}

// ─── Admin: create/deactivate commission rules ────────────────────────────────

export async function createCommissionRule(
  adminUid: string,
  rateType: CommissionRateType,
  ratePercent: number,
  effectiveFrom: number,
  effectiveTo: number | null,
  notes: string
): Promise<string> {
  if (!Number.isInteger(ratePercent) || ratePercent < 1 || ratePercent > 50) {
    throw new Error('Commission rate must be an integer between 1 and 50.');
  }
  if (effectiveTo !== null && effectiveTo <= effectiveFrom) {
    throw new Error('effectiveTo must be after effectiveFrom.');
  }

  const ref = db.collection('commissionRules').doc();
  const rule: CommissionRule = {
    ruleId: ref.id,
    rateType,
    ratePercent,
    effectiveFrom,
    effectiveTo,
    isActive: true,
    createdByUid: adminUid,
    createdAt: Date.now(),
    notes: notes.slice(0, 500),
  };
  await ref.set(rule);

  // Audit log
  await db.collection('admin_audit_logs').add({
    action: 'CREATE_COMMISSION_RULE',
    adminUid,
    ruleId: ref.id,
    rateType,
    ratePercent,
    effectiveFrom,
    timestamp: FieldValue.serverTimestamp(),
  });

  return ref.id;
}

export async function deactivateCommissionRule(adminUid: string, ruleId: string): Promise<void> {
  await db.collection('commissionRules').doc(ruleId).update({
    isActive: false,
    deactivatedAt: Date.now(),
    deactivatedByUid: adminUid,
  });
  await db.collection('admin_audit_logs').add({
    action: 'DEACTIVATE_COMMISSION_RULE',
    adminUid,
    ruleId,
    timestamp: FieldValue.serverTimestamp(),
  });
}
