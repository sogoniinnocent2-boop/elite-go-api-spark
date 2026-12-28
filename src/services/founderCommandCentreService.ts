/**
 * Server-side Founder Control Room snapshot.
 * Every metric is traced to Firestore. Failures stay ERROR / NOT CONNECTED.
 * Confirmed test records are excluded from genuine business KPIs and are never deleted.
 */
import { db } from '../config/firebase';
import { LIVE_CHARGING_ENABLED } from '../platform/liveGates';
import { classifyAccount, type RecordClass } from './testRecordClassification';
import {
  johannesburgDayLabel,
  johannesburgStartOfDayMs,
  parseCommandCentreRange,
  resolveCommandCentreWindow,
  tsMillis,
  type CommandCentreRange,
} from './commandCentreRange';
import {
  aggregateFounderFinance,
  type FinanceLedgerRow,
  type FinanceTripRow,
} from './commandCentreFinance';

export type MetricState = 'CONNECTED' | 'NOT CONNECTED' | 'ERROR' | 'NOT RUN' | 'STALE' | 'RESTRICTED';

export interface CommandMetric {
  value: number | null;
  state: MetricState;
  availability: 'live' | 'unavailable' | 'forbidden' | 'error' | 'not_run' | 'stale';
  source: string;
  updatedAt: number;
  note?: string;
}

type Doc = { id: string } & Record<string, unknown>;

const FIVE_MIN = 5 * 60 * 1000;
const STALE_MS = 2 * 60 * 1000;

function connected(value: number, source: string, updatedAt: number, note?: string): CommandMetric {
  return { value, state: 'CONNECTED', availability: 'live', source, updatedAt, note };
}

function disconnected(source: string, updatedAt: number, note: string): CommandMetric {
  return { value: null, state: 'NOT CONNECTED', availability: 'unavailable', source, updatedAt, note };
}

function failed(source: string, updatedAt: number, note: string): CommandMetric {
  return { value: null, state: 'ERROR', availability: 'error', source, updatedAt, note };
}

function restricted(updatedAt: number): CommandMetric {
  return {
    value: null,
    state: 'RESTRICTED',
    availability: 'forbidden',
    source: 'founder-finance-gate',
    updatedAt,
    note: 'Founder-only financial data',
  };
}

async function readCollection(name: string): Promise<{ ok: true; docs: Doc[] } | { ok: false; error: string }> {
  try {
    const snap = await db.collection(name).get();
    return { ok: true, docs: snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) })) };
  } catch (err: any) {
    return { ok: false, error: err?.message || `${name} could not be read` };
  }
}

function roleOf(user: Doc): string {
  return String(user.role || '');
}

function isEliteDriver(user: Doc): boolean {
  const role = roleOf(user);
  return role === 'DRIVER' || role === 'ELITE_DRIVER';
}

function inWindow(ms: number, startMs: number, endMs: number): boolean {
  if (!ms) return startMs === 0;
  return ms >= startMs && ms <= endMs;
}

function registrationTitle(role: string): string {
  if (role === 'PASSENGER') return 'Passenger registered';
  if (role === 'TAXI_DRIVER' || role === 'FLEET_DRIVER') return 'Taxi driver registered';
  if (role === 'FLEET_OWNER') return 'Fleet owner registered';
  if (role === 'DRIVER' || role === 'ELITE_DRIVER') return 'Driver registered';
  return `${role || 'Account'} registered`;
}

export async function buildFounderCommandCentre(params: {
  rangeRaw: unknown;
  includeFinance: boolean;
  callerRole: string;
  nowMs?: number;
}) {
  const now = params.nowMs ?? Date.now();
  const range: CommandCentreRange = parseCommandCentreRange(params.rangeRaw);
  const window = resolveCommandCentreWindow(range, now);
  const founderCapable = params.callerRole === 'SUPER_ADMIN' || params.callerRole === 'FOUNDER';
  const allowFinance = params.includeFinance && founderCapable;

  const [
    usersRead,
    tripsRead,
    casesRead,
    safetyRead,
    scansRead,
    findingsRead,
    vehiclesRead,
    taxiSubsRead,
    subsRead,
    financeRead,
    withdrawalsRead,
    auditRead,
    operatorsRead,
  ] = await Promise.all([
    readCollection('users'),
    readCollection('trips'),
    readCollection('support_cases'),
    readCollection('safety_incidents'),
    readCollection('elite_scans'),
    readCollection('elite_shield_findings'),
    readCollection('taxi_vehicles'),
    readCollection('taxi_subscriptions'),
    readCollection('subscriptions'),
    readCollection('company_trip_financials'),
    readCollection('withdrawals'),
    readCollection('admin_audit_logs'),
    readCollection('taxi_operators'),
  ]);

  if (!usersRead.ok || !tripsRead.ok) {
    const err = new Error(
      !usersRead.ok ? `users: ${usersRead.error}` : `trips: ${!tripsRead.ok ? tripsRead.error : ''}`
    );
    (err as any).code = 'COMMAND_CENTRE_CORE_UNAVAILABLE';
    throw err;
  }

  const classifiedUsers = usersRead.docs.map((user) => ({
    user,
    ...classifyAccount(user),
  }));
  const confirmedTestUids = new Set(
    classifiedUsers.filter((row) => row.classification === 'CONFIRMED_TEST').map((row) => row.user.id)
  );
  const businessUsers = classifiedUsers.filter((row) => row.classification !== 'CONFIRMED_TEST');
  const reviewUsers = classifiedUsers.filter((row) => row.classification === 'MANUAL_REVIEW');

  const passengers = businessUsers.filter((row) => roleOf(row.user) === 'PASSENGER');
  const drivers = businessUsers.filter((row) => isEliteDriver(row.user));
  const taxiDrivers = businessUsers.filter((row) => {
    const role = roleOf(row.user);
    return role === 'TAXI_DRIVER' || role === 'FLEET_DRIVER';
  });
  const fleetOwners = businessUsers.filter((row) => roleOf(row.user) === 'FLEET_OWNER');

  const onlineDrivers = drivers.filter((row) => {
    if (row.user.isOnline !== true) return false;
    const hb = tsMillis(row.user.lastHeartbeat);
    return hb > 0 && now - hb <= FIVE_MIN;
  }).length;

  const businessTrips = tripsRead.docs.filter((trip) => {
    const passengerTest = confirmedTestUids.has(String(trip.passengerUid || ''));
    const driverUid = String(trip.driverUid || '');
    const driverTest = driverUid ? confirmedTestUids.has(driverUid) : false;
    return !passengerTest && !driverTest;
  });
  const tripsInRange = businessTrips.filter((trip) => inWindow(tsMillis(trip.createdAt), window.startMs, window.endMs));

  const pendingDrivers = drivers.filter((row) => String(row.user.verificationStatus || '') === 'PENDING').length;
  const approvedDrivers = drivers.filter((row) => String(row.user.verificationStatus || '') === 'APPROVED').length;
  const rejectedDrivers = drivers.filter((row) => String(row.user.verificationStatus || '') === 'REJECTED').length;
  const suspendedDrivers = drivers.filter((row) => {
    const u = row.user;
    return u.accountStatus === 'SUSPENDED' || u.status === 'SUSPENDED' || u.verificationStatus === 'SUSPENDED';
  }).length;

  const searchingBookings = businessTrips.filter((t) => String(t.status) === 'REQUESTED').length;
  const scheduledBookings = businessTrips.filter((t) => String(t.status) === 'SCHEDULED').length;
  const activeTrips = businessTrips.filter((t) =>
    ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(t.status))
  ).length;
  const pendingBookingEdits = businessTrips.filter((t) => {
    const pe = t.pendingEdit as { status?: string } | undefined;
    return pe?.status === 'PENDING_DRIVER_APPROVAL';
  }).length;
  const pendingFareProposals = businessTrips.filter((t) => {
    const pf = t.pendingFareProposal as { status?: string } | undefined;
    const s = String(pf?.status || '').toUpperCase();
    return s === 'PENDING' || s === 'APPLIED_TO_SEARCH_OFFER';
  }).length;
  const completedTrips = tripsInRange.filter((t) => t.status === 'COMPLETED').length;
  const cancelledTrips = tripsInRange.filter((t) => t.status === 'CANCELLED').length;

  const seriesDays =
    range === 'TODAY' ? 1 : range === '7_DAYS' ? 7 : range === '30_DAYS' ? 30 : range === '90_DAYS' ? 13 : 12;
  const useWeeks = range === '90_DAYS' || range === 'ALL';
  const seriesMap = new Map<string, { completed: number; cancelled: number; requested: number }>();
  const todayStart = johannesburgStartOfDayMs(now);
  for (let i = seriesDays - 1; i >= 0; i--) {
    const bucketStart = useWeeks ? todayStart - i * 7 * 86400000 : todayStart - i * 86400000;
    if (window.startMs && bucketStart + (useWeeks ? 7 * 86400000 : 86400000) - 1 < window.startMs) continue;
    seriesMap.set(johannesburgDayLabel(bucketStart), { completed: 0, cancelled: 0, requested: 0 });
  }
  tripsInRange.forEach((trip) => {
    const created = tsMillis(trip.createdAt);
    const dayStart = johannesburgStartOfDayMs(created || now);
    const label = useWeeks
      ? johannesburgDayLabel(todayStart - Math.floor((todayStart - dayStart) / (7 * 86400000)) * 7 * 86400000)
      : johannesburgDayLabel(dayStart);
    const bucket = seriesMap.get(label);
    if (!bucket) return;
    if (trip.status === 'COMPLETED') bucket.completed += 1;
    else if (trip.status === 'CANCELLED') bucket.cancelled += 1;
    else bucket.requested += 1;
  });

  const openComplaints = casesRead.ok
    ? casesRead.docs.filter((c) => {
        const status = String(c.status || '').toUpperCase();
        return status && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(status);
      }).length
    : null;
  const openSafety = safetyRead.ok
    ? safetyRead.docs.filter((c) => {
        const status = String(c.status || '').toUpperCase();
        return status && !['RESOLVED', 'CLOSED'].includes(status);
      }).length
    : null;
  const pendingScans = scansRead.ok
    ? scansRead.docs.filter((s) =>
        ['AWAITING_MANUAL_REVIEW', 'PENDING', 'SUBMITTED', 'UNDER_REVIEW'].includes(
          String(s.reviewStatus || '').toUpperCase()
        )
      ).length
    : null;
  const openFindings = findingsRead.ok
    ? findingsRead.docs.filter((f) =>
        ['OPEN', 'REVIEW_REQUIRED'].includes(String(f.resolutionStatus || f.status || '').toUpperCase())
      ).length
    : null;

  const vehicles = vehiclesRead.ok ? vehiclesRead.docs : null;
  const verifiedVehicles = vehicles
    ? vehicles.filter((v) => {
        const cert = String(v.freshCertificationStatus || v.certificationStatus || v.verificationStatus || '').toUpperCase();
        return (
          cert === 'CERTIFIED' ||
          cert === 'FRESH_CERTIFIED' ||
          cert === 'APPROVED' ||
          cert === 'VERIFIED' ||
          v.freshCertified === true ||
          v.verified === true
        );
      }).length
    : null;
  const pendingInspections = vehicles
    ? vehicles.filter((v) => {
        const cert = String(v.freshCertificationStatus || v.inspectionStatus || '').toUpperCase();
        return ['PENDING', 'SUBMITTED', 'AWAITING_REVIEW', 'UNDER_REVIEW'].includes(cert);
      }).length
    : null;

  let activeSubscriptions: CommandMetric;
  if (taxiSubsRead.ok || subsRead.ok) {
    const rows = [...(taxiSubsRead.ok ? taxiSubsRead.docs : []), ...(subsRead.ok ? subsRead.docs : [])];
    const active = rows.filter((s) => String(s.status || '').toUpperCase() === 'ACTIVE').length;
    const sandbox = rows.filter((s) => String(s.status || '').toUpperCase().includes('SANDBOX')).length;
    activeSubscriptions = connected(
      active,
      taxiSubsRead.ok ? 'taxi_subscriptions.status=ACTIVE' : 'subscriptions.status=ACTIVE',
      now,
      sandbox
        ? `${sandbox} sandbox membership record(s) are excluded from live active subscriptions.`
        : 'Live ACTIVE subscription records only. Sandbox memberships are not counted as live.'
    );
  } else {
    activeSubscriptions = failed('taxi_subscriptions/subscriptions', now, taxiSubsRead.ok === false ? taxiSubsRead.error : 'subscriptions unread');
  }

  let financeBreakdown = null as ReturnType<typeof aggregateFounderFinance> | null;
  let revenueCents = restricted(now);
  let pendingPayoutsCents = restricted(now);
  let commissionCents = restricted(now);
  let cashCollectedByDriverCents = restricted(now);
  let completedTripFareCents = restricted(now);

  if (!founderCapable || !params.includeFinance) {
    // Staff callers never receive finance figures.
  } else if (!financeRead.ok) {
    revenueCents = failed('company_trip_financials', now, financeRead.error);
    commissionCents = failed('company_trip_financials.commissionAmountCents', now, financeRead.error);
    completedTripFareCents = failed('company_trip_financials.grossFareCents', now, financeRead.error);
    cashCollectedByDriverCents = failed('trips.paymentStatus', now, financeRead.error);
    pendingPayoutsCents = withdrawalsRead.ok
      ? connected(
          withdrawalsRead.docs
            .filter((w) => String(w.status) === 'PENDING')
            .reduce((sum, w) => sum + (typeof w.requestedAmountCents === 'number' ? w.requestedAmountCents : 0), 0),
          'withdrawals.status=PENDING',
          now
        )
      : failed('withdrawals', now, withdrawalsRead.error);
  } else {
    const pendingPayouts = withdrawalsRead.ok
      ? withdrawalsRead.docs
          .filter((w) => String(w.status) === 'PENDING')
          .reduce((sum, w) => sum + (typeof w.requestedAmountCents === 'number' ? w.requestedAmountCents : 0), 0)
      : null;
    const tripsById = new Map<string, FinanceTripRow>(
      tripsRead.docs.map((t) => [t.id, t as FinanceTripRow])
    );
    financeBreakdown = aggregateFounderFinance({
      ledgers: financeRead.docs as FinanceLedgerRow[],
      tripsById,
      confirmedTestUids,
      startMs: window.startMs,
      endMs: window.endMs,
      pendingPayoutsCents: pendingPayouts ?? 0,
      liveChargingEnabled: LIVE_CHARGING_ENABLED,
    });
    revenueCents = connected(
      financeBreakdown.collectedRevenueCents,
      'company_trip_financials.reconciledRevenueCents',
      now,
      'Collected/reconciled company revenue only. Unpaid cash fares, sandbox charges and booking quotes are excluded.'
    );
    completedTripFareCents = connected(
      financeBreakdown.completedTripFareCents,
      'company_trip_financials FINAL grossFareCents',
      now,
      'Completed-trip passenger fares. This is not collected company revenue.'
    );
    cashCollectedByDriverCents = connected(
      financeBreakdown.cashCollectedByDriverCents,
      'trips.paymentStatus=CASH_COLLECTED',
      now,
      'Cash confirmed collected by the driver. Not company-settled revenue.'
    );
    commissionCents = connected(
      financeBreakdown.commissionEarnedCents,
      'company_trip_financials FINAL commissionAmountCents',
      now,
      'Recorded commission on FINAL completed-trip ledgers. Not company profit.'
    );
    pendingPayoutsCents =
      pendingPayouts == null
        ? failed('withdrawals', now, withdrawalsRead.ok ? 'withdrawals unread' : withdrawalsRead.error)
        : connected(pendingPayouts, 'withdrawals.status=PENDING', now);
  }

  const activity: Array<{
    id: string;
    recordId: string;
    category: string;
    title: string;
    detail: string;
    timestamp: number;
    status: string;
    eventType: string;
  }> = [];

  for (const row of businessUsers) {
    const created = tsMillis(row.user.createdAt);
    if (!created) continue;
    activity.push({
      id: `user-${row.user.id}-registered`,
      recordId: row.user.id,
      category: roleOf(row.user) || 'USER',
      title: registrationTitle(roleOf(row.user)),
      detail: String(row.user.fullName || row.user.email || row.user.id),
      timestamp: created,
      status: String(row.user.verificationStatus || row.user.accountStatus || 'NEW'),
      eventType: 'REGISTRATION',
    });
    const verification = String(row.user.verificationStatus || '');
    if (isEliteDriver(row.user) && (verification === 'APPROVED' || verification === 'REJECTED')) {
      const decided = tsMillis(row.user.verificationUpdatedAt || row.user.approvedAt || row.user.rejectedAt || row.user.updatedAt);
      if (decided) {
        activity.push({
          id: `user-${row.user.id}-${verification.toLowerCase()}`,
          recordId: row.user.id,
          category: 'DRIVER',
          title: verification === 'APPROVED' ? 'Driver approved' : 'Driver rejected',
          detail: String(row.user.fullName || row.user.email || row.user.id),
          timestamp: decided,
          status: verification,
          eventType: verification === 'APPROVED' ? 'DRIVER_APPROVAL' : 'DRIVER_REJECTION',
        });
      }
    }
  }

  for (const trip of businessTrips) {
    const created = tsMillis(trip.createdAt);
    if (created) {
      activity.push({
        id: `trip-${trip.id}-created`,
        recordId: trip.id,
        category: 'TRIP',
        title: 'Booking created',
        detail: trip.id,
        timestamp: created,
        status: String(trip.status || 'UNKNOWN'),
        eventType: 'BOOKING_CREATED',
      });
    }
    const accepted = tsMillis(trip.acceptedAt);
    if (accepted) {
      activity.push({
        id: `trip-${trip.id}-accepted`,
        recordId: trip.id,
        category: 'TRIP',
        title: 'Driver accepted booking',
        detail: trip.id,
        timestamp: accepted,
        status: String(trip.status || 'ACCEPTED'),
        eventType: 'DRIVER_ACCEPTANCE',
      });
    }
    const completed = tsMillis(trip.completedAt);
    if (String(trip.status) === 'COMPLETED' && (completed || created)) {
      activity.push({
        id: `trip-${trip.id}-completed`,
        recordId: trip.id,
        category: 'TRIP',
        title: 'Trip completed',
        detail: trip.id,
        timestamp: completed || created,
        status: 'COMPLETED',
        eventType: 'TRIP_COMPLETION',
      });
    }
    const cancelled = tsMillis(trip.cancelledAt);
    if (String(trip.status) === 'CANCELLED' && (cancelled || created)) {
      activity.push({
        id: `trip-${trip.id}-cancelled`,
        recordId: trip.id,
        category: 'TRIP',
        title: 'Booking cancelled',
        detail: trip.id,
        timestamp: cancelled || created,
        status: 'CANCELLED',
        eventType: 'CANCELLATION',
      });
    }
    if (String(trip.paymentStatus) === 'CASH_COLLECTED') {
      const cashAt = tsMillis(trip.cashCollectedAt) || completed || created;
      if (cashAt) {
        activity.push({
          id: `trip-${trip.id}-cash`,
          recordId: trip.id,
          category: 'FINANCE',
          title: 'Cash collection confirmed',
          detail: trip.id,
          timestamp: cashAt,
          status: 'CASH_COLLECTED',
          eventType: 'FINANCIAL_TRANSACTION',
        });
      }
    }
  }

  if (scansRead.ok) {
    for (const scan of scansRead.docs) {
      const created = tsMillis(scan.createdAt);
      if (!created) continue;
      activity.push({
        id: `scan-${scan.id}`,
        recordId: scan.id,
        category: 'DOCUMENT',
        title: 'Document submitted',
        detail: String(scan.documentType || scan.kind || scan.id),
        timestamp: created,
        status: String(scan.reviewStatus || 'SUBMITTED'),
        eventType: 'DOCUMENT_SUBMISSION',
      });
    }
  }
  if (safetyRead.ok) {
    for (const incident of safetyRead.docs) {
      const created = tsMillis(incident.createdAt);
      if (!created) continue;
      activity.push({
        id: `safety-${incident.id}`,
        recordId: incident.id,
        category: 'SAFETY',
        title: 'Safety incident recorded',
        detail: String(incident.incidentType || incident.type || incident.id),
        timestamp: created,
        status: String(incident.status || 'OPEN'),
        eventType: 'SAFETY_INCIDENT',
      });
    }
  }
  if (auditRead.ok) {
    for (const log of auditRead.docs) {
      const created = tsMillis(log.timestamp || log.createdAt);
      if (!created) continue;
      activity.push({
        id: `audit-${log.id}`,
        recordId: String(log.logId || log.id),
        category: 'ADMIN',
        title: 'Administrative action',
        detail: String(log.action || log.id),
        timestamp: created,
        status: String(log.action || 'RECORDED'),
        eventType: 'ADMINISTRATIVE_ACTION',
      });
    }
  }
  if (allowFinance && financeRead.ok) {
    for (const ledger of financeRead.docs) {
      if (String(ledger.phase) !== 'FINAL') continue;
      const tripId = String(ledger.tripId || ledger.id);
      const trip = tripsRead.docs.find((t) => t.id === tripId);
      if (trip && (confirmedTestUids.has(String(trip.passengerUid || '')) || confirmedTestUids.has(String(trip.driverUid || '')))) {
        continue;
      }
      const completed = tsMillis(ledger.completedAt);
      if (!completed) continue;
      activity.push({
        id: `finance-${ledger.id}`,
        recordId: ledger.id,
        category: 'FINANCE',
        title: 'Completed-trip financial record',
        detail: tripId,
        timestamp: completed,
        status: String(ledger.paymentStatus || ledger.revenueStatus || 'FINAL'),
        eventType: 'FINANCIAL_TRANSACTION',
      });
    }
  }

  activity.sort((a, b) => b.timestamp - a.timestamp);

  const testAccounts = classifiedUsers
    .filter((row) => row.classification === 'CONFIRMED_TEST')
    .map((row) => ({
      uid: row.user.id,
      email: String(row.user.email || ''),
      role: roleOf(row.user),
      fullName: String(row.user.fullName || ''),
      reasons: row.reasons,
    }));
  const manualReview = reviewUsers.map((row) => ({
    uid: row.user.id,
    email: String(row.user.email || ''),
    role: roleOf(row.user),
    fullName: String(row.user.fullName || ''),
    reasons: row.reasons,
  }));

  return {
    source: 'API',
    generatedAt: now,
    staleAfterMs: STALE_MS,
    timezone: 'Africa/Johannesburg',
    range,
    rangeLabel: window.rangeLabel,
    startMs: window.startMs,
    endMs: window.endMs,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    classification: {
      confirmedTestUsers: testAccounts.length,
      manualReviewUsers: manualReview.length,
      businessUsers: businessUsers.length,
      confirmedTestAccounts: testAccounts,
      manualReviewAccounts: manualReview,
      note: 'Confirmed test records are excluded from genuine business KPIs. No records were deleted. Manual-review accounts remain in totals until classified.',
    },
    metrics: {
      totalPassengers: connected(passengers.length, 'users.role=PASSENGER excluding confirmed test', now),
      totalDrivers: connected(drivers.length, 'users.role in DRIVER,ELITE_DRIVER excluding confirmed test', now),
      onlineDrivers: connected(
        onlineDrivers,
        'users.isOnline + lastHeartbeat within 5 minutes',
        now,
        'Online requires a heartbeat newer than 5 minutes. isOnline alone is not counted.'
      ),
      offlineDrivers: connected(Math.max(0, drivers.length - onlineDrivers), 'users driver accounts minus valid online heartbeats', now),
      suspendedDrivers: connected(suspendedDrivers, 'users driver suspension fields', now),
      pendingDrivers: connected(pendingDrivers, 'users.verificationStatus=PENDING', now),
      approvedDrivers: connected(approvedDrivers, 'users.verificationStatus=APPROVED', now),
      rejectedDrivers: connected(rejectedDrivers, 'users.verificationStatus=REJECTED', now),
      taxiDrivers: connected(taxiDrivers.length, 'users.role in TAXI_DRIVER,FLEET_DRIVER excluding confirmed test', now),
      fleetOwners: connected(fleetOwners.length, 'users.role=FLEET_OWNER excluding confirmed test', now),
      fleetVehicles: vehiclesRead.ok
        ? connected(vehiclesRead.docs.length, 'taxi_vehicles', now, 'Registered taxi/fleet vehicle records.')
        : failed('taxi_vehicles', now, vehiclesRead.error),
      verifiedFleetVehicles:
        verifiedVehicles == null
          ? failed('taxi_vehicles', now, vehiclesRead.ok ? 'unread' : vehiclesRead.error)
          : connected(verifiedVehicles, 'taxi_vehicles certification/verification fields', now),
      freshCertifiedVehicles:
        verifiedVehicles == null
          ? failed('taxi_vehicles', now, vehiclesRead.ok ? 'unread' : vehiclesRead.error)
          : connected(verifiedVehicles, 'taxi_vehicles certification fields', now),
      pendingInspections:
        pendingInspections == null
          ? failed('taxi_vehicles', now, vehiclesRead.ok ? 'unread' : vehiclesRead.error)
          : connected(pendingInspections, 'taxi_vehicles inspection fields', now),
      activeTrips: connected(activeTrips, 'trips.status in ACCEPTED,ARRIVED,IN_PROGRESS', now),
      searchingBookings: connected(searchingBookings, 'trips.status=REQUESTED', now),
      scheduledBookings: connected(scheduledBookings, 'trips.status=SCHEDULED', now),
      pendingBookingEdits: connected(pendingBookingEdits, 'trips.pendingEdit.status=PENDING_DRIVER_APPROVAL', now),
      pendingFareProposals: connected(pendingFareProposals, 'trips.pendingFareProposal', now),
      completedTrips: connected(completedTrips, `trips.status=COMPLETED in ${window.rangeLabel}`, now),
      cancelledTrips: connected(cancelledTrips, `trips.status=CANCELLED in ${window.rangeLabel}`, now),
      openComplaints:
        openComplaints == null
          ? failed('support_cases', now, casesRead.ok ? 'unread' : casesRead.error)
          : connected(openComplaints, 'support_cases open statuses', now),
      openSafetyIncidents:
        openSafety == null
          ? failed('safety_incidents', now, safetyRead.ok ? 'unread' : safetyRead.error)
          : connected(openSafety, 'safety_incidents open statuses', now),
      pendingDocumentReviews:
        pendingScans == null
          ? failed('elite_scans', now, scansRead.ok ? 'unread' : scansRead.error)
          : connected(pendingScans, 'elite_scans reviewStatus awaiting review', now),
      fraudFindingsOpen:
        openFindings == null
          ? failed('elite_shield_findings', now, findingsRead.ok ? 'unread' : findingsRead.error)
          : connected(openFindings, 'elite_shield_findings resolutionStatus OPEN', now),
      activeSubscriptions,
      revenueCents,
      completedTripFareCents,
      cashCollectedByDriverCents,
      pendingPayoutsCents,
      commissionCents,
    },
    financeBreakdown: allowFinance ? financeBreakdown : null,
    dailyTripSeries: Array.from(seriesMap.entries()).map(([dateLabel, counts]) => ({ dateLabel, ...counts })),
    recentActivity: activity.slice(0, 30),
    sources: {
      users: 'users',
      trips: 'trips',
      finance: allowFinance ? 'company_trip_financials + trips payment confirmation + withdrawals' : 'restricted',
      pulse: 'users, trips, elite_scans, safety_incidents, admin_audit_logs, company_trip_financials',
      taxiOperatorsReadable: operatorsRead.ok,
    },
  };
}
