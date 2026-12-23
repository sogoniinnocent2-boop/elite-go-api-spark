/**
 * ELITE PICKUP HOURS — Firestore-backed scheduler and preference store.
 *
 * Runs on the API server (not the app), so reminders arrive even when the driver app is closed.
 * Every send is claimed in a Firestore transaction first (`pickupHourDeliveries/{uid}_{date}_{period}`),
 * so overlapping ticks or retries can never deliver the same reminder twice.
 */

import { db } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { ACTIVE_DRIVER_STATUSES } from './tripLifecycle';
import { evaluateEliteDriverEligibility, loadDriverDiscs } from './driverOnlineEligibility';
import { getNotificationPreferences } from './notificationPreferences';
import { sendNotificationToUser } from './notificationService';
import {
  DEFAULT_PICKUP_HOURS_PREFERENCES,
  PICKUP_HOURS_MESSAGES,
  PICKUP_PERIODS,
  PICKUP_TIME_ZONE,
  clockInTimeZone,
  decidePickupHoursDelivery,
  isDrivingNow,
  johannesburgClock,
  periodForMinutes,
  pickupDeliveryId,
  pickupIdempotencyKey,
  validatePickupHoursPreferences,
  type PickupDecision,
  type PickupDriverFacts,
  type PickupHoursPreferences,
  type PickupPeriod,
} from './pickupHoursPolicy';
import { RESTRICTING_ELIGIBILITY_CODES } from './documentExpiryPolicy';

export interface PickupHoursConfig {
  globallyEnabled: boolean;
  periodsEnabled: Record<PickupPeriod, boolean>;
}

export const DEFAULT_PICKUP_HOURS_CONFIG: PickupHoursConfig = {
  globallyEnabled: true,
  periodsEnabled: { MORNING: true, AFTERNOON: true, EVENING: true },
};

const MAX_DRIVERS_PER_TICK = 500;

function prefsRef(uid: string) {
  return db.collection('users').doc(uid).collection('settings').doc('pickupHours');
}

export async function getPickupHoursConfig(): Promise<PickupHoursConfig> {
  const snap = await db.collection('platformConfig').doc('pickupHours').get();
  const data = snap.data() ?? {};
  return {
    globallyEnabled: data.globallyEnabled !== false,
    periodsEnabled: {
      MORNING: data.periodsEnabled?.MORNING !== false,
      AFTERNOON: data.periodsEnabled?.AFTERNOON !== false,
      EVENING: data.periodsEnabled?.EVENING !== false,
    },
  };
}

export async function setPickupHoursConfig(patch: Partial<PickupHoursConfig>, adminUid: string): Promise<PickupHoursConfig> {
  const next: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp(), updatedBy: adminUid };
  if (typeof patch.globallyEnabled === 'boolean') next.globallyEnabled = patch.globallyEnabled;
  if (patch.periodsEnabled) {
    for (const p of PICKUP_PERIODS) {
      if (typeof patch.periodsEnabled[p] === 'boolean') next[`periodsEnabled.${p}`] = patch.periodsEnabled[p];
    }
  }
  await db.collection('platformConfig').doc('pickupHours').set(next, { merge: true });
  await db.collection('admin_audit_logs').add({
    adminUid,
    action: 'PICKUP_HOURS_CONFIG_UPDATED',
    details: JSON.stringify(patch),
    timestamp: Date.now(),
  });
  return getPickupHoursConfig();
}

export async function getDriverPickupHoursPreferences(uid: string): Promise<PickupHoursPreferences> {
  const snap = await prefsRef(uid).get();
  if (!snap.exists) return { ...DEFAULT_PICKUP_HOURS_PREFERENCES, preferredTimes: {} };
  const result = validatePickupHoursPreferences(snap.data(), DEFAULT_PICKUP_HOURS_PREFERENCES);
  return result.ok ? result.value : { ...DEFAULT_PICKUP_HOURS_PREFERENCES, preferredTimes: {} };
}

export async function saveDriverPickupHoursPreferences(
  uid: string,
  input: unknown
): Promise<{ ok: true; value: PickupHoursPreferences } | { ok: false; errors: string[] }> {
  const current = await getDriverPickupHoursPreferences(uid);
  const result = validatePickupHoursPreferences(input, current);
  if (!result.ok) return result;
  const value = result.value;
  const batch = db.batch();
  batch.set(
    prefsRef(uid),
    {
      ...value,
      pickupHoursEnabled: value.enabled,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: false }
  );
  batch.set(
    db.collection('users').doc(uid),
    {
      pickupHoursEnabled: value.enabled,
      pickupHoursCustomTz: (value.timeZone ?? PICKUP_TIME_ZONE) !== PICKUP_TIME_ZONE,
      pickupHoursTimeZone: value.timeZone ?? PICKUP_TIME_ZONE,
      pickupHoursUpdatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  await batch.commit();
  return { ok: true, value };
}

async function loadDriverFacts(uid: string, nowMs: number): Promise<{ facts: PickupDriverFacts; driverRecord: Record<string, any> | null }> {
  const userSnap = await db.collection('users').doc(uid).get();
  const user = (userSnap.data() ?? null) as Record<string, any> | null;
  if (!user || user.role !== 'DRIVER') {
    return {
      driverRecord: user,
      facts: {
        isDriver: false,
        accountSuspended: false,
        verificationApproved: false,
        hasActiveTrip: false,
        mandatoryRestActive: false,
        drivingNow: false,
        documentsEligible: false,
      },
    };
  }

  const { resolveMinVehicleYear } = await import('./vehiclePolicy');
  const [discs, minVehicleYear] = await Promise.all([loadDriverDiscs(uid), resolveMinVehicleYear()]);
  const eligibility = evaluateEliteDriverEligibility(user, discs, nowMs, undefined, minVehicleYear);
  const documentsEligible = !eligibility.reasons.some((r) =>
    (RESTRICTING_ELIGIBILITY_CODES as readonly string[]).includes(r.code)
  );

  const activeSnap = await db
    .collection('trips')
    .where('driverUid', '==', uid)
    .where('status', 'in', ACTIVE_DRIVER_STATUSES)
    .limit(1)
    .get();

  const restUntil = Number(user.mandatoryRestUntilMs ?? 0);
  return {
    driverRecord: user,
    facts: {
      isDriver: true,
      accountSuspended: user.status === 'SUSPENDED' || user.accountStatus === 'SUSPENDED',
      verificationApproved: String(user.verificationStatus ?? '').toUpperCase() === 'APPROVED',
      hasActiveTrip: !activeSnap.empty,
      mandatoryRestActive: Number.isFinite(restUntil) && restUntil > nowMs,
      drivingNow: isDrivingNow(user.lastKnownLocation, nowMs),
      documentsEligible,
    },
  };
}

export interface PickupTickSummary {
  evaluated: number;
  sent: number;
  postponed: number;
  skipped: number;
  alreadySent: number;
  outsideWindow: boolean;
}

/**
 * One scheduler pass. Cheap when outside every window: no Firestore reads happen at all, which
 * keeps the 5-minute tick affordable on Firestore quotas.
 */
export async function runPickupHoursTick(nowMs = Date.now()): Promise<PickupTickSummary> {
  const summary: PickupTickSummary = { evaluated: 0, sent: 0, postponed: 0, skipped: 0, alreadySent: 0, outsideWindow: false };
  const config = await getPickupHoursConfig();
  const anyPeriodEnabled = PICKUP_PERIODS.some((p) => config.periodsEnabled[p]);
  if (!config.globallyEnabled || !anyPeriodEnabled) {
    summary.outsideWindow = true;
    return summary;
  }

  const saClock = johannesburgClock(nowMs);
  const saPeriod = periodForMinutes(saClock.minutes);
  const saWindowOpen = Boolean(saPeriod && config.periodsEnabled[saPeriod]);

  // Outside every SAST pickup window, only query drivers explicitly using a non-SAST timezone
  // (keeps night-time Firestore reads near zero on standard SAST fleets while supporting international zones).
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  let processedTotal = 0;
  while (processedTotal < 2000) {
    let q = saWindowOpen
      ? db.collection('users').where('pickupHoursEnabled', '==', true).limit(200)
      : db.collection('users').where('pickupHoursEnabled', '==', true).where('pickupHoursCustomTz', '==', true).limit(200);
    if (lastDoc) q = q.startAfter(lastDoc);
    const candidates = await q.get();
    if (candidates.empty) {
      if (processedTotal === 0 && !saWindowOpen) summary.outsideWindow = true;
      break;
    }

    for (const doc of candidates.docs) {
      processedTotal += 1;
      const uid = doc.id;
      summary.evaluated += 1;
      try {
        const prefs = await getDriverPickupHoursPreferences(uid);
        const notif = await getNotificationPreferences(uid);
        const driverTz =
          prefs.timeZone && prefs.timeZone !== PICKUP_TIME_ZONE
            ? prefs.timeZone
            : notif.timezone || PICKUP_TIME_ZONE;
        const clock = clockInTimeZone(nowMs, driverTz);
        const period = periodForMinutes(clock.minutes);
        if (!period || !config.periodsEnabled[period] || !prefs.periods[period]) {
          summary.skipped += 1;
          continue;
        }
        const deliveryRef = db.collection('pickupHourDeliveries').doc(pickupDeliveryId(uid, clock.date, period));
        const priorSnap = await deliveryRef.get();
        const alreadySentForPeriod = priorSnap.exists;

        const { facts } = await loadDriverFacts(uid, nowMs);
        const quiet =
          notif.quietHoursStartMin != null && notif.quietHoursEndMin != null
            ? { startMin: notif.quietHoursStartMin, endMin: notif.quietHoursEndMin }
            : null;

        const decision: PickupDecision = decidePickupHoursDelivery({
          clock,
          prefs,
          quiet,
          driver: facts,
          alreadySentForPeriod,
        });

        if (decision.action === 'POSTPONE') {
          summary.postponed += 1;
          continue;
        }
        if (decision.action === 'SKIP') {
          if (decision.reason === 'ALREADY_SENT') summary.alreadySent += 1;
          else summary.skipped += 1;
          continue;
        }

        const claimed = await db.runTransaction(async (tx) => {
          const snap = await tx.get(deliveryRef);
          if (snap.exists) return false;
          tx.create(deliveryRef, {
            uid,
            date: clock.date,
            period,
            timeZone: driverTz,
            status: 'CLAIMED',
            createdAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (!claimed) {
          summary.alreadySent += 1;
          continue;
        }

        const copy = PICKUP_HOURS_MESSAGES[period];
        const idempotencyKey = pickupIdempotencyKey(uid, clock.date, period);
        const status = await sendNotificationToUser(
          uid,
          'DRIVER',
          {
            title: copy.title,
            body: copy.message,
            data: { screen: 'PickupHours', flow: 'PICKUP_HOURS', period, date: clock.date, action: copy.action },
          },
          {
            eventType: 'PICKUP_HOURS_REMINDER',
            idempotencyKey,
            subjectId: pickupDeliveryId(uid, clock.date, period),
            nowMs,
          }
        );
        await deliveryRef.set(
          { status: status === 'FAILED' ? 'FAILED' : 'DELIVERED_TO_PROVIDER', pushStatus: status, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        summary.sent += 1;
      } catch (err) {
        summary.skipped += 1;
        console.warn('[PickupHours] Skipped driver after error:', uid, err instanceof Error ? err.message : err);
      }
    }

    lastDoc = candidates.docs[candidates.docs.length - 1];
    if (candidates.size < 200) break;
  }

  return summary;
}