/**
 * Admin analytics aggregation — server-side so the console avoids client Firestore list reads.
 */

export type AnalyticsRange =
  | 'TODAY'
  | 'YESTERDAY'
  | '7_DAYS'
  | '30_DAYS'
  | '90_DAYS'
  | 'THIS_MONTH'
  | 'PREV_MONTH'
  | 'THIS_YEAR'
  | 'CUSTOM';

export interface AnalyticsFilters {
  range: AnalyticsRange;
  customFrom?: number;
  customTo?: number;
}

export interface AnalyticsFinanceSlice {
  available: boolean;
  forbidden: boolean;
  grossCents: number | null;
  commissionCents: number | null;
  pendingPayoutsCents: number | null;
  cashTrips: number | null;
  electronicTrips: number | null;
  note?: string;
}

export interface AnalyticsBundle {
  generatedAt: number;
  rangeLabel: string;
  startMs: number;
  endMs: number;
  passengers: {
    total: number;
    newInRange: number;
    activeInRange: number;
    suspended: number;
  };
  drivers: {
    total: number;
    online: number;
    offline: number;
    approved: number;
    pending: number;
    rejected: number;
    suspended: number;
    newInRange: number;
  };
  taxi: {
    taxiDrivers: number;
    fleetOwners: number;
    fleetDrivers: number;
    vehicles: number | null;
    vehiclesNote?: string;
    freshCertified: number | null;
    pendingInspections: number | null;
  };
  trips: {
    total: number;
    requested: number;
    accepted: number;
    active: number;
    completed: number;
    cancelled: number;
    completionRate: number;
    byService: Array<{ name: string; value: number }>;
    series: Array<{ dateLabel: string; completed: number; cancelled: number; requested: number }>;
  };
  registrationsSeries: Array<{ dateLabel: string; passengers: number; drivers: number }>;
  finance: AnalyticsFinanceSlice;
  drilldown: {
    recentTrips: Array<{ id: string; status: string; createdAt: number; service: string }>;
    recentDrivers: Array<{ id: string; name: string; status: string; createdAt: number }>;
    recentPassengers: Array<{ id: string; name: string; status: string; createdAt: number }>;
  };
}

type Doc = { id: string } & Record<string, unknown>;

export function tsMillis(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (raw && typeof raw === 'object' && 'seconds' in (raw as object)) {
    return Number((raw as { seconds: number }).seconds) * 1000;
  }
  return 0;
}

function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x.getTime();
}

function dayLabel(ms: number) {
  return new Date(ms).toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short' });
}

function serviceName(data: Record<string, unknown>): string {
  const raw =
    data.serviceCategory || data.category || data.rideType || data.product || data.serviceType || 'Unspecified';
  return String(raw);
}

export function parseAnalyticsRange(raw: unknown): AnalyticsRange {
  const value = String(raw || '7_DAYS').trim().toUpperCase();
  const allowed: AnalyticsRange[] = [
    'TODAY',
    'YESTERDAY',
    '7_DAYS',
    '30_DAYS',
    '90_DAYS',
    'THIS_MONTH',
    'PREV_MONTH',
    'THIS_YEAR',
    'CUSTOM',
  ];
  return (allowed as string[]).includes(value) ? (value as AnalyticsRange) : '7_DAYS';
}

export function resolveAnalyticsWindow(filters: AnalyticsFilters): {
  startMs: number;
  endMs: number;
  rangeLabel: string;
} {
  const now = Date.now();
  const endMs = filters.customTo && filters.range === 'CUSTOM' ? filters.customTo : now;
  let startMs = 0;
  let rangeLabel: string = filters.range;

  const startToday = startOfDay(new Date(now));
  switch (filters.range) {
    case 'TODAY':
      startMs = startToday;
      rangeLabel = 'Today';
      break;
    case 'YESTERDAY': {
      const y = new Date(startToday);
      y.setDate(y.getDate() - 1);
      startMs = y.getTime();
      return { startMs, endMs: startToday - 1, rangeLabel: 'Yesterday' };
    }
    case '7_DAYS':
      startMs = now - 7 * 86400000;
      rangeLabel = 'Last 7 days';
      break;
    case '30_DAYS':
      startMs = now - 30 * 86400000;
      rangeLabel = 'Last 30 days';
      break;
    case '90_DAYS':
      startMs = now - 90 * 86400000;
      rangeLabel = 'Last 90 days';
      break;
    case 'THIS_MONTH': {
      const d = new Date(now);
      startMs = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      rangeLabel = 'This month';
      break;
    }
    case 'PREV_MONTH': {
      const d = new Date(now);
      const start = new Date(d.getFullYear(), d.getMonth() - 1, 1);
      const end = new Date(d.getFullYear(), d.getMonth(), 1).getTime() - 1;
      return { startMs: start.getTime(), endMs: end, rangeLabel: 'Previous month' };
    }
    case 'THIS_YEAR': {
      const d = new Date(now);
      startMs = new Date(d.getFullYear(), 0, 1).getTime();
      rangeLabel = 'This year';
      break;
    }
    case 'CUSTOM':
      startMs = typeof filters.customFrom === 'number' ? filters.customFrom : now - 7 * 86400000;
      rangeLabel = 'Custom';
      break;
    default:
      startMs = now - 7 * 86400000;
      rangeLabel = 'Last 7 days';
  }
  return { startMs, endMs, rangeLabel };
}

export function buildAnalyticsBundle(params: {
  users: Doc[];
  trips: Doc[];
  vehicles: Doc[] | null;
  filters: AnalyticsFilters;
  finance: AnalyticsFinanceSlice;
  nowMs?: number;
}): AnalyticsBundle {
  const { startMs, endMs, rangeLabel } = resolveAnalyticsWindow(params.filters);
  const now = params.nowMs ?? Date.now();
  const FIVE_MIN = 5 * 60 * 1000;
  const users = params.users;
  const trips = params.trips;
  const vehicles = params.vehicles;

  const passengers = users.filter((u) => u.role === 'PASSENGER');
  const drivers = users.filter((u) => u.role === 'DRIVER' || u.role === 'ELITE_DRIVER');
  const taxiDrivers = users.filter((u) => u.role === 'TAXI_DRIVER');
  const fleetOwners = users.filter((u) => u.role === 'FLEET_OWNER');
  const fleetDrivers = users.filter((u) => u.role === 'FLEET_DRIVER');

  const inRange = (ms: number) => ms >= startMs && ms <= endMs;
  const tripsInRange = trips.filter((t) => inRange(tsMillis(t.createdAt)));

  const onlineDrivers = drivers.filter((d) => {
    if (d.isOnline !== true) return false;
    const hb = tsMillis(d.lastHeartbeat);
    return hb ? now - hb <= FIVE_MIN : true;
  }).length;

  const passengerUidsWithTrips = new Set(
    tripsInRange.map((t) => String(t.passengerUid || '')).filter(Boolean)
  );

  const serviceMap = new Map<string, number>();
  tripsInRange.forEach((t) => {
    const name = serviceName(t);
    serviceMap.set(name, (serviceMap.get(name) || 0) + 1);
  });

  const seriesMap = new Map<string, { completed: number; cancelled: number; requested: number }>();
  const regMap = new Map<string, { passengers: number; drivers: number }>();
  const days = Math.min(31, Math.max(1, Math.ceil((endMs - startMs) / 86400000) || 7));
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(endMs);
    d.setDate(d.getDate() - i);
    const label = dayLabel(startOfDay(d));
    seriesMap.set(label, { completed: 0, cancelled: 0, requested: 0 });
    regMap.set(label, { passengers: 0, drivers: 0 });
  }
  tripsInRange.forEach((t) => {
    const label = dayLabel(tsMillis(t.createdAt));
    const bucket = seriesMap.get(label);
    if (!bucket) return;
    if (t.status === 'COMPLETED') bucket.completed += 1;
    else if (t.status === 'CANCELLED') bucket.cancelled += 1;
    else bucket.requested += 1;
  });
  passengers.forEach((p) => {
    const created = tsMillis(p.createdAt);
    if (!inRange(created)) return;
    const bucket = regMap.get(dayLabel(created));
    if (bucket) bucket.passengers += 1;
  });
  drivers.forEach((d) => {
    const created = tsMillis(d.createdAt);
    if (!inRange(created)) return;
    const bucket = regMap.get(dayLabel(created));
    if (bucket) bucket.drivers += 1;
  });

  const completed = tripsInRange.filter((t) => t.status === 'COMPLETED').length;
  const cancelled = tripsInRange.filter((t) => t.status === 'CANCELLED').length;
  const total = tripsInRange.length;

  const freshCertified = vehicles
    ? vehicles.filter((v) => {
        const cert = String(v.freshCertificationStatus || v.certificationStatus || '').toUpperCase();
        return (
          cert === 'CERTIFIED' ||
          cert === 'FRESH_CERTIFIED' ||
          cert === 'APPROVED' ||
          v.freshCertified === true
        );
      }).length
    : null;
  const pendingInspections = vehicles
    ? vehicles.filter((v) => {
        const cert = String(v.freshCertificationStatus || v.inspectionStatus || '').toUpperCase();
        return ['PENDING', 'SUBMITTED', 'AWAITING_REVIEW', 'UNDER_REVIEW'].includes(cert);
      }).length
    : null;

  return {
    generatedAt: now,
    rangeLabel,
    startMs,
    endMs,
    passengers: {
      total: passengers.length,
      newInRange: passengers.filter((p) => inRange(tsMillis(p.createdAt))).length,
      activeInRange: passengerUidsWithTrips.size,
      suspended: passengers.filter(
        (p) => p.status === 'SUSPENDED' || p.accountStatus === 'SUSPENDED'
      ).length,
    },
    drivers: {
      total: drivers.length,
      online: onlineDrivers,
      offline: Math.max(0, drivers.length - onlineDrivers),
      approved: drivers.filter((d) => d.verificationStatus === 'APPROVED').length,
      pending: drivers.filter((d) => d.verificationStatus === 'PENDING').length,
      rejected: drivers.filter((d) => d.verificationStatus === 'REJECTED').length,
      suspended: drivers.filter(
        (d) =>
          d.accountStatus === 'SUSPENDED' ||
          d.status === 'SUSPENDED' ||
          d.verificationStatus === 'SUSPENDED'
      ).length,
      newInRange: drivers.filter((d) => inRange(tsMillis(d.createdAt))).length,
    },
    taxi: {
      taxiDrivers: taxiDrivers.length,
      fleetOwners: fleetOwners.length,
      fleetDrivers: fleetDrivers.length,
      vehicles: vehicles ? vehicles.length : null,
      vehiclesNote: vehicles ? undefined : 'taxi_vehicles collection not readable in this session',
      freshCertified,
      pendingInspections,
    },
    trips: {
      total,
      requested: tripsInRange.filter((t) => t.status === 'REQUESTED').length,
      accepted: tripsInRange.filter((t) => t.status === 'ACCEPTED').length,
      active: tripsInRange.filter((t) =>
        ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(String(t.status))
      ).length,
      completed,
      cancelled,
      completionRate: total > 0 ? Math.round((completed / total) * 100) : 0,
      byService: Array.from(serviceMap.entries())
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 12),
      series: Array.from(seriesMap.entries()).map(([dateLabel, counts]) => ({ dateLabel, ...counts })),
    },
    registrationsSeries: Array.from(regMap.entries()).map(([dateLabel, counts]) => ({
      dateLabel,
      ...counts,
    })),
    finance: params.finance,
    drilldown: {
      recentTrips: tripsInRange
        .slice()
        .sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt))
        .slice(0, 25)
        .map((t) => ({
          id: t.id,
          status: String(t.status || 'UNKNOWN'),
          createdAt: tsMillis(t.createdAt),
          service: serviceName(t),
        })),
      recentDrivers: drivers
        .filter((d) => inRange(tsMillis(d.createdAt)))
        .sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt))
        .slice(0, 25)
        .map((d) => ({
          id: d.id,
          name: String(d.fullName || d.email || d.id),
          status: String(d.verificationStatus || d.accountStatus || 'UNKNOWN'),
          createdAt: tsMillis(d.createdAt),
        })),
      recentPassengers: passengers
        .filter((p) => inRange(tsMillis(p.createdAt)))
        .sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt))
        .slice(0, 25)
        .map((p) => ({
          id: p.id,
          name: String(p.fullName || p.email || p.id),
          status: String(p.status || p.accountStatus || 'ACTIVE'),
          createdAt: tsMillis(p.createdAt),
        })),
    },
  };
}
