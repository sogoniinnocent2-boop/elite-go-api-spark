/**
 * Elite JourneyGuard — monitors upcoming schedule bookings and records actionable alerts.
 * Automations are conservative: notify + audit; rematch only via existing cancel/rematch paths.
 */
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { SCHEDULE_LIVE_DISPATCH_LEAD_MS } from './scheduleReservation';
import { notifyTripRequested } from './notificationService';
import { tripDisplayReference } from './tripReference';

export type JourneyGuardAlertType =
  | 'UNASSIGNED_APPROACHING'
  | 'MISSING_RECONFIRM'
  | 'DRIVER_OFFLINE_NEAR_WINDOW'
  | 'RESERVED_WITHOUT_LIVE_PROMOTION'
  | 'SHARE_SEEKING_NEAR_DEADLINE';

export interface JourneyGuardAlert {
  alertId: string;
  type: JourneyGuardAlertType;
  tripId: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  message: string;
  createdAt: number;
  bookingReference?: string | null;
  passengerUid?: string | null;
  driverUid?: string | null;
  assignmentStatus?: string | null;
}

function idFor(type: string, tripId: string, bucket: string) {
  return `jg_${type}_${tripId}_${bucket}`.slice(0, 80);
}

export async function runJourneyGuardScan(now = Date.now()): Promise<{
  scanned: number;
  alerts: JourneyGuardAlert[];
}> {
  const horizon = now + 6 * 60 * 60 * 1000;
  // Every open SCHEDULED trip (was: an arbitrary 100 trips of all time, including finished ones).
  const snap = { docs: (await collectAll(db.collection('trips').where('status', 'in', ['REQUESTED', 'ACCEPTED', 'SCHEDULED', 'ARRIVED']), { label: 'journey-guard-open-trips', ceiling: 50000 })).filter((d) => d.data().bookingType === 'SCHEDULED') };
  const alerts: JourneyGuardAlert[] = [];
  let scanned = 0;

  for (const doc of snap.docs) {
    const t = doc.data();
    const status = String(t.status || '');
    if (['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(status)) continue;
    const scheduledFor = typeof t.scheduledFor === 'number' ? t.scheduledFor : null;
    if (scheduledFor == null || scheduledFor < now - 60 * 60 * 1000 || scheduledFor > horizon) {
      continue;
    }
    scanned += 1;
    const tripId = doc.id;
    const bucket = String(Math.floor(scheduledFor / (30 * 60 * 1000)));
    const mins = Math.round((scheduledFor - now) / 60000);

    if (!t.driverUid && mins <= 120) {
      alerts.push({
        alertId: idFor('UNASSIGNED', tripId, bucket),
        type: 'UNASSIGNED_APPROACHING',
        tripId,
        severity: mins <= 45 ? 'HIGH' : 'MEDIUM',
        message: `Unassigned scheduled booking — pickup in ~${mins} min.`,
        createdAt: now,
        bookingReference: tripDisplayReference(t.bookingReference, tripId),
        passengerUid: t.passengerUid || null,
        assignmentStatus: t.assignmentStatus || 'NONE',
      });
      if (mins <= 45) {
        notifyTripRequested(tripId, String(t.passengerUid || ''), String(t.pickupLocation?.address || ''), {
          rideCategory: typeof t.rideCategory === 'string' ? t.rideCategory : null,
          pickupLatitude: Number(t.pickupLocation?.latitude),
          pickupLongitude: Number(t.pickupLocation?.longitude),
        }).catch(() => {});
      }
    }

    if (
      t.driverUid &&
      (t.assignmentStatus === 'RESERVED' || t.assignmentStatus === 'CONFIRMED') &&
      scheduledFor <= now + SCHEDULE_LIVE_DISPATCH_LEAD_MS &&
      status === 'SCHEDULED'
    ) {
      alerts.push({
        alertId: idFor('PROMOTE', tripId, bucket),
        type: 'RESERVED_WITHOUT_LIVE_PROMOTION',
        tripId,
        severity: 'MEDIUM',
        message: 'Reserved driver inside live window but status not yet LIVE — activation should promote.',
        createdAt: now,
        driverUid: t.driverUid,
        passengerUid: t.passengerUid || null,
        assignmentStatus: t.assignmentStatus,
      });
    }

    if (t.rideProduct === 'SHARE' && t.shareStatus === 'SEEKING_MATCH' && !t.soloConsentAt && mins <= 60) {
      alerts.push({
        alertId: idFor('SHARE', tripId, bucket),
        type: 'SHARE_SEEKING_NEAR_DEADLINE',
        tripId,
        severity: 'LOW',
        message: 'Share booking still seeking match — passenger SOLO consent not yet recorded.',
        createdAt: now,
        passengerUid: t.passengerUid || null,
      });
    }

    if (t.driverUid && mins <= 45 && mins >= 0) {
      const user = await db.collection('users').doc(String(t.driverUid)).get();
      const online = user.exists && user.data()?.isOnline === true;
      if (!online) {
        alerts.push({
          alertId: idFor('OFFLINE', tripId, bucket),
          type: 'DRIVER_OFFLINE_NEAR_WINDOW',
          tripId,
          severity: 'HIGH',
          message: 'Assigned driver appears offline near pickup window.',
          createdAt: now,
          driverUid: t.driverUid,
          passengerUid: t.passengerUid || null,
        });
      }
    }
  }

  // Persist alerts (merge) for Admin Command Centre.
  for (const a of alerts) {
    await db
      .collection('journey_guard_alerts')
      .doc(a.alertId)
      .set({ ...a, updatedAt: now }, { merge: true })
      .catch(() => {});
  }

  return { scanned, alerts };
}

export async function listJourneyGuardAlerts(limit = 50) {
  const snap = await db
    .collection('journey_guard_alerts')
    .orderBy('createdAt', 'desc')
    .limit(Math.min(100, Math.max(1, limit)))
    .get()
    .catch(async () => {
      // Missing index fallback
      return db.collection('journey_guard_alerts').limit(Math.min(100, Math.max(1, limit))).get();
    });
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
