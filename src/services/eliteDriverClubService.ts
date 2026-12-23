/**
 * M36 — Elite Driver Club membership (Bronze / Silver / Gold / Platinum).
 *
 * Server-authoritative qualification from verified completed trips + quality/compliance gates.
 * Admin-configurable thresholds in `eliteDriverClubConfig/default`.
 * Never promises guaranteed trips, higher earnings, or regulatory privileges.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { scanAll } from './firestoreScan';

export type DriverClubLevel = 'NONE' | 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM';

export interface DriverClubLevelRule {
  level: Exclude<DriverClubLevel, 'NONE'>;
  minEligibleTrips: number;
  minAverageRating: number | null;
  minRatingSample: number;
  requireDocumentsCompliant: boolean;
  requireIdentityVerified: boolean;
  requireAccountInGoodStanding: boolean;
  benefits: string[];
  badgeLabel: string;
}

export interface DriverClubConfig {
  levels: DriverClubLevelRule[];
  updatedAt: number;
  updatedByUid: string | null;
  note: string;
}

export const DEFAULT_DRIVER_CLUB_CONFIG: DriverClubConfig = {
  levels: [
    {
      level: 'BRONZE',
      minEligibleTrips: 0,
      minAverageRating: null,
      minRatingSample: 0,
      requireDocumentsCompliant: true,
      requireIdentityVerified: true,
      requireAccountInGoodStanding: true,
      badgeLabel: 'Bronze Club',
      benefits: [
        'Standard driver benefits',
        'Access to eligible campaigns',
        'Driver performance dashboard',
      ],
    },
    {
      level: 'SILVER',
      minEligibleTrips: 100,
      minAverageRating: 4.2,
      minRatingSample: 10,
      requireDocumentsCompliant: true,
      requireIdentityVerified: true,
      requireAccountInGoodStanding: true,
      badgeLabel: 'Silver Club',
      benefits: [
        'Exclusive recognition badge',
        'Access to selected promotions',
        'Additional driver insights',
      ],
    },
    {
      level: 'GOLD',
      minEligibleTrips: 300,
      minAverageRating: 4.5,
      minRatingSample: 25,
      requireDocumentsCompliant: true,
      requireIdentityVerified: true,
      requireAccountInGoodStanding: true,
      badgeLabel: 'Gold Club',
      benefits: [
        'Priority access to selected support channels',
        'Exclusive campaign opportunities',
        'Special recognition',
      ],
    },
    {
      level: 'PLATINUM',
      minEligibleTrips: 700,
      minAverageRating: 4.7,
      minRatingSample: 50,
      requireDocumentsCompliant: true,
      requireIdentityVerified: true,
      requireAccountInGoodStanding: true,
      badgeLabel: 'Platinum Club',
      benefits: [
        'Premium recognition',
        'Priority support eligibility',
        'Exclusive partner benefits where available',
        'Special membership rewards when Admin activates them',
      ],
    },
  ],
  updatedAt: 0,
  updatedByUid: null,
  note:
    'Membership is recognition only. It does not guarantee trips, higher earnings, bookings, or regulatory privileges.',
};

const CONFIG_DOC = db.collection('eliteDriverClubConfig').doc('default');
const MEMBERSHIP_COL = 'eliteDriverClubMemberships';
const HISTORY_COL = 'eliteDriverClubHistory';

export async function getDriverClubConfig(): Promise<DriverClubConfig> {
  const snap = await CONFIG_DOC.get();
  if (!snap.exists) return DEFAULT_DRIVER_CLUB_CONFIG;
  const data = snap.data() || {};
  const levels = Array.isArray(data.levels) && data.levels.length >= 4
    ? (data.levels as DriverClubLevelRule[])
    : DEFAULT_DRIVER_CLUB_CONFIG.levels;
  return {
    levels,
    updatedAt: Number(data.updatedAt || 0),
    updatedByUid: data.updatedByUid ? String(data.updatedByUid) : null,
    note: String(data.note || DEFAULT_DRIVER_CLUB_CONFIG.note),
  };
}

export async function adminUpdateDriverClubConfig(
  adminUid: string,
  patch: Partial<DriverClubConfig>
): Promise<DriverClubConfig> {
  const current = await getDriverClubConfig();
  const next: DriverClubConfig = {
    levels: Array.isArray(patch.levels) && patch.levels.length >= 4 ? patch.levels : current.levels,
    updatedAt: Date.now(),
    updatedByUid: adminUid,
    note: typeof patch.note === 'string' ? patch.note.slice(0, 500) : current.note,
  };
  // Enforce non-decreasing trip thresholds and no auto cash promises in benefits text checks later.
  const ordered = ['BRONZE', 'SILVER', 'GOLD', 'PLATINUM'] as const;
  for (let i = 1; i < ordered.length; i++) {
    const prev = next.levels.find((l) => l.level === ordered[i - 1]);
    const cur = next.levels.find((l) => l.level === ordered[i]);
    if (prev && cur && cur.minEligibleTrips < prev.minEligibleTrips) {
      throw Object.assign(new Error('Higher club levels must require at least as many trips as lower levels.'), {
        status: 400,
        code: 'CLUB_THRESHOLD_ORDER',
      });
    }
  }
  await CONFIG_DOC.set(next, { merge: true });
  await db.collection('admin_audit_logs').add({
    action: 'DRIVER_CLUB_CONFIG_UPDATE',
    adminUid,
    createdAt: Date.now(),
    levels: next.levels.map((l) => ({ level: l.level, minEligibleTrips: l.minEligibleTrips })),
  });
  return next;
}

export function evaluateDriverClubLevel(params: {
  eligibleTrips: number;
  averageRating: number | null;
  ratingSample: number;
  documentsCompliant: boolean;
  identityVerified: boolean;
  accountInGoodStanding: boolean;
  config?: DriverClubConfig;
}): {
  level: DriverClubLevel;
  rule: DriverClubLevelRule | null;
  next: DriverClubLevelRule | null;
  blockers: string[];
  progressToNext: { tripsDone: number; tripsRequired: number; tripsRemaining: number } | null;
} {
  const cfg = params.config ?? DEFAULT_DRIVER_CLUB_CONFIG;
  const blockers: string[] = [];
  const meetsQuality = (rule: DriverClubLevelRule): boolean => {
    if (params.eligibleTrips < rule.minEligibleTrips) return false;
    if (rule.requireDocumentsCompliant && !params.documentsCompliant) {
      blockers.push('Documents must be compliant');
      return false;
    }
    if (rule.requireIdentityVerified && !params.identityVerified) {
      blockers.push('Identity verification required');
      return false;
    }
    if (rule.requireAccountInGoodStanding && !params.accountInGoodStanding) {
      blockers.push('Account must be in good standing');
      return false;
    }
    if (rule.minAverageRating != null) {
      if (params.ratingSample < rule.minRatingSample) {
        blockers.push(`Need ≥${rule.minRatingSample} ratings for ${rule.level}`);
        return false;
      }
      if (params.averageRating == null || params.averageRating < rule.minAverageRating) {
        blockers.push(`Need rating ≥${rule.minAverageRating} for ${rule.level}`);
        return false;
      }
    }
    return true;
  };

  // Clear blockers that only apply to failed higher tiers — recompute cleanly.
  const cleanBlockers: string[] = [];
  let level: DriverClubLevel = 'NONE';
  let rule: DriverClubLevelRule | null = null;
  for (const candidate of [...cfg.levels].reverse()) {
    const local: string[] = [];
    const ok = (() => {
      if (params.eligibleTrips < candidate.minEligibleTrips) return false;
      if (candidate.requireDocumentsCompliant && !params.documentsCompliant) {
        local.push('Documents must be compliant');
        return false;
      }
      if (candidate.requireIdentityVerified && !params.identityVerified) {
        local.push('Identity verification required');
        return false;
      }
      if (candidate.requireAccountInGoodStanding && !params.accountInGoodStanding) {
        local.push('Account must be in good standing');
        return false;
      }
      if (candidate.minAverageRating != null) {
        if (params.ratingSample < candidate.minRatingSample) {
          local.push(`Need ≥${candidate.minRatingSample} ratings for ${candidate.level}`);
          return false;
        }
        if (params.averageRating == null || params.averageRating < candidate.minAverageRating) {
          local.push(`Need rating ≥${candidate.minAverageRating} for ${candidate.level}`);
          return false;
        }
      }
      return true;
    })();
    if (ok) {
      level = candidate.level;
      rule = candidate;
      break;
    }
    if (local.length && !cleanBlockers.length) cleanBlockers.push(...local);
  }

  // Bronze with 0 trips still requires compliance when configured.
  if (level === 'NONE') {
    const bronze = cfg.levels.find((l) => l.level === 'BRONZE');
    if (bronze && meetsQuality(bronze)) {
      level = 'BRONZE';
      rule = bronze;
    }
  }

  const order = ['BRONZE', 'SILVER', 'GOLD', 'PLATINUM'] as const;
  const idx = level === 'NONE' ? -1 : order.indexOf(level);
  const next = idx < 0 ? cfg.levels[0] : cfg.levels[idx + 1] || null;
  const progressToNext = next
    ? {
        tripsDone: params.eligibleTrips,
        tripsRequired: next.minEligibleTrips,
        tripsRemaining: Math.max(0, next.minEligibleTrips - params.eligibleTrips),
      }
    : null;

  return {
    level,
    rule,
    next,
    blockers: level === 'NONE' || (next && params.eligibleTrips >= (next?.minEligibleTrips || 0))
      ? cleanBlockers
      : [],
    progressToNext,
  };
}

async function loadDriverClubSignals(driverUid: string) {
  const userSnap = await db.collection('users').doc(driverUid).get();
  const user = userSnap.data() || {};
  const { getPerformanceFromOfferHistory } = await import('./driverPortalIntegrity');
  const perf = await getPerformanceFromOfferHistory(driverUid);
  const eligibleTrips = Number(perf.completedTrips || 0);
  const averageRating = perf.averageRating ?? null;
  const ratingSample = Number(perf.ratingSampleSize || 0);
  const verification = String(user.verificationStatus || '').toUpperCase();
  const identityVerified = verification === 'APPROVED' || user.identityVerified === true;
  const documentsCompliant =
    user.documentsCompliant !== false &&
    String(user.documentComplianceStatus || 'COMPLIANT').toUpperCase() !== 'NON_COMPLIANT';
  const accountInGoodStanding =
    user.accountSuspended !== true &&
    String(user.accountStatus || 'ACTIVE').toUpperCase() !== 'SUSPENDED';
  return {
    eligibleTrips,
    averageRating,
    ratingSample,
    documentsCompliant,
    identityVerified,
    accountInGoodStanding,
    onboardingComplete: identityVerified && documentsCompliant,
  };
}

export async function getDriverClubMembership(driverUid: string) {
  const config = await getDriverClubConfig();
  const signals = await loadDriverClubSignals(driverUid);
  const evaluation = evaluateDriverClubLevel({ ...signals, config });

  const membershipRef = db.collection(MEMBERSHIP_COL).doc(driverUid);
  const prevSnap = await membershipRef.get();
  const prevLevel = prevSnap.exists ? String(prevSnap.data()?.level || 'NONE') : 'NONE';
  const now = Date.now();

  if (prevLevel !== evaluation.level) {
    await membershipRef.set(
      {
        driverUid,
        level: evaluation.level,
        badgeLabel: evaluation.rule?.badgeLabel || null,
        eligibleTrips: signals.eligibleTrips,
        averageRating: signals.averageRating,
        updatedAt: now,
        createdAt: prevSnap.exists ? prevSnap.data()?.createdAt || now : now,
      },
      { merge: true }
    );
    await db.collection(HISTORY_COL).add({
      driverUid,
      fromLevel: prevLevel,
      toLevel: evaluation.level,
      eligibleTrips: signals.eligibleTrips,
      createdAt: now,
      serverTimestamp: FieldValue.serverTimestamp(),
    });
  }

  const historySnap = await db
    .collection(HISTORY_COL)
    .where('driverUid', '==', driverUid)
    .limit(20)
    .get()
    .catch(() => null);
  const history = (historySnap?.docs || [])
    .map((d) => d.data())
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 10);

  const lockedBenefits = (evaluation.next?.benefits || []).map((b) => ({
    benefit: b,
    unlocksAt: evaluation.next?.level,
  }));

  return {
    currentLevel: evaluation.level,
    badgeLabel: evaluation.rule?.badgeLabel || 'Not yet enrolled',
    benefits: evaluation.rule?.benefits || [],
    lockedBenefits,
    progress: evaluation.progressToNext,
    nextLevel: evaluation.next
      ? {
          level: evaluation.next.level,
          minEligibleTrips: evaluation.next.minEligibleTrips,
          minAverageRating: evaluation.next.minAverageRating,
          requirements: [
            `${evaluation.next.minEligibleTrips} eligible completed trips`,
            evaluation.next.minAverageRating != null
              ? `Rating ≥ ${evaluation.next.minAverageRating} (sample ≥ ${evaluation.next.minRatingSample})`
              : null,
            evaluation.next.requireDocumentsCompliant ? 'Documents compliant' : null,
            evaluation.next.requireIdentityVerified ? 'Identity verified' : null,
            evaluation.next.requireAccountInGoodStanding ? 'Account in good standing' : null,
          ].filter(Boolean),
        }
      : null,
    signals: {
      eligibleTrips: signals.eligibleTrips,
      averageRating: signals.averageRating,
      ratingSample: signals.ratingSample,
      documentsCompliant: signals.documentsCompliant,
      identityVerified: signals.identityVerified,
      accountInGoodStanding: signals.accountInGoodStanding,
      onboardingComplete: signals.onboardingComplete,
    },
    blockers: evaluation.blockers,
    history,
    configNote: config.note,
    terms:
      'Elite Driver Club is a recognition programme. Benefits are only those Elite Go can deliver. No guaranteed trips, earnings, or regulatory privileges.',
    generatedAt: now,
  };
}

export async function adminDriverClubDistribution() {
  // Every membership document is counted (streamed in pages); the old version counted only the first 200 documents.
  const counts: Record<string, number> = { NONE: 0, BRONZE: 0, SILVER: 0, GOLD: 0, PLATINUM: 0 };
  const total = await scanAll(
    db.collection(MEMBERSHIP_COL),
    (d) => {
      const level = String(d.data().level || 'NONE');
      counts[level] = (counts[level] || 0) + 1;
    },
    { label: 'driver-club-distribution', ceiling: 200_000 }
  );
  return {
    counts,
    sampled: total,
    complete: true,
    note: 'Counted over every membership document that exists. Drivers with no membership document are not included.',
  };
}
