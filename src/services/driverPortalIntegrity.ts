/**
 * Driver Portal integrity: campaign progress, referral eligibility,
 * durable offer history, document review (never auto-approves drivers).
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db, admin } from '../config/firebase';
import { collectAll, countOf, ScanCeilingExceeded } from './firestoreScan';

export const OFFER_OUTCOMES = [
  'OFFERED',
  'ACCEPTED',
  'RESERVED',
  'DECLINED',
  'EXPIRED',
  'CANCELLED',
  'CANCELLED_REMATCH',
  'MISSED',
] as const;
export type OfferOutcome = (typeof OFFER_OUTCOMES)[number];

export const PERFORMANCE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MIN_FAIR_OFFERS_FOR_ACCEPTANCE_RATE = 5;

/** Peak hour heuristic (Africa/Johannesburg wall clock): weekday 06–09 or 16–19 */
export function isPeakHourJozi(ts: number): boolean {
  const offset = 2 * 60 * 60 * 1000;
  const d = new Date(ts + offset);
  const day = d.getUTCDay(); // 0 Sun … 6 Sat
  if (day === 0 || day === 6) return false;
  const hour = d.getUTCHours();
  return (hour >= 6 && hour < 9) || (hour >= 16 && hour < 19);
}

export function isWeekendJozi(ts: number): boolean {
  const offset = 2 * 60 * 60 * 1000;
  const day = new Date(ts + offset).getUTCDay();
  return day === 0 || day === 6;
}

export function campaignContributionId(campaignId: string, tripId: string): string {
  return crypto.createHash('sha256').update(`${campaignId}:${tripId}`).digest('hex').slice(0, 28);
}

export function offerEventId(driverUid: string, tripId: string): string {
  return crypto.createHash('sha256').update(`offer:${driverUid}:${tripId}`).digest('hex').slice(0, 28);
}

export function isCampaignEligibleForTrip(
  campaign: {
    campaignType?: string;
    startsAt?: number;
    endsAt?: number | null;
    isActive?: boolean;
  },
  completedAt: number
): { eligible: boolean; reason: string } {
  if (campaign.isActive === false) return { eligible: false, reason: 'Campaign inactive' };
  if ((campaign.startsAt ?? 0) > completedAt) return { eligible: false, reason: 'Before campaign start' };
  if (campaign.endsAt != null && campaign.endsAt < completedAt) {
    return { eligible: false, reason: 'After campaign end' };
  }
  const type = campaign.campaignType ?? 'GENERAL';
  if (type === 'PEAK_HOUR' && !isPeakHourJozi(completedAt)) {
    return { eligible: false, reason: 'Not a peak-hour completion' };
  }
  if (type === 'WEEKEND' && !isWeekendJozi(completedAt)) {
    return { eligible: false, reason: 'Not a weekend completion' };
  }
  // MILESTONE / GENERAL: any completed trip in window
  return { eligible: true, reason: 'Eligible' };
}

/**
 * Idempotent: one contribution doc per (campaign, trip). Safe under retries.
 * Never pays rewards — only advances progress counters / COMPLETED_AWAITING_REWARD.
 */
export async function recordCampaignProgressOnTripCompletion(params: {
  driverUid: string;
  tripId: string;
  completedAt: number;
}): Promise<{
  processed: Array<{ campaignId: string; status: string; completedCount: number }>;
  skipped: Array<{ campaignId: string; reason: string }>;
}> {
  const { driverUid, tripId, completedAt } = params;
  const campaignsSnap = await (async () => ({ docs: await collectAll(db.collection('driverCampaigns').where('isActive', '==', true), { label: 'active-campaigns', ceiling: 5_000 }) }))();
  const processed: Array<{ campaignId: string; status: string; completedCount: number }> = [];
  const skipped: Array<{ campaignId: string; reason: string }> = [];

  for (const doc of campaignsSnap.docs) {
    const campaign = doc.data();
    const campaignId = campaign.campaignId || doc.id;
    const eligibility = isCampaignEligibleForTrip(campaign, completedAt);
    if (!eligibility.eligible) {
      skipped.push({ campaignId, reason: eligibility.reason });
      continue;
    }

    const contribId = campaignContributionId(campaignId, tripId);
    const contribRef = db
      .collection('users')
      .doc(driverUid)
      .collection('campaignContributions')
      .doc(contribId);
    const progressRef = db.collection('users').doc(driverUid).collection('campaignProgress').doc(campaignId);

    const result = await db.runTransaction(async (tx) => {
      const existing = await tx.get(contribRef);
      if (existing.exists) {
        return { status: 'DUPLICATE', completedCount: existing.data()?.completedCountSnapshot ?? 0 };
      }

      const progressSnap = await tx.get(progressRef);
      const prev = progressSnap.exists ? progressSnap.data()! : { completedCount: 0, status: 'ELIGIBLE' };
      const nextCount = (prev.completedCount ?? 0) + 1;
      const target = Math.max(1, Math.floor(campaign.targetTripCount || 1));
      const nextStatus =
        nextCount >= target ? 'COMPLETED_AWAITING_REWARD' : (prev.status ?? 'ELIGIBLE');

      tx.set(contribRef, {
        contributionId: contribId,
        campaignId,
        tripId,
        driverUid,
        completedAt,
        rewardCents: campaign.rewardCents ?? 0,
        targetTripCount: target,
        createdAt: Date.now(),
        completedCountSnapshot: nextCount,
      });
      tx.set(
        progressRef,
        {
          campaignId,
          completedCount: nextCount,
          status: nextStatus,
          targetTripCount: target,
          rewardCents: campaign.rewardCents ?? 0,
          rewardStatus: 'NOT_PAID',
          updatedAt: Date.now(),
          note: 'Rewards are never paid automatically — admin authorisation required.',
        },
        { merge: true }
      );
      return { status: nextStatus, completedCount: nextCount };
    });

    processed.push({
      campaignId,
      status: result.status,
      completedCount: result.completedCount,
    });
  }

  return { processed, skipped };
}

// ─── Referrals ────────────────────────────────────────────────────────────────

export type ReferralLifecycleStatus =
  | 'INVITED'
  | 'REGISTERED'
  | 'VERIFIED'
  | 'ELIGIBLE'
  | 'REWARDED';

/**
 * Advance referral attribution through REGISTERED → VERIFIED → ELIGIBLE.
 * Never sets REWARDED — that requires authorisedAdminMarkReferralRewarded.
 */
export async function evaluateReferralEligibility(referredUid: string): Promise<{
  attributionId: string | null;
  status: string;
  rewardStatus: string;
  message: string;
}> {
  const snap = await db
    .collection('referralAttributions')
    .where('referredUid', '==', referredUid)
    .limit(1)
    .get();
  if (snap.empty) {
    return {
      attributionId: null,
      status: 'NONE',
      rewardStatus: 'N_A',
      message: 'No referral attribution for this user.',
    };
  }

  const attrRef = snap.docs[0].ref;
  const attr = snap.docs[0].data();
  if (attr.rewardStatus === 'REWARDED' || attr.status === 'REWARDED') {
    return {
      attributionId: attr.attributionId,
      status: 'REWARDED',
      rewardStatus: 'REWARDED',
      message: 'Already rewarded by authorised process.',
    };
  }

  const userSnap = await db.collection('users').doc(referredUid).get();
  const user = userSnap.data() ?? {};
  const verified =
    user.verificationStatus === 'APPROVED' &&
    (user.role === 'DRIVER' || attr.role === 'DRIVER');

  const completedCount = await countOf(
    db.collection('trips').where('driverUid', '==', referredUid).where('status', '==', 'COMPLETED')
  );

  const rulesSnap = await db.collection('referralRewardRules').where('isActive', '==', true).limit(5).get();
  const rule = rulesSnap.empty ? null : rulesSnap.docs[0].data();

  let nextStatus: ReferralLifecycleStatus = 'REGISTERED';
  if (verified) nextStatus = 'VERIFIED';

  let rewardStatus = 'PENDING_ELIGIBILITY';
  if (rule) {
    const needVerified = rule.requireVerifiedDriver !== false;
    const needTrips = Math.max(0, Math.floor(rule.requireCompletedTrips ?? 0));
    const okVerified = !needVerified || verified;
    const okTrips = completedCount >= needTrips;
    if (okVerified && okTrips) {
      nextStatus = 'ELIGIBLE';
      rewardStatus = 'ELIGIBLE_AWAITING_PAYOUT';
    }
  }

  await attrRef.set(
    {
      status: nextStatus,
      rewardStatus,
      referredCompletedTrips: completedCount,
      referredVerified: !!verified,
      eligibilityEvaluatedAt: Date.now(),
      // Explicit: never auto-pay
      autoPayoutDisabled: true,
    },
    { merge: true }
  );

  return {
    attributionId: attr.attributionId,
    status: nextStatus,
    rewardStatus,
    message:
      nextStatus === 'ELIGIBLE'
        ? 'Eligible under active rule. Payout requires separate authorised admin action.'
        : 'Eligibility updated. Automatic payouts remain disabled.',
  };
}

/** Authorised reward mark only — does not move money. */
export async function authorisedAdminMarkReferralRewarded(params: {
  adminUid: string;
  attributionId: string;
  providerReference: string;
}): Promise<{ ok: boolean; message: string }> {
  if (!params.providerReference?.trim()) {
    throw new Error('providerReference required — never mark rewarded without settlement reference.');
  }
  const ref = db.collection('referralAttributions').doc(params.attributionId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Attribution not found.');
  const data = snap.data()!;
  if (data.rewardStatus === 'REWARDED') {
    return { ok: true, message: 'Already marked rewarded (idempotent).' };
  }
  if (data.rewardStatus !== 'ELIGIBLE_AWAITING_PAYOUT' && data.status !== 'ELIGIBLE') {
    throw new Error('Attribution is not eligible for reward.');
  }
  await ref.set(
    {
      status: 'REWARDED',
      rewardStatus: 'REWARDED',
      rewardedAt: Date.now(),
      rewardedByAdminUid: params.adminUid,
      providerReference: params.providerReference.trim().slice(0, 120),
    },
    { merge: true }
  );
  await db.collection('driverReferrals').doc(data.referrerUid).set(
    { rewardedCount: FieldValue.increment(1) },
    { merge: true }
  );
  await db.collection('admin_audit_logs').add({
    action: 'MARK_REFERRAL_REWARDED',
    adminUid: params.adminUid,
    attributionId: params.attributionId,
    providerReference: params.providerReference,
    timestamp: FieldValue.serverTimestamp(),
  });
  return { ok: true, message: 'Marked rewarded with provider reference. No automatic transfer executed.' };
}

// ─── Offer history ────────────────────────────────────────────────────────────

export async function upsertOfferEvent(params: {
  driverUid: string;
  tripId: string;
  outcome: OfferOutcome;
  fairOpportunity?: boolean;
  meta?: Record<string, unknown>;
  /** When true, EXPIRED → OFFERED is allowed (Ride Now re-offer after TTL). */
  reopenFromExpired?: boolean;
  /** Extra history rows written before the primary outcome (e.g. EXPIRED then OFFERED). */
  prependHistory?: Array<{ outcome: OfferOutcome; at: number }>;
}): Promise<void> {
  const id = offerEventId(params.driverUid, params.tripId);
  const ref = db.collection('driverOfferEvents').doc(id);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      const history = [
        ...(params.prependHistory ?? []),
        { outcome: params.outcome, at: now },
      ].slice(-20);
      tx.set(ref, {
        offerEventId: id,
        driverUid: params.driverUid,
        tripId: params.tripId,
        outcome: params.outcome,
        fairOpportunity: params.fairOpportunity !== false,
        firstSeenAt: now,
        updatedAt: now,
        history,
        ...(params.meta ?? {}),
      });
      return;
    }
    const data = snap.data()!;
    // Terminal decisions that must never reopen as a live offer.
    const terminalNoReopen = ['ACCEPTED', 'DECLINED', 'CANCELLED', 'MISSED'];
    if (terminalNoReopen.includes(data.outcome) && params.outcome === 'OFFERED') {
      tx.update(ref, { updatedAt: now, lastPolledAt: now });
      return;
    }
    // EXPIRED → OFFERED only when explicitly re-offering a still-open REQUESTED trip.
    if (data.outcome === 'EXPIRED' && params.outcome === 'OFFERED' && !params.reopenFromExpired) {
      tx.update(ref, { updatedAt: now, lastPolledAt: now });
      return;
    }
    if (data.outcome === 'ACCEPTED' && params.outcome !== 'ACCEPTED') {
      tx.update(ref, { updatedAt: now });
      return;
    }
    const history = Array.isArray(data.history) ? data.history.slice() : [];
    for (const row of params.prependHistory ?? []) {
      history.push(row);
    }
    history.push({ outcome: params.outcome, at: now });
    tx.update(ref, {
      outcome: params.outcome,
      fairOpportunity:
        params.fairOpportunity === false ? false : data.fairOpportunity !== false,
      updatedAt: now,
      history: history.slice(-20),
      ...(params.meta ?? {}),
    });
  });
}

/**
 * Per-driver Ride Now offer window.
 * Sized above the Android 8s offers poll so a driver can receive, see and accept.
 * Never extends past the trip's own expiresAt.
 */
export const DRIVER_OFFER_TTL_MS = 90 * 1000;

/** Hard cap on re-offer rounds for one driver+trip while REQUESTED (anti-loop). */
export const MAX_OFFER_ROUNDS_PER_TRIP = 8;

export type DriverOfferWindowDecision =
  | {
      action: 'ACTIVE';
      offerExpiresAt: number;
      offerRound: number;
      active: true;
      fairOpportunity: true;
    }
  | {
      action: 'REOFFER';
      offerExpiresAt: number;
      offerRound: number;
      active: true;
      fairOpportunity: true;
      previousOfferExpiresAt: number;
      /** Prior window counted as fair only when the driver had a real TTL to act. */
      priorWindowFair: boolean;
    }
  | {
      action: 'INACTIVE';
      offerExpiresAt: number;
      offerRound: number;
      active: false;
      fairOpportunity: boolean;
      reason: 'TRIP_EXPIRED' | 'MAX_ROUNDS' | 'NO_TIME_LEFT' | 'TERMINAL_OUTCOME';
    };

/**
 * Pure offer-window resolver (unit-tested). Callers persist via recordOffersShown.
 */
export function resolveDriverOfferWindow(input: {
  now: number;
  tripExpiresAt: number | null;
  existing?: {
    outcome?: string | null;
    offerExpiresAt?: number | null;
    offerRound?: number | null;
  } | null;
  ttlMs?: number;
  maxRounds?: number;
}): DriverOfferWindowDecision {
  const now = input.now;
  const ttlMs = input.ttlMs ?? DRIVER_OFFER_TTL_MS;
  const maxRounds = input.maxRounds ?? MAX_OFFER_ROUNDS_PER_TRIP;
  const tripExpiresAt = input.tripExpiresAt;
  const cap = (ts: number) =>
    tripExpiresAt != null && Number.isFinite(tripExpiresAt) ? Math.min(ts, tripExpiresAt) : ts;

  if (tripExpiresAt != null && now >= tripExpiresAt) {
    return {
      action: 'INACTIVE',
      offerExpiresAt: tripExpiresAt,
      offerRound: Math.max(1, Number(input.existing?.offerRound) || 1),
      active: false,
      fairOpportunity: false,
      reason: 'TRIP_EXPIRED',
    };
  }

  const outcome = String(input.existing?.outcome || '');
  if (['ACCEPTED', 'DECLINED', 'CANCELLED', 'MISSED'].includes(outcome)) {
    return {
      action: 'INACTIVE',
      offerExpiresAt:
        typeof input.existing?.offerExpiresAt === 'number' ? input.existing.offerExpiresAt : now,
      offerRound: Math.max(1, Number(input.existing?.offerRound) || 1),
      active: false,
      fairOpportunity: true,
      reason: 'TERMINAL_OUTCOME',
    };
  }

  const existingExpiry =
    typeof input.existing?.offerExpiresAt === 'number' ? input.existing.offerExpiresAt : null;
  const offerRound = Math.max(1, Number(input.existing?.offerRound) || 1);

  if (existingExpiry != null && now < existingExpiry) {
    return {
      action: 'ACTIVE',
      offerExpiresAt: existingExpiry,
      offerRound,
      active: true,
      fairOpportunity: true,
    };
  }

  // No prior window → first offer.
  if (existingExpiry == null) {
    const offerExpiresAt = cap(now + ttlMs);
    if (offerExpiresAt <= now) {
      return {
        action: 'INACTIVE',
        offerExpiresAt,
        offerRound: 1,
        active: false,
        fairOpportunity: false,
        reason: 'NO_TIME_LEFT',
      };
    }
    return {
      action: 'ACTIVE',
      offerExpiresAt,
      offerRound: 1,
      active: true,
      fairOpportunity: true,
    };
  }

  // Prior window ended after a granted future expiry → driver had a real chance (fair).
  // Instant/never-delivered cases are handled above via TRIP_EXPIRED / NO_TIME_LEFT (unfair).
  const priorFair = true;

  if (offerRound >= maxRounds) {
    return {
      action: 'INACTIVE',
      offerExpiresAt: existingExpiry,
      offerRound,
      active: false,
      fairOpportunity: priorFair,
      reason: 'MAX_ROUNDS',
    };
  }

  const nextExpiry = cap(now + ttlMs);
  if (nextExpiry <= now) {
    return {
      action: 'INACTIVE',
      offerExpiresAt: existingExpiry,
      offerRound,
      active: false,
      fairOpportunity: priorFair,
      reason: 'NO_TIME_LEFT',
    };
  }

  return {
    action: 'REOFFER',
    offerExpiresAt: nextExpiry,
    offerRound: offerRound + 1,
    active: true,
    fairOpportunity: true,
    previousOfferExpiresAt: existingExpiry,
    priorWindowFair: priorFair,
  };
}

export async function recordOffersShown(
  driverUid: string,
  offers: Array<{ tripId: string; expiresAt: number | null; offerExpiresAt?: number | null }>
): Promise<Array<{ tripId: string; offerExpiresAt: number; active: boolean }>> {
  const now = Date.now();
  const results: Array<{ tripId: string; offerExpiresAt: number; active: boolean }> = [];
  await Promise.all(
    offers.map(async (o) => {
      const id = offerEventId(driverUid, o.tripId);
      const ref = db.collection('driverOfferEvents').doc(id);
      const snap = await ref.get();
      const existing = snap.exists
        ? {
            outcome: snap.data()?.outcome as string | undefined,
            offerExpiresAt:
              typeof snap.data()?.offerExpiresAt === 'number'
                ? (snap.data()!.offerExpiresAt as number)
                : typeof o.offerExpiresAt === 'number'
                  ? o.offerExpiresAt
                  : null,
            offerRound:
              typeof snap.data()?.offerRound === 'number' ? (snap.data()!.offerRound as number) : 1,
          }
        : o.offerExpiresAt != null
          ? { outcome: 'OFFERED', offerExpiresAt: o.offerExpiresAt, offerRound: 1 }
          : null;

      const decision = resolveDriverOfferWindow({
        now,
        tripExpiresAt: o.expiresAt,
        existing,
      });

      if (decision.action === 'ACTIVE') {
        await upsertOfferEvent({
          driverUid,
          tripId: o.tripId,
          outcome: 'OFFERED',
          fairOpportunity: true,
          meta: {
            offerExpiresAt: decision.offerExpiresAt,
            offerRound: decision.offerRound,
          },
        });
        results.push({
          tripId: o.tripId,
          offerExpiresAt: decision.offerExpiresAt,
          active: true,
        });
        return;
      }

      if (decision.action === 'REOFFER') {
        await upsertOfferEvent({
          driverUid,
          tripId: o.tripId,
          outcome: 'OFFERED',
          fairOpportunity: true,
          reopenFromExpired: true,
          prependHistory: [
            {
              outcome: 'EXPIRED',
              at: now,
            },
          ],
          meta: {
            offerExpiresAt: decision.offerExpiresAt,
            offerRound: decision.offerRound,
            priorOfferExpiresAt: decision.previousOfferExpiresAt,
            priorWindowFair: decision.priorWindowFair,
            reofferedAt: now,
          },
        });
        // Persist fairOpportunity for the expired segment without blocking reopen:
        // history already contains EXPIRED; acceptance-rate uses event.fairOpportunity on the row.
        // Keep document fairOpportunity true for the live OFFERED round.
        results.push({
          tripId: o.tripId,
          offerExpiresAt: decision.offerExpiresAt,
          active: true,
        });
        return;
      }

      // INACTIVE — trip dead, max rounds, no time, or terminal driver decision
      if (decision.reason !== 'TERMINAL_OUTCOME') {
        await upsertOfferEvent({
          driverUid,
          tripId: o.tripId,
          outcome: 'EXPIRED',
          fairOpportunity: decision.fairOpportunity,
          meta: {
            offerExpiresAt: decision.offerExpiresAt,
            offerRound: decision.offerRound,
            inactiveReason: decision.reason,
          },
        });
      }
      results.push({
        tripId: o.tripId,
        offerExpiresAt: decision.offerExpiresAt,
        active: false,
      });
    })
  );
  return results;
}

export function computeAcceptanceRateFromOffers(
  events: Array<{ outcome: string; fairOpportunity?: boolean; updatedAt?: number; firstSeenAt?: number }>,
  now = Date.now(),
  windowMs = PERFORMANCE_WINDOW_MS
): {
  acceptanceRatePercent: number | null;
  fairOfferCount: number;
  acceptedCount: number;
  declinedCount: number;
  expiredCount: number;
  cancelledCount: number;
  missedCount: number;
  insufficientData: boolean;
  windowDays: number;
  methodology: string;
} {
  const cutoff = now - windowMs;
  const inWindow = events.filter((e) => (e.updatedAt ?? e.firstSeenAt ?? 0) >= cutoff);
  const fair = inWindow.filter((e) => e.fairOpportunity !== false);
  // Exclude offers driver never had a fair chance (e.g. already expired when shown)
  const countable = fair.filter((e) =>
    ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'MISSED', 'OFFERED'].includes(e.outcome)
  );
  const accepted = countable.filter((e) => e.outcome === 'ACCEPTED').length;
  const declined = countable.filter((e) => e.outcome === 'DECLINED').length;
  const expired = countable.filter((e) => e.outcome === 'EXPIRED').length;
  const cancelled = countable.filter((e) => e.outcome === 'CANCELLED').length;
  const missed = countable.filter((e) => e.outcome === 'MISSED').length;
  // Denominator: decisions the driver could make + timed-out fair offers (not still-open OFFERED)
  const decided = countable.filter((e) => e.outcome !== 'OFFERED');
  const insufficientData = decided.length < MIN_FAIR_OFFERS_FOR_ACCEPTANCE_RATE;
  const acceptanceRatePercent = insufficientData
    ? null
    : Math.round((accepted / Math.max(decided.length, 1)) * 1000) / 10;

  return {
    acceptanceRatePercent,
    fairOfferCount: fair.length,
    acceptedCount: accepted,
    declinedCount: declined,
    expiredCount: expired,
    cancelledCount: cancelled,
    missedCount: missed,
    insufficientData,
    windowDays: Math.round(windowMs / 86400000),
    methodology: `Acceptance = accepted / fair offers with a terminal outcome in the last ${Math.round(
      windowMs / 86400000
    )} days. Excludes unfair (already-expired) offers and still-open OFFERED rows. Requires ≥${MIN_FAIR_OFFERS_FOR_ACCEPTANCE_RATE} decided fair offers.`,
  };
}

export async function getPerformanceFromOfferHistory(driverUid: string) {
  const since = Date.now() - PERFORMANCE_WINDOW_MS;
  // Every offer of the window (was: any 500, so a busy driver's acceptance rate was computed on an arbitrary subset).
  const offerSnap = {
    docs: await collectAll(db.collection('driverOfferEvents').where('driverUid', '==', driverUid).where('updatedAt', '>=', since), {
      label: 'driver-offer-events-window',
      ceiling: 20_000,
    }).catch(async (err) => {
      if (err instanceof ScanCeilingExceeded) throw err;
      // Fallback without the composite index: the driver's offers, filtered to the window in memory.
      const all = await collectAll(db.collection('driverOfferEvents').where('driverUid', '==', driverUid), {
        label: 'driver-offer-events-noindex',
        ceiling: 20_000,
      });
      return all.filter((d) => (d.data().updatedAt ?? 0) >= since);
    }),
  };

  const events = offerSnap.docs.map((d) => d.data() as any);
  const acceptance = computeAcceptanceRateFromOffers(events);

  // EVERY trip of the driver (was: any 200 of any status, so completed-trip counts used for Bronze/Silver/Gold were wrong
  // for anyone with more than 200 trips). Only the fields used below are downloaded.
  const tripsSnap = {
    docs: await collectAll(
      db
        .collection('trips')
        .where('driverUid', '==', driverUid)
        .select('driverUid', 'status', 'cancelledBy', 'passengerRating', 'acceptedAt', 'arrivedAt'),
      { label: 'driver-performance-trips', ceiling: 50_000 }
    ),
  };
  let completed = 0;
  let cancelledByDriver = 0;
  let ratingSum = 0;
  let ratingCount = 0;
  let onTimeArrivals = 0;
  let arrivalSamples = 0;
  let acceptedAssignments = 0;

  for (const doc of tripsSnap.docs) {
    const t = doc.data();
    if (t.status === 'COMPLETED') completed++;
    if (t.status === 'CANCELLED' && t.cancelledBy === 'DRIVER') cancelledByDriver++;
    if (['ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(t.status)) {
      acceptedAssignments++;
    }
    if (typeof t.passengerRating === 'number') {
      ratingSum += t.passengerRating;
      ratingCount++;
    }
    if (typeof t.acceptedAt === 'number' && typeof t.arrivedAt === 'number') {
      arrivalSamples++;
      if (t.arrivedAt - t.acceptedAt <= 15 * 60 * 1000) onTimeArrivals++;
    }
  }

  const cancellationRatePercent =
    acceptedAssignments > 0
      ? Math.round((cancelledByDriver / acceptedAssignments) * 1000) / 10
      : null;

  return {
    completedTrips: completed,
    cancelledByDriver,
    acceptanceRatePercent: acceptance.acceptanceRatePercent,
    cancellationRatePercent,
    averageRating: ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 10) / 10 : null,
    ratingSampleSize: ratingCount,
    punctualityRatePercent:
      arrivalSamples > 0 ? Math.round((onTimeArrivals / arrivalSamples) * 1000) / 10 : null,
    punctualitySampleSize: arrivalSamples,
    offerStats: {
      windowDays: acceptance.windowDays,
      fairOfferCount: acceptance.fairOfferCount,
      acceptedCount: acceptance.acceptedCount,
      declinedCount: acceptance.declinedCount,
      expiredCount: acceptance.expiredCount,
      cancelledCount: acceptance.cancelledCount,
      missedCount: acceptance.missedCount,
      insufficientData: acceptance.insufficientData,
    },
    methodology: {
      acceptance: acceptance.methodology,
      cancellation: 'Driver-initiated cancellations / accepted assignments in trip sample.',
      rating: 'Average of passengerRating when present.',
      punctuality: 'Arrivals within 15 minutes of accept when both timestamps exist.',
    },
    guidance: [
      acceptance.insufficientData
        ? 'Insufficient fair offer decisions yet — acceptance rate hidden until enough decided offers accumulate.'
        : null,
      completed < 5 ? 'Complete a few more trips to unlock more reliable personal metrics.' : null,
      cancellationRatePercent != null && cancellationRatePercent > 15
        ? 'Try accepting only offers you can complete — cancellations after accept affect reliability.'
        : null,
    ].filter(Boolean),
    dataNote:
      'Acceptance uses durable driverOfferEvents. Missing data is shown as unavailable — never invented.',
  };
}

// ─── Documents ────────────────────────────────────────────────────────────────

const ALLOWED_DOC_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_DOC_BYTES = 5 * 1024 * 1024;

export function validateDocumentConfirmInput(input: {
  documentType: string;
  storagePath: string;
  mimeType: string;
  byteSize: number;
  driverUid: string;
}): { ok: true } | { ok: false; error: string } {
  const type = (input.documentType || '').toUpperCase();
  if (!['LICENCE', 'PRDP', 'VEHICLE'].includes(type)) {
    return { ok: false, error: 'documentType must be LICENCE, PRDP or VEHICLE' };
  }
  const mime = (input.mimeType || '').toLowerCase().trim();
  if (!ALLOWED_DOC_MIME.has(mime)) {
    return { ok: false, error: 'Invalid mime type' };
  }
  if (!Number.isFinite(input.byteSize) || input.byteSize <= 0 || input.byteSize > MAX_DOC_BYTES) {
    return { ok: false, error: 'File size must be 1 byte–5MB' };
  }
  const expectedPrefix = `driver_documents/${input.driverUid}/`;
  if (!input.storagePath.startsWith(expectedPrefix) || input.storagePath.includes('..')) {
    return { ok: false, error: 'storagePath must be under driver_documents/{uid}/' };
  }
  return { ok: true };
}

/**
 * Confirms a client-side Storage upload. Sets document review to PENDING_REVIEW.
 * Does NOT set verificationStatus=APPROVED.
 */
export async function confirmDriverDocumentUpload(params: {
  driverUid: string;
  documentType: 'LICENCE' | 'PRDP' | 'VEHICLE';
  storagePath: string;
  mimeType: string;
  byteSize: number;
}): Promise<{
  documentReviewStatus: string;
  verificationStatus: string;
  message: string;
}> {
  const check = validateDocumentConfirmInput({ ...params, driverUid: params.driverUid });
  if (!check.ok) throw new Error(check.error);

  // Best-effort existence check (works when Storage is available; skip hard-fail on emulator gaps)
  let storageVerified = false;
  try {
    const bucket = admin.storage().bucket();
    const [exists] = await bucket.file(params.storagePath).exists();
    storageVerified = !!exists;
  } catch {
    storageVerified = false;
  }

  const userRef = db.collection('users').doc(params.driverUid);
  const userSnap = await userRef.get();
  if (!userSnap.exists || userSnap.data()?.role !== 'DRIVER') {
    throw new Error('Driver not found');
  }
  if (params.documentType === 'VEHICLE') {
    const { resolveMinVehicleYear, vehicleYearBlocksOnline } = await import('./vehiclePolicy');
    const minVehicleYear = await resolveMinVehicleYear();
    const block = vehicleYearBlocksOnline(userSnap.data()?.vehicleInfo, minVehicleYear);
    if (block) throw new Error(block);
  }
  const prevVerification = userSnap.data()?.verificationStatus ?? 'PENDING';

  const reviewKey =
    params.documentType === 'LICENCE'
      ? 'licence'
      : params.documentType === 'PRDP'
        ? 'prdp'
        : 'vehicle';

  const pathField =
    params.documentType === 'LICENCE'
      ? 'licenceDocumentPath'
      : params.documentType === 'PRDP'
        ? 'prdpDocumentPath'
        : 'vehicleDocumentPath';

  const licenceInfo = {
    ...(userSnap.data()?.licenceInfo ?? {}),
    [pathField]: params.storagePath,
  };

  await userRef.set(
    {
      licenceInfo,
      documentReview: {
        ...(userSnap.data()?.documentReview ?? {}),
        [reviewKey]: {
          status: 'PENDING_REVIEW',
          storagePath: params.storagePath,
          mimeType: params.mimeType,
          byteSize: params.byteSize,
          storageVerified,
          uploadedAt: Date.now(),
        },
        overallStatus: 'PENDING_REVIEW',
        updatedAt: Date.now(),
      },
      // Explicit: upload never approves matching eligibility
      verificationStatus: prevVerification === 'APPROVED' ? 'APPROVED' : prevVerification,
    },
    { merge: true }
  );

  return {
    documentReviewStatus: 'PENDING_REVIEW',
    verificationStatus: prevVerification === 'APPROVED' ? 'APPROVED' : String(prevVerification),
    message:
      'Document received for review. Uploading does not approve you for matching. Private storage paths are never exposed publicly.',
  };
}

export const DRIVER_REVIEW_DOCUMENT_TYPES = ['IDENTITY', 'LICENCE', 'PRDP', 'VEHICLE', 'ALL'] as const;
export const DRIVER_REVIEW_DECISIONS = ['APPROVED', 'REJECTED'] as const;
export type DriverReviewDocumentType = (typeof DRIVER_REVIEW_DOCUMENT_TYPES)[number];
export type DriverReviewDecision = (typeof DRIVER_REVIEW_DECISIONS)[number];
const REVIEW_HISTORY_LIMIT = 50;
const REVIEWED_DOCUMENT_KEYS = ['identity', 'licence', 'prdp', 'vehicle'] as const;

/** Throws with a 'FAILED_PRECONDITION: ' / 'INVALID_ARGUMENT: ' prefix so callers can map the status. */
export async function adminReviewDriverDocument(params: {
  adminUid: string;
  driverUid: string;
  documentType: DriverReviewDocumentType | string;
  decision: DriverReviewDecision | string;
  notes?: string;
  expiryDate?: string;
}): Promise<{ documentReview: any; verificationStatus: string; message: string }> {
  const documentType = String(params.documentType ?? '').toUpperCase() as DriverReviewDocumentType;
  const decision = String(params.decision ?? '').toUpperCase() as DriverReviewDecision;
  if (!DRIVER_REVIEW_DOCUMENT_TYPES.includes(documentType)) {
    throw new Error('INVALID_ARGUMENT: documentType must be IDENTITY, LICENCE, PRDP, VEHICLE or ALL.');
  }
  if (!DRIVER_REVIEW_DECISIONS.includes(decision)) {
    throw new Error('INVALID_ARGUMENT: decision must be APPROVED or REJECTED.');
  }
  const reason = String(params.notes ?? '').trim().slice(0, 500);
  if (decision === 'REJECTED' && reason.length < 5) {
    throw new Error('INVALID_ARGUMENT: A rejection reason of at least 5 characters is required.');
  }

  const userRef = db.collection('users').doc(params.driverUid);
  const snap = await userRef.get();
  if (!snap.exists || snap.data()?.role !== 'DRIVER') throw new Error('NOT_FOUND: Driver not found');
  const user = snap.data()!;
  const now = Date.now();

  const keys: Array<(typeof REVIEWED_DOCUMENT_KEYS)[number]> =
    documentType === 'ALL' ? ['licence', 'prdp', 'vehicle'] : [documentType.toLowerCase() as any];

  if (decision === 'APPROVED') {
    if (keys.includes('vehicle')) {
      const { resolveMinVehicleYear, vehicleYearBlocksOnline } = await import('./vehiclePolicy');
      const minVehicleYear = await resolveMinVehicleYear();
      const block = vehicleYearBlocksOnline(user.vehicleInfo, minVehicleYear);
      if (block) throw new Error(`FAILED_PRECONDITION: ${block}`);
    }
    if (keys.includes('identity')) {
      const identitySnap = await db.collection('identity_private').doc(params.driverUid).get();
      if (!identitySnap.exists) {
        throw new Error('FAILED_PRECONDITION: No restricted identity record exists for this driver. It cannot be approved.');
      }
      const record = identitySnap.data() ?? {};
      const { todayJohannesburg } = await import('../validation/identity');
      const expiry = String(record.expiryDate ?? '');
      if (record.documentType === 'PASSPORT' && /^\d{4}-\d{2}-\d{2}$/.test(expiry) && expiry < todayJohannesburg(now)) {
        throw new Error('FAILED_PRECONDITION: The passport on record has expired. It cannot be approved.');
      }
    }
  }

  const review: Record<string, any> = { ...(user.documentReview ?? {}) };
  const status = decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
  for (const key of keys) {
    const existing = review[key] ?? {};
    const renHist = Array.isArray(existing.renewalHistory) ? existing.renewalHistory : [];
    const nextRenHist = existing.renewalStatus
      ? [
          ...renHist,
          {
            submissionId: existing.renewalSubmissionId ?? null,
            status,
            reviewedByUid: params.adminUid,
            reviewedAtMs: now,
            notes: reason || null,
          },
        ].slice(-25)
      : renHist;
    review[key] = {
      ...existing,
      status,
      reviewedAt: now,
      reviewedByUid: params.adminUid,
      notes: reason,
      rejectionReason: decision === 'REJECTED' ? reason : null,
      ...(existing.renewalStatus
        ? {
            renewalStatus: status,
            renewalReviewedAtMs: now,
            renewalReviewedByUid: params.adminUid,
            renewalHistory: nextRenHist,
          }
        : {}),
    };
  }
  const history = Array.isArray(review.history) ? review.history : [];
  review.history = [
    ...history,
    ...keys.map((key) => ({
      documentType: key.toUpperCase(),
      decision,
      reason: reason || null,
      reviewedByUid: params.adminUid,
      reviewedAt: now,
    })),
  ].slice(-REVIEW_HISTORY_LIMIT);

  const statuses = REVIEWED_DOCUMENT_KEYS.map((key) => String(review[key]?.status ?? ''));
  review.overallStatus = statuses.includes('REJECTED')
    ? 'DOCS_REJECTED'
    : statuses.every((s) => s === 'APPROVED')
      ? 'DOCS_APPROVED'
      : 'PENDING_REVIEW';
  review.updatedAt = now;

  // NEVER flip verificationStatus solely because docs were approved.
  const update: Record<string, any> = { documentReview: review };
  const licenceSync: Record<string, string> = {};
  const validExpiry =
    typeof params.expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.expiryDate.trim())
      ? params.expiryDate.trim()
      : null;
  if (keys.includes('licence')) {
    licenceSync.licenceReviewStatus = status;
    if (decision === 'APPROVED' && validExpiry) licenceSync.expiryDate = validExpiry;
  }
  if (keys.includes('prdp')) {
    licenceSync.prdpReviewStatus = status;
    if (decision === 'APPROVED' && validExpiry) licenceSync.prdpExpiryDate = validExpiry;
  }
  if (Object.keys(licenceSync).length) update.licenceInfo = licenceSync;
  if (keys.includes('vehicle') && user.vehicleInfo) update.vehicleInfo = { vehicleApprovalStatus: status };
  if (keys.includes('identity')) update.identityVerificationStatus = status;
  await userRef.set(update, { merge: true });

  // Re-evaluate mandatory document expiry so documentRestriction is cleared ONLY when all mandatory docs are valid.
  if (decision === 'APPROVED' && user.documentRestriction) {
    const freshSnap = await userRef.get();
    const freshUser = (freshSnap.data() ?? {}) as Record<string, any>;
    const { buildDocumentSnapshots, johannesburgDate } = await import('./documentExpiryService');
    const { planDocumentAlert, DEFAULT_REMINDER_INTERVALS_DAYS } = await import('./documentExpiryPolicy');
    const { loadDriverDiscs } = await import('./driverOnlineEligibility');
    const discs = await loadDriverDiscs(params.driverUid);
    const today = johannesburgDate(now);
    const stillRestricted = buildDocumentSnapshots(freshUser, discs).some(
      (s) => planDocumentAlert(s, today, DEFAULT_REMINDER_INTERVALS_DAYS).action === 'RESTRICT'
    );
    if (!stillRestricted) {
      await userRef.set({ documentRestriction: FieldValue.delete(), assignmentBlocked: false }, { merge: true });
    }
  }

  if (keys.includes('identity')) {
    await db.collection('identity_private').doc(params.driverUid).set(
      { verificationStatus: status, reviewedAt: now, reviewedByUid: params.adminUid },
      { merge: true }
    );
  }

  await db.collection('admin_audit_logs').add({
    action: 'DRIVER_DOCUMENT_REVIEW',
    adminUid: params.adminUid,
    driverUid: params.driverUid,
    documentType,
    decision,
    notes: reason || null,
    timestamp: FieldValue.serverTimestamp(),
  });

  return {
    documentReview: review,
    verificationStatus: user.verificationStatus ?? 'PENDING',
    message:
      'Document review saved. Driver matching approval (verificationStatus) was not changed by this action.',
  };
}

export async function listPendingDocumentReviews(limitN = Number.MAX_SAFE_INTEGER) {
  // Complete queue (was: any `limitN` rows, or only the first 200 drivers when the index was missing).
  const pendingQuery = db
    .collection('users')
    .where('role', '==', 'DRIVER')
    .where('documentReview.overallStatus', '==', 'PENDING_REVIEW');
  let pendingDocs: FirebaseFirestore.QueryDocumentSnapshot[];
  try {
    pendingDocs = await collectAll(pendingQuery, { label: 'pending-document-reviews' });
  } catch (err) {
    if (err instanceof ScanCeilingExceeded) throw err;
    pendingDocs = (await collectAll(db.collection('users').where('role', '==', 'DRIVER'), { label: 'pending-document-reviews-fallback' })).filter(
      (d) => d.data()?.documentReview?.overallStatus === 'PENDING_REVIEW'
    );
  }
  const snap = { docs: pendingDocs.slice(0, Math.max(1, limitN)) };

  return snap.docs.map((d) => {
    const u = d.data();
    const review = u.documentReview ?? {};
    // Never return download URLs — only path presence flags
    return {
      driverUid: d.id,
      fullName: u.fullName ?? null,
      email: u.email ?? null,
      verificationStatus: u.verificationStatus ?? 'PENDING',
      documentReview: {
        overallStatus: review.overallStatus,
        licence: review.licence
          ? { status: review.licence.status, uploadedAt: review.licence.uploadedAt, hasFile: !!review.licence.storagePath }
          : null,
        prdp: review.prdp
          ? { status: review.prdp.status, uploadedAt: review.prdp.uploadedAt, hasFile: !!review.prdp.storagePath }
          : null,
        vehicle: review.vehicle
          ? { status: review.vehicle.status, uploadedAt: review.vehicle.uploadedAt, hasFile: !!review.vehicle.storagePath }
          : null,
      },
    };
  });
}
