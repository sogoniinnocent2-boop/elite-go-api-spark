/**
 * Passenger Journey Centre + Driver Schedule Centre read models.
 */
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import {
  SCHEDULE_CANCEL_POLICY,
  SCHEDULE_EARLY_ARRIVE_MS,
  SCHEDULE_LIVE_DISPATCH_LEAD_MS,
  estimateDurationMs,
  tripWindow,
} from './scheduleReservation';
import { runJourneyGuardScan } from './journeyGuardService';
import { deriveLifecycleStage } from './tripLifecycleView';
import { tripDisplayReference } from './tripReference';

function publicTrip(id: string, t: FirebaseFirestore.DocumentData) {
  const scheduledFor = typeof t.scheduledFor === 'number' ? t.scheduledFor : null;
  const duration =
    typeof t.estimatedDurationMs === 'number'
      ? t.estimatedDurationMs
      : estimateDurationMs(typeof t.distanceKm === 'number' ? t.distanceKm : null);
  const win = tripWindow({
    scheduledFor,
    scheduleWindowStartMs: t.scheduleWindowStartMs,
    scheduleWindowEndMs: t.scheduleWindowEndMs,
    estimatedDurationMs: duration,
    distanceKm: t.distanceKm,
    createdAt: t.createdAt,
  });
  return {
    tripId: id,
    bookingReference: tripDisplayReference(t.bookingReference, id),
    status: t.status || null,
    assignmentStatus: t.assignmentStatus || (t.driverUid ? 'LEGACY' : 'NONE'),
    bookingType: t.bookingType || null,
    rideProduct: t.rideProduct || 'STANDARD',
    tripCategory: t.tripCategory || null,
    scheduledFor,
    windowStartMs: win.start,
    windowEndMs: win.end,
    estimatedDurationMs: duration,
    pickupAddress: t.pickupLocation?.address || null,
    destinationAddress: t.destination?.address || null,
    departureCity: t.departureCity || null,
    destinationCity: t.destinationCity || null,
    fareEstimate: t.shareFareEstimateZar ?? t.fareEstimate ?? null,
    fareEstimateCents: typeof t.fareEstimateCents === 'number' ? t.fareEstimateCents : null,
    privateFareEstimateZar: t.privateFareEstimateZar ?? null,
    currency: 'ZAR',
    paymentMethod:
      t.paymentMethod === 'CASH' || t.paymentMethod === 'ELECTRONIC' || t.paymentMethod === 'TOKENS'
        ? t.paymentMethod
        : 'CASH',
    paymentStatus: typeof t.paymentStatus === 'string' ? t.paymentStatus : 'UNPAID',
    paymentProvider:
      t.paymentProvider === 'PAYSHAP' || t.paymentProvider === 'CARD' ? t.paymentProvider : null,
    paymentSandbox: t.paymentSandbox === true,
    paymentSandboxNote:
      typeof t.paymentSandboxNote === 'string'
        ? t.paymentSandboxNote
        : t.paymentSandbox === true
          ? 'TEST/SANDBOX payment path — not a real charge.'
          : null,
    /** Passenger fare ≠ driver earnings. Net estimate uses stored commission when present. */
    estimatedDriverNetZar: (() => {
      const gross =
        typeof t.shareFareEstimateZar === 'number'
          ? t.shareFareEstimateZar
          : typeof t.fareEstimate === 'number'
            ? t.fareEstimate
            : null;
      if (gross == null) return null;
      const rate =
        typeof t.commissionRatePercent === 'number' && Number.isFinite(t.commissionRatePercent)
          ? t.commissionRatePercent
          : 10;
      return Math.round(gross * (1 - rate / 100) * 100) / 100;
    })(),
    estimatedCommissionZar: (() => {
      const gross =
        typeof t.shareFareEstimateZar === 'number'
          ? t.shareFareEstimateZar
          : typeof t.fareEstimate === 'number'
            ? t.fareEstimate
            : null;
      if (gross == null) return null;
      const rate =
        typeof t.commissionRatePercent === 'number' && Number.isFinite(t.commissionRatePercent)
          ? t.commissionRatePercent
          : 10;
      return Math.round(gross * (rate / 100) * 100) / 100;
    })(),
    shareStatus: t.shareStatus || null,
    seatsRequested: t.seatsRequested ?? null,
    driverUid: t.driverUid || null,
    // Backup never exposed as the confirmed driver
    hasBackupStandby: t.backupStatus === 'STANDBY' && !!t.backupDriverUid,
    passengerUid: t.passengerUid || null,
    bookedForOther: t.bookedForOther === true,
    travellerName: t.bookedForOther === true && typeof t.travellerName === 'string' ? t.travellerName : null,
    soloConsentAt: t.soloConsentAt || null,
    cancelPolicyCode: t.cancelPolicyCode || SCHEDULE_CANCEL_POLICY.code,
    cancelDisclosure: t.cancelDisclosurePassenger || SCHEDULE_CANCEL_POLICY.passengerDisclosure,
    countdownMs: scheduledFor != null ? Math.max(0, scheduledFor - Date.now()) : null,
    liveDispatchLeadMs: SCHEDULE_LIVE_DISPATCH_LEAD_MS,
    earlyArriveMs: SCHEDULE_EARLY_ARRIVE_MS,
    lifecycleStage: deriveLifecycleStage({
      status: t.status,
      assignmentStatus: t.assignmentStatus,
      driverUid: t.driverUid,
    }),
    scheduledProgressStage: deriveLifecycleStage({
      status: t.status,
      assignmentStatus: t.assignmentStatus,
      driverUid: t.driverUid,
    }),
    pendingEditStatus:
      t.pendingEdit && typeof t.pendingEdit === 'object'
        ? String((t.pendingEdit as { status?: string }).status || '') || null
        : null,
    pendingEditRequestedAt:
      t.pendingEdit && typeof (t.pendingEdit as { requestedAt?: number }).requestedAt === 'number'
        ? (t.pendingEdit as { requestedAt: number }).requestedAt
        : null,
    pendingFareProposalStatus:
      t.pendingFareProposal && typeof t.pendingFareProposal === 'object'
        ? String((t.pendingFareProposal as { status?: string }).status || '') || null
        : null,
    pendingFareProposalZar:
      t.pendingFareProposal &&
      typeof (t.pendingFareProposal as { proposedFareZar?: number }).proposedFareZar === 'number'
        ? (t.pendingFareProposal as { proposedFareZar: number }).proposedFareZar
        : null,
    timeline: buildTimeline(t),
  };
}

function buildTimeline(t: FirebaseFirestore.DocumentData) {
  const steps: Array<{ key: string; label: string; at: number | null; done: boolean }> = [];
  const createdAt = typeof t.createdAt === 'number' ? t.createdAt : null;
  steps.push({ key: 'CREATED', label: 'Booking created', at: createdAt, done: true });
  const assigned = !!t.driverUid;
  steps.push({
    key: 'DRIVER_FOUND',
    label: assigned ? 'Driver reserved' : 'Finding driver',
    at: typeof t.reservedAt === 'number' ? t.reservedAt : null,
    done: assigned,
  });
  steps.push({
    key: 'CONFIRMED',
    label: 'Booking confirmed',
    at: typeof t.confirmedAt === 'number' ? t.confirmedAt : null,
    done: t.assignmentStatus === 'CONFIRMED' || t.assignmentStatus === 'LIVE' || t.status === 'ACCEPTED',
  });
  steps.push({
    key: 'LIVE',
    label: 'Driver approaching',
    at: typeof t.acceptedAt === 'number' ? t.acceptedAt : null,
    done: ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED'].includes(String(t.status)),
  });
  steps.push({
    key: 'ARRIVED',
    label: 'Driver arrived',
    at: typeof t.arrivedAt === 'number' ? t.arrivedAt : null,
    done: ['ARRIVED', 'IN_PROGRESS', 'COMPLETED'].includes(String(t.status)),
  });
  steps.push({
    key: 'IN_PROGRESS',
    label: 'Journey started',
    at: typeof t.startedAt === 'number' ? t.startedAt : null,
    done: ['IN_PROGRESS', 'COMPLETED'].includes(String(t.status)),
  });
  steps.push({
    key: 'COMPLETED',
    label: 'Completed',
    at: typeof t.completedAt === 'number' ? t.completedAt : null,
    done: t.status === 'COMPLETED',
  });
  if (t.status === 'CANCELLED') {
    steps.push({
      key: 'CANCELLED',
      label: 'Cancelled',
      at: typeof t.cancelledAt === 'number' ? t.cancelledAt : null,
      done: true,
    });
  }
  return steps;
}

export async function passengerScheduleCentre(passengerUid: string) {
  // Every upcoming/live trip of this passenger, plus a bounded sample of finished ones (was: any 80 trips of any status).
  const openDocs = await collectAll(
    db.collection('trips').where('passengerUid', '==', passengerUid).where('status', 'in', ['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']),
    { label: 'passenger-schedule-open', ceiling: 20000 }
  );
  const pastSnap = await db
    .collection('trips')
    .where('passengerUid', '==', passengerUid)
    .where('status', 'in', ['COMPLETED', 'CANCELLED', 'EXPIRED'])
    .limit(80)
    .get();
  const snap = { docs: [...openDocs, ...pastSnap.docs] };
  const items = snap.docs
    .map((d) => publicTrip(d.id, d.data()))
    .filter(
      (t) =>
        t.bookingType === 'SCHEDULED' ||
        t.rideProduct === 'SHARE' ||
        t.rideProduct === 'CITY_TO_CITY'
    )
    .sort((a, b) => (a.scheduledFor || 0) - (b.scheduledFor || 0));
  const upcoming = items.filter((t) =>
    ['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(t.status))
  );
  const past = items.filter((t) => ['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(String(t.status)));
  return {
    upcoming,
    past,
    cancelPolicy: {
      code: SCHEDULE_CANCEL_POLICY.code,
      disclosure: SCHEDULE_CANCEL_POLICY.passengerDisclosure,
      autoFeeZar: 0,
    },
    productNote: {
      cityToCity:
        'City to City is an Elite Go Schedule product — separate from Elite Taxi Long Distance seat bookings.',
    },
  };
}

export async function driverScheduleCentre(driverUid: string) {
  await runJourneyGuardScan().catch(() => {});
  // Every live/reserved trip of this driver, plus a bounded sample of completed ones (was: any 80 trips of any status).
  const openDocs = await collectAll(
    db.collection('trips').where('driverUid', '==', driverUid).where('status', 'in', ['REQUESTED', 'SCHEDULED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']),
    { label: 'driver-schedule-open', ceiling: 20000 }
  );
  const doneSnap = await db.collection('trips').where('driverUid', '==', driverUid).where('status', '==', 'COMPLETED').limit(200).get();
  const snap = { docs: [...openDocs, ...doneSnap.docs] };
  const reserved = [];
  const live = [];
  const completed = [];
  let expectedEarningsZar = 0;
  let expectedPassengerFareZar = 0;
  for (const doc of snap.docs) {
    const t = doc.data();
    const row = publicTrip(doc.id, t);
    const passengerFare = typeof row.fareEstimate === 'number' ? row.fareEstimate : 0;
    const driverNet =
      typeof row.estimatedDriverNetZar === 'number' ? row.estimatedDriverNetZar : passengerFare * 0.9;
    if (['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(t.status))) {
      live.push(row);
    } else if (
      t.assignmentStatus === 'RESERVED' ||
      t.assignmentStatus === 'CONFIRMED' ||
      (t.status === 'SCHEDULED' && t.driverUid)
    ) {
      reserved.push(row);
      // Driver earnings ≠ passenger fare.
      expectedEarningsZar += driverNet;
      expectedPassengerFareZar += passengerFare;
    } else if (t.status === 'COMPLETED') {
      completed.push(row);
    }
  }
  reserved.sort((a, b) => (a.scheduledFor || 0) - (b.scheduledFor || 0));
  return {
    reserved,
    live,
    completed: completed.slice(0, 20),
    expectedScheduledEarningsZar: Math.round(expectedEarningsZar * 100) / 100,
    expectedPassengerFareZar: Math.round(expectedPassengerFareZar * 100) / 100,
    expectedEarningsNote:
      'Estimated driver net if completed (after platform commission) — not paid yet. Distinct from passenger fare.',
    buffers: {
      liveDispatchLeadMs: SCHEDULE_LIVE_DISPATCH_LEAD_MS,
      earlyArriveMs: SCHEDULE_EARLY_ARRIVE_MS,
    },
    cancelPolicy: {
      code: SCHEDULE_CANCEL_POLICY.code,
      disclosure: SCHEDULE_CANCEL_POLICY.driverDisclosure,
      autoFeeZar: 0,
    },
  };
}

export async function adminScheduleOverview() {
  const guard = await runJourneyGuardScan();
  // Every OPEN scheduled booking (was: any 100 scheduled trips of all time, including finished ones, which hid open work).
  const openDocs = await collectAll(db.collection('trips').where('status', 'in', ['SCHEDULED', 'REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']), { label: 'admin-schedule-overview', ceiling: 50_000 });
  const rows = openDocs.filter((d) => d.data().bookingType === 'SCHEDULED').map((d) => publicTrip(d.id, d.data()));
  const unassigned = rows.filter(
    (r) =>
      !r.driverUid && ['SCHEDULED', 'REQUESTED'].includes(String(r.status))
  );
  const reserved = rows.filter((r) => r.assignmentStatus === 'RESERVED' || r.assignmentStatus === 'CONFIRMED');
  const live = rows.filter((r) => ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(r.status)));
  const pendingEdits = rows.filter((r) => r.pendingEditStatus === 'PENDING_DRIVER_APPROVAL');
  const pendingFareProposals = rows.filter((r) => !!r.pendingFareProposalStatus);
  return {
    counts: {
      total: rows.length,
      unassigned: unassigned.length,
      reserved: reserved.length,
      live: live.length,
      pendingEdits: pendingEdits.length,
      pendingFareProposals: pendingFareProposals.length,
      journeyGuardAlerts: guard.alerts.length,
    },
    unassigned: unassigned.slice(0, 40),
    reserved: reserved.slice(0, 40),
    live: live.slice(0, 40),
    pendingEdits: pendingEdits.slice(0, 40),
    pendingFareProposals: pendingFareProposals.slice(0, 40),
    journeyGuard: guard.alerts,
    cityToCityNote: 'City to City schedule bookings are distinct from Elite Taxi Long Distance.',
    opsNote:
      'pendingEdits / pendingFareProposals are derived from authoritative trip fields — not client-only UI state.',
  };
}
