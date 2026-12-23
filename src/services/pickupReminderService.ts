/**
 * M32 — Pickup-time notification engine for advance bookings.
 *
 * Server-authoritative schedule against Africa/Johannesburg wall time.
 * Dedupes via `pickupReminderDeliveries/{tripId}_{audience}_{offsetKey}`.
 * Cancels naturally when trip is CANCELLED/COMPLETED (tick skips them).
 * Uses sendNotificationToUser (SCHEDULED_RIDE_REMINDER) for inbox + FCM + idempotency.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { sendNotificationToUser } from './notificationService';

export const PICKUP_REMINDER_DELIVERIES = 'pickupReminderDeliveries';

/** Offsets before scheduled pickup (ms). */
export const PICKUP_REMINDER_OFFSETS_MS = [
  { key: 'T24H', ms: 24 * 60 * 60 * 1000, passengerTitle: 'Pickup tomorrow', driverTitle: 'Assigned pickup tomorrow' },
  { key: 'T2H', ms: 2 * 60 * 60 * 1000, passengerTitle: 'Pickup in 2 hours', driverTitle: 'Pickup in 2 hours' },
  { key: 'T30M', ms: 30 * 60 * 1000, passengerTitle: 'Pickup in 30 minutes', driverTitle: 'Pickup in 30 minutes' },
] as const;

export type PickupReminderAudience = 'PASSENGER' | 'DRIVER';

export function johannesburgParts(ms: number): { date: string; time: string } {
  const fmt = new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

/**
 * Delivery identity includes schedule fingerprint so a reschedule can re-fire offsets.
 * Driver audience also includes uid so reassignment does not suppress reminders for the new Driver.
 */
export function deliveryDocId(
  tripId: string,
  audience: PickupReminderAudience,
  offsetKey: string,
  scheduledPickupAtMs?: number,
  uid?: string
): string {
  const schedulePart =
    scheduledPickupAtMs != null && Number.isFinite(scheduledPickupAtMs)
      ? `_${Math.floor(scheduledPickupAtMs)}`
      : '';
  const uidPart =
    audience === 'DRIVER' && uid ? `_${String(uid).slice(0, 48)}` : '';
  return `${tripId}_${audience}_${offsetKey}${schedulePart}${uidPart}`;
}

/** Pure planner — which offsets are due now for a scheduled pickup (per audience). */
export function planDuePickupReminders(params: {
  scheduledPickupAtMs: number;
  nowMs: number;
  alreadySentKeys: Set<string>;
  windowMs?: number;
}): Array<(typeof PICKUP_REMINDER_OFFSETS_MS)[number]> {
  const windowMs = params.windowMs ?? 5 * 60 * 1000;
  const due: Array<(typeof PICKUP_REMINDER_OFFSETS_MS)[number]> = [];
  for (const offset of PICKUP_REMINDER_OFFSETS_MS) {
    const fireAt = params.scheduledPickupAtMs - offset.ms;
    if (params.alreadySentKeys.has(offset.key)) continue;
    // Only fire inside a short window after the planned fire time (scheduler tick tolerance).
    if (params.nowMs >= fireAt && params.nowMs <= fireAt + windowMs) {
      due.push(offset);
    }
  }
  return due;
}

async function claimDelivery(params: {
  tripId: string;
  audience: PickupReminderAudience;
  offsetKey: string;
  uid: string;
  scheduledPickupAtMs: number;
}): Promise<boolean> {
  const id = deliveryDocId(
    params.tripId,
    params.audience,
    params.offsetKey,
    params.scheduledPickupAtMs,
    params.uid
  );
  const ref = db.collection(PICKUP_REMINDER_DELIVERIES).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const prev = snap.data() || {};
      if (String(prev.status || '').toUpperCase() === 'CANCELLED') {
        // Allow re-claim after cancel/reschedule invalidation of this exact schedule key.
      } else {
        return false;
      }
    }
    tx.set(ref, {
      deliveryId: id,
      tripId: params.tripId,
      audience: params.audience,
      offsetKey: params.offsetKey,
      uid: params.uid,
      scheduledPickupAtMs: params.scheduledPickupAtMs,
      status: 'CLAIMED',
      claimedAt: Date.now(),
      cancelledAt: null,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

type DeliveryRow = {
  offsetKey?: string;
  audience?: string;
  uid?: string;
  scheduledPickupAtMs?: number;
  status?: string;
};

/** Count only non-cancelled deliveries for the current schedule (+ driver uid when DRIVER). */
export function audienceSentKeys(
  docs: DeliveryRow[],
  audience: PickupReminderAudience,
  opts: { scheduledPickupAtMs: number; uid?: string }
): Set<string> {
  return new Set(
    docs
      .filter((d) => String(d.audience || '').toUpperCase() === audience)
      .filter((d) => String(d.status || '').toUpperCase() !== 'CANCELLED')
      .filter((d) => {
        const sched = Number(d.scheduledPickupAtMs);
        // Legacy rows without schedule fingerprint still suppress for this schedule only if missing.
        if (Number.isFinite(sched) && sched > 0) {
          return Math.floor(sched) === Math.floor(opts.scheduledPickupAtMs);
        }
        return true;
      })
      .filter((d) => {
        if (audience !== 'DRIVER' || !opts.uid) return true;
        const rowUid = String(d.uid || '');
        return !rowUid || rowUid === opts.uid;
      })
      .map((d) => String(d.offsetKey || ''))
      .filter(Boolean)
  );
}

export async function cancelPickupRemindersForTrip(tripId: string): Promise<number> {
  const snap = await db.collection(PICKUP_REMINDER_DELIVERIES).where('tripId', '==', tripId).limit(50).get();
  let n = 0;
  const batch = db.batch();
  for (const doc of snap.docs) {
    batch.set(doc.ref, { cancelledAt: Date.now(), status: 'CANCELLED' }, { merge: true });
    n += 1;
  }
  if (n > 0) await batch.commit();
  return n;
}

/** Explicit invalidation when pickup time changes (reschedule). */
export async function invalidatePickupRemindersForReschedule(
  tripId: string,
  previousScheduledPickupAtMs?: number | null
): Promise<number> {
  const n = await cancelPickupRemindersForTrip(tripId);
  console.info('[PickupReminder] invalidated_for_reschedule', {
    tripId,
    previousScheduledPickupAtMs: previousScheduledPickupAtMs ?? null,
    cancelledDeliveries: n,
  });
  return n;
}

export async function runPickupReminderTick(opts?: {
  nowMs?: number;
  limit?: number;
}): Promise<{ scanned: number; sent: number; skipped: number }> {
  const nowMs = opts?.nowMs ?? Date.now();
  const limit = opts?.limit ?? 80;
  const horizon = nowMs + 25 * 60 * 60 * 1000;
  // Every OPEN scheduled trip (was: an arbitrary `limit` of all scheduled trips ever created, including finished ones,
  // so reminders for later trips were never even looked at once enough old trips existed). `limit` now only bounds
  // how many reminders-worth of trips are processed per tick after the pickup-time filter below.
  const openDocs = await collectAll(db.collection('trips').where('status', 'in', ['REQUESTED', 'ACCEPTED', 'SCHEDULED']), {
    label: 'pickup-reminder-open-trips',
    ceiling: 50000,
  });
  const scheduledTypes = new Set(['SCHEDULED', 'SCHEDULE', 'ADVANCE']);
  const dueSoon = openDocs.filter((d) => {
    const t = d.data();
    if (!scheduledTypes.has(String(t.bookingType || '').toUpperCase())) return false;
    const at = Number(t.scheduledPickupAtMs || t.scheduledFor || t.scheduledAt || t.pickupTimeMs || t.scheduledPickupAt || 0);
    return Number.isFinite(at) && at > 0 && at <= horizon;
  });
  const snap = { docs: dueSoon.slice(0, Math.max(limit, 1)) };

  let scanned = 0;
  let sent = 0;
  let skipped = 0;

  for (const doc of snap.docs) {
    scanned += 1;
    const trip = doc.data();
    const tripId = doc.id;
    const status = String(trip.status || '').toUpperCase();
    if (['CANCELLED', 'COMPLETED', 'EXPIRED', 'NO_SHOW'].includes(status)) {
      skipped += 1;
      continue;
    }
    const scheduledPickupAtMs = Number(
      trip.scheduledPickupAtMs ||
        trip.scheduledFor ||
        trip.scheduledAt ||
        trip.pickupTimeMs ||
        trip.scheduledPickupAt ||
        0
    );
    if (!Number.isFinite(scheduledPickupAtMs) || scheduledPickupAtMs <= 0 || scheduledPickupAtMs > horizon) {
      skipped += 1;
      continue;
    }

    const already = await db
      .collection(PICKUP_REMINDER_DELIVERIES)
      .where('tripId', '==', tripId)
      .limit(40)
      .get()
      .catch(() => null);
    const deliveryRows = (already?.docs || []).map((d) => d.data() as DeliveryRow);

    const when = johannesburgParts(scheduledPickupAtMs);
    const pickupLabel = String(trip.pickupAddress || trip.pickup?.address || 'your pickup point');
    const bookingRef = tripId.slice(0, 8).toUpperCase();

    const passengerUid = String(trip.passengerUid || '');
    const driverUid = String(trip.driverUid || '');

    const duePassenger = planDuePickupReminders({
      scheduledPickupAtMs,
      nowMs,
      alreadySentKeys: audienceSentKeys(deliveryRows, 'PASSENGER', { scheduledPickupAtMs }),
    });
    const dueDriver = planDuePickupReminders({
      scheduledPickupAtMs,
      nowMs,
      alreadySentKeys: audienceSentKeys(deliveryRows, 'DRIVER', {
        scheduledPickupAtMs,
        uid: driverUid || undefined,
      }),
    });

    if (duePassenger.length === 0 && dueDriver.length === 0) {
      skipped += 1;
      continue;
    }

    for (const offset of duePassenger) {
      if (!passengerUid) break;
      const claimed = await claimDelivery({
        tripId,
        audience: 'PASSENGER',
        offsetKey: offset.key,
        uid: passengerUid,
        scheduledPickupAtMs,
      });
      if (!claimed) continue;
      await sendNotificationToUser(
        passengerUid,
        'PASSENGER',
        {
          title: offset.passengerTitle,
          body: `${when.date} ${when.time} · ${pickupLabel}. Ref ${bookingRef}`,
          data: {
            type: 'SCHEDULED_RIDE_REMINDER',
            tripId,
            offsetKey: offset.key,
            audience: 'PASSENGER',
            scheduledPickupAtMs: String(scheduledPickupAtMs),
          },
        },
        {
          tripId,
          eventType: 'SCHEDULED_RIDE_REMINDER',
          idempotencyKey: `pickup-reminder-${tripId}-PASSENGER-${offset.key}-${Math.floor(scheduledPickupAtMs)}`,
          subjectId: offset.key,
        }
      ).catch(() => undefined);
      sent += 1;
    }

    for (const offset of dueDriver) {
      if (!driverUid) break;
      const claimed = await claimDelivery({
        tripId,
        audience: 'DRIVER',
        offsetKey: offset.key,
        uid: driverUid,
        scheduledPickupAtMs,
      });
      if (!claimed) continue;
      await sendNotificationToUser(
        driverUid,
        'DRIVER',
        {
          title: offset.driverTitle,
          body: `${when.date} ${when.time} · ${pickupLabel}. Booking ${bookingRef}`,
          data: {
            type: 'SCHEDULED_RIDE_REMINDER',
            tripId,
            offsetKey: offset.key,
            audience: 'DRIVER',
            scheduledPickupAtMs: String(scheduledPickupAtMs),
          },
        },
        {
          tripId,
          eventType: 'SCHEDULED_RIDE_REMINDER',
          idempotencyKey: `pickup-reminder-${tripId}-DRIVER-${offset.key}-${Math.floor(scheduledPickupAtMs)}-${driverUid}`,
          subjectId: offset.key,
        }
      ).catch(() => undefined);
      sent += 1;
    }
  }

  return { scanned, sent, skipped };
}
