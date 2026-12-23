/**
 * ELITE PLAY DAILY CHALLENGE — Full Backend Notification Pipeline.
 *
 * - Respects user preferences (`masterEnabled`, `categories.GENERAL`, `elitePlay.dailyReminderEnabled`).
 * - Respects quiet hours via `notificationPreferences` (local user timezone, default Africa/Johannesburg).
 * - Never distracts drivers while driving or on an active trip (defers instead of pushing).
 * - Checks role-specific eligibility (`DRIVER` verified/not suspended/no rest; `PASSENGER` not suspended).
 * - Uses transactional daily claim (`elitePlayDailyNotifDeliveries/{uid}_{date}`) so restarts,
 *   retries, or multi-instance ticks never send duplicate daily notifications.
 */

import { db } from '../../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { scanAll } from '../firestoreScan';
import { getNotificationPreferences, localClockInTimeZone, DEFAULT_TIMEZONE } from '../notificationPreferences';
import { deferNotificationForDriving, sendNotificationToUser } from '../notificationService';
import { checkPlayEligibility } from './elitePlayService';
import type { PlayAudience } from './elitePlayRules';

export interface DailyChallengeNotifPolicy {
  enabled: boolean;
  startHourLocal: number;
  endHourLocal: number;
  title: string;
  body: string;
}

export const DEFAULT_DAILY_CHALLENGE_POLICY: DailyChallengeNotifPolicy = {
  enabled: true,
  startHourLocal: 8,
  endHourLocal: 20,
  title: 'Elite Play Daily Challenge',
  body: "Your Elite Play Daily Challenge is ready! Test your knowledge and earn today's points.",
};

export function dailyNotifClaimId(uid: string, date: string): string {
  return `${uid}_${date}`;
}

export async function getDailyChallengeNotificationPolicy(): Promise<DailyChallengeNotifPolicy> {
  const snap = await db.collection('platformConfig').doc('elitePlay').get();
  const d = snap.data() ?? {};
  return {
    enabled: d.dailyNotificationEnabled !== false,
    startHourLocal:
      typeof d.dailyNotificationStartHour === 'number' && d.dailyNotificationStartHour >= 0 && d.dailyNotificationStartHour <= 23
        ? Math.floor(d.dailyNotificationStartHour)
        : DEFAULT_DAILY_CHALLENGE_POLICY.startHourLocal,
    endHourLocal:
      typeof d.dailyNotificationEndHour === 'number' && d.dailyNotificationEndHour >= 1 && d.dailyNotificationEndHour <= 24
        ? Math.floor(d.dailyNotificationEndHour)
        : DEFAULT_DAILY_CHALLENGE_POLICY.endHourLocal,
    title: typeof d.dailyNotificationTitle === 'string' && d.dailyNotificationTitle.trim()
      ? d.dailyNotificationTitle.trim()
      : DEFAULT_DAILY_CHALLENGE_POLICY.title,
    body: typeof d.dailyNotificationBody === 'string' && d.dailyNotificationBody.trim()
      ? d.dailyNotificationBody.trim()
      : DEFAULT_DAILY_CHALLENGE_POLICY.body,
  };
}

export interface DailyChallengeTickSummary {
  evaluated: number;
  sent: number;
  deferredQuietHours: number;
  deferredDriving: number;
  skippedIneligible: number;
  skippedDisabled: number;
  alreadySent: number;
  errors: number;
}

export async function deliverDailyChallengeNotificationForUser(params: {
  uid: string;
  audience: PlayAudience;
  user: Record<string, any>;
  policy?: DailyChallengeNotifPolicy;
  nowMs?: number;
  ignoreTimeWindow?: boolean;
}): Promise<
  | 'SENT'
  | 'DEFERRED_QUIET_HOURS'
  | 'DEFERRED_DRIVING'
  | 'ALREADY_SENT'
  | 'ALREADY_COMPLETED'
  | 'OUTSIDE_WINDOW'
  | 'OPTED_OUT'
  | 'INELIGIBLE'
> {
  const nowMs = params.nowMs ?? Date.now();
  const policy = params.policy ?? (await getDailyChallengeNotificationPolicy());
  if (!policy.enabled) return 'OPTED_OUT';

  const notifPrefs = await getNotificationPreferences(params.uid);
  if (!notifPrefs.masterEnabled || notifPrefs.categories.GENERAL === false) {
    return 'OPTED_OUT';
  }

  // Respect per-user Elite Play notification setting (default opted-in unless explicitly disabled)
  const playSettings = await db.collection('users').doc(params.uid).collection('settings').doc('elitePlay').get();
  if (playSettings.data()?.dailyChallengeNotifications === false) {
    return 'OPTED_OUT';
  }

  const clock = localClockInTimeZone(nowMs, notifPrefs.timezone || DEFAULT_TIMEZONE);
  if (!params.ignoreTimeWindow) {
    if (clock.hour < policy.startHourLocal || clock.hour >= policy.endHourLocal) {
      return 'OUTSIDE_WINDOW';
    }
  }

  // Check if user already started/completed today's daily challenge
  const existingRound = await db
    .collection('elitePlayRounds')
    .where('uid', '==', params.uid)
    .where('dailyDate', '==', clock.date)
    .limit(1)
    .get();
  if (!existingRound.empty && existingRound.docs[0].data()?.status === 'SUBMITTED') {
    return 'ALREADY_COMPLETED';
  }

  // Role-specific eligibility & driver safety check
  const eligibility = await checkPlayEligibility(params.uid, params.audience, nowMs);
  if (!eligibility.canPlay) {
    const drivingOrTrip = eligibility.reasons.some(
      (r) => r.code === 'ACTIVE_TRIP' || r.code === 'VEHICLE_MOVING'
    );
    if (params.audience === 'DRIVER' && drivingOrTrip) {
      // Claim daily slot first so restarts never duplicate, then enqueue deferred driving notification
      const claimRef = db.collection('elitePlayDailyNotifDeliveries').doc(dailyNotifClaimId(params.uid, clock.date));
      const claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(claimRef);
        if (snap.exists) return false;
        tx.create(claimRef, {
          uid: params.uid,
          date: clock.date,
          audience: params.audience,
          status: 'DEFERRED_DRIVING',
          createdAtMs: nowMs,
        });
        return true;
      });
      if (!claimed) return 'ALREADY_SENT';

      await deferNotificationForDriving({
        uid: params.uid,
        recipientRole: params.audience,
        payload: {
          title: policy.title,
          body: policy.body,
          data: { screen: 'ElitePlay', flow: 'DAILY_CHALLENGE', date: clock.date },
        },
        options: {
          eventType: 'ELITE_PLAY_DAILY_CHALLENGE',
          idempotencyKey: `ELITE_PLAY_DAILY-${params.uid}-${clock.date}`,
          subjectId: clock.date,
          nowMs,
        },
        reason: 'ACTIVE_DRIVING',
      });
      return 'DEFERRED_DRIVING';
    }
    return 'INELIGIBLE';
  }

  // Verified drivers only (same rule as other driver alerts)
  if (params.audience === 'DRIVER' && String(params.user.verificationStatus ?? '').toUpperCase() !== 'APPROVED') {
    return 'INELIGIBLE';
  }

  const claimRef = db.collection('elitePlayDailyNotifDeliveries').doc(dailyNotifClaimId(params.uid, clock.date));
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(claimRef);
    if (snap.exists) return false;
    tx.create(claimRef, {
      uid: params.uid,
      date: clock.date,
      audience: params.audience,
      status: 'CLAIMED',
      createdAtMs: nowMs,
    });
    return true;
  });
  if (!claimed) return 'ALREADY_SENT';

  const status = await sendNotificationToUser(
    params.uid,
    params.audience,
    {
      title: policy.title,
      body: policy.body,
      data: { screen: 'ElitePlay', flow: 'DAILY_CHALLENGE', date: clock.date },
    },
    {
      eventType: 'ELITE_PLAY_DAILY_CHALLENGE',
      idempotencyKey: `ELITE_PLAY_DAILY-${params.uid}-${clock.date}`,
      subjectId: clock.date,
      nowMs,
    }
  );

  const deliveryState = status === 'DEFERRED' ? 'DEFERRED_QUIET_HOURS' : 'DELIVERED';
  await claimRef.set(
    { status: deliveryState, pushStatus: status, updatedAtMs: nowMs, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );

  return status === 'DEFERRED' ? 'DEFERRED_QUIET_HOURS' : 'SENT';
}

export async function runDailyChallengeNotificationsTick(
  nowMs = Date.now(),
  options?: { maxUsers?: number }
): Promise<DailyChallengeTickSummary> {
  const summary: DailyChallengeTickSummary = {
    evaluated: 0,
    sent: 0,
    deferredQuietHours: 0,
    deferredDriving: 0,
    skippedIneligible: 0,
    skippedDisabled: 0,
    alreadySent: 0,
    errors: 0,
  };
  const policy = await getDailyChallengeNotificationPolicy();
  if (!policy.enabled) return summary;

  const maxUsers = Math.max(1, Math.min(2000, options?.maxUsers ?? 500));
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;

  while (summary.evaluated < maxUsers) {
    const batchSize = Math.min(200, maxUsers - summary.evaluated);
    let q = db.collection('users').where('role', 'in', ['DRIVER', 'PASSENGER']).limit(batchSize);
    if (lastDoc) q = q.startAfter(lastDoc);
    const snap = await q.get();
    if (snap.empty) break;

    for (const doc of snap.docs) {
      summary.evaluated += 1;
      const user = doc.data() ?? {};
      const audience: PlayAudience = user.role === 'DRIVER' ? 'DRIVER' : 'PASSENGER';
      try {
        const res = await deliverDailyChallengeNotificationForUser({
          uid: doc.id,
          audience,
          user,
          policy,
          nowMs,
        });
        if (res === 'SENT') summary.sent += 1;
        else if (res === 'DEFERRED_QUIET_HOURS') summary.deferredQuietHours += 1;
        else if (res === 'DEFERRED_DRIVING') summary.deferredDriving += 1;
        else if (res === 'ALREADY_SENT' || res === 'ALREADY_COMPLETED') summary.alreadySent += 1;
        else if (res === 'OPTED_OUT' || res === 'OUTSIDE_WINDOW') summary.skippedDisabled += 1;
        else summary.skippedIneligible += 1;
      } catch {
        summary.errors += 1;
      }
    }

    lastDoc = snap.docs[snap.docs.length - 1];
    if (snap.size < batchSize) break;
  }

  return summary;
}

export async function getDailyChallengeNotificationAdminReport(date?: string) {
  const targetDate = date || localClockInTimeZone(Date.now(), DEFAULT_TIMEZONE).date;
  // Every delivery record of the day (the old report stopped at 500 and under-reported busy days).
  const counts: Record<string, number> = {};
  const totalRecords = await scanAll(
    db.collection('elitePlayDailyNotifDeliveries').where('date', '==', targetDate),
    (d) => {
      const st = String(d.data()?.status ?? 'UNKNOWN');
      counts[st] = (counts[st] ?? 0) + 1;
    },
    { label: 'daily-challenge-notif-report', ceiling: 500_000 }
  );
  return {
    date: targetDate,
    totalRecords,
    byStatus: counts,
    policy: await getDailyChallengeNotificationPolicy(),
  };
}
