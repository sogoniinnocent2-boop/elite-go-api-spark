/**
 * Admin dashboard overview metrics — server-side aggregation.
 * Keeps the Admin console off client Firestore reads (staging deny-all rules).
 */

export type OverviewDateRange = 'TODAY' | '7_DAYS' | '30_DAYS' | '90_DAYS' | 'ALL';

export interface OverviewRawUser {
  uid: string;
  fullName: string;
  email: string;
  role: string;
  verificationStatus?: string;
  isOnline?: boolean;
  lastHeartbeat?: number;
  createdAt: number;
}

export interface OverviewRawTrip {
  id: string;
  status: string;
  passengerUid: string;
  driverUid?: string | null;
  fareEstimateZar: number;
  createdAt: number;
  pickupAddress: string;
  destinationAddress: string;
}

export interface OverviewMetrics {
  totalPassengers: number;
  totalDrivers: number;
  approvedDrivers: number;
  pendingDrivers: number;
  rejectedDrivers: number;
  onlineDrivers: number;
  totalTrips: number;
  requestedTrips: number;
  acceptedTrips: number;
  activeTrips: number;
  completedTrips: number;
  cancelledTrips: number;
  estimatedCompletedTripValue: number;
  completionRate: number;
  cancellationRate: number;
}

export interface DailyTripStat {
  dateLabel: string;
  completed: number;
  cancelled: number;
  requested: number;
}

export interface LocationStat {
  name: string;
  count: number;
}

export interface ActivityItem {
  id: string;
  type: string;
  title: string;
  description: string;
  timestamp: number;
  statusColor: string;
}

export function resolveOverviewStartMs(dateRange: OverviewDateRange, nowMs = Date.now()): number {
  if (dateRange === 'ALL') return 0;
  if (dateRange === 'TODAY') {
    const today = new Date(nowMs);
    today.setHours(0, 0, 0, 0);
    return today.getTime();
  }
  const days = dateRange === '7_DAYS' ? 7 : dateRange === '30_DAYS' ? 30 : 90;
  return nowMs - days * 24 * 60 * 60 * 1000;
}

export function parseOverviewDateRange(raw: unknown): OverviewDateRange {
  const value = String(raw || '7_DAYS').trim().toUpperCase();
  if (value === 'TODAY' || value === '7_DAYS' || value === '30_DAYS' || value === '90_DAYS' || value === 'ALL') {
    return value;
  }
  return '7_DAYS';
}

export function buildAdminOverview(params: {
  users: OverviewRawUser[];
  trips: OverviewRawTrip[];
  dateRange: OverviewDateRange;
  nowMs?: number;
}): {
  metrics: OverviewMetrics;
  dailyStats: DailyTripStat[];
  topLocations: LocationStat[];
  recentActivities: ActivityItem[];
} {
  const now = params.nowMs ?? Date.now();
  const startTime = resolveOverviewStartMs(params.dateRange, now);
  const usersList = params.users;
  const tripsList = params.trips;
  const filteredTrips = tripsList.filter((t) => t.createdAt >= startTime);

  const passengers = usersList.filter((u) => u.role === 'PASSENGER');
  const drivers = usersList.filter((u) => u.role === 'DRIVER');
  const approvedDrivers = drivers.filter((d) => d.verificationStatus === 'APPROVED').length;
  const pendingDrivers = drivers.filter((d) => d.verificationStatus === 'PENDING').length;
  const rejectedDrivers = drivers.filter((d) => d.verificationStatus === 'REJECTED').length;

  const FIVE_MINUTES_MS = 5 * 60 * 1000;
  const onlineDrivers = drivers.filter((d) => {
    if (d.isOnline !== true) return false;
    if (d.lastHeartbeat) return now - d.lastHeartbeat <= FIVE_MINUTES_MS;
    return true;
  }).length;

  const totalTrips = filteredTrips.length;
  const requestedTrips = filteredTrips.filter((t) => t.status === 'REQUESTED').length;
  const acceptedTrips = filteredTrips.filter((t) => t.status === 'ACCEPTED').length;
  const activeTrips = filteredTrips.filter(
    (t) => t.status === 'ACCEPTED' || t.status === 'ARRIVED' || t.status === 'IN_PROGRESS'
  ).length;
  const completedTrips = filteredTrips.filter((t) => t.status === 'COMPLETED').length;
  const cancelledTrips = filteredTrips.filter((t) => t.status === 'CANCELLED').length;
  const completedTripsList = filteredTrips.filter((t) => t.status === 'COMPLETED');
  const estimatedCompletedTripValue = completedTripsList.reduce(
    (acc, t) => acc + (t.fareEstimateZar || 0),
    0
  );

  const metrics: OverviewMetrics = {
    totalPassengers: passengers.length,
    totalDrivers: drivers.length,
    approvedDrivers,
    pendingDrivers,
    rejectedDrivers,
    onlineDrivers,
    totalTrips,
    requestedTrips,
    acceptedTrips,
    activeTrips,
    completedTrips,
    cancelledTrips,
    estimatedCompletedTripValue,
    completionRate: totalTrips > 0 ? Math.round((completedTrips / totalTrips) * 100) : 0,
    cancellationRate: totalTrips > 0 ? Math.round((cancelledTrips / totalTrips) * 100) : 0,
  };

  const daysMap = new Map<string, { completed: number; cancelled: number; requested: number }>();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    daysMap.set(dateStr, { completed: 0, cancelled: 0, requested: 0 });
  }
  filteredTrips.forEach((t) => {
    const dateStr = new Date(t.createdAt).toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    });
    if (!daysMap.has(dateStr)) return;
    const item = daysMap.get(dateStr)!;
    if (t.status === 'COMPLETED') item.completed++;
    else if (t.status === 'CANCELLED') item.cancelled++;
    else item.requested++;
  });
  const dailyStats: DailyTripStat[] = Array.from(daysMap.entries()).map(([dateLabel, counts]) => ({
    dateLabel,
    ...counts,
  }));

  const locCounts = new Map<string, number>();
  const genericPlaceholders = new Set([
    'current gps location',
    'custom map pin',
    'pickup location',
    'destination',
    'n/a',
    '',
  ]);
  filteredTrips.forEach((t) => {
    for (const raw of [t.pickupAddress, t.destinationAddress]) {
      const cleanLoc = (raw || '').trim();
      if (!cleanLoc || genericPlaceholders.has(cleanLoc.toLowerCase())) continue;
      locCounts.set(cleanLoc, (locCounts.get(cleanLoc) || 0) + 1);
    }
  });
  const topLocations: LocationStat[] = Array.from(locCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const activities: ActivityItem[] = [];
  usersList
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
    .forEach((u) => {
      if (u.role === 'DRIVER') {
        activities.push({
          id: `u-${u.uid}`,
          type: 'REGISTRATION',
          title: `New Driver Registered: ${u.fullName}`,
          description: `Email: ${u.email} • Status: ${u.verificationStatus || 'PENDING'}`,
          timestamp: u.createdAt,
          statusColor:
            u.verificationStatus === 'APPROVED'
              ? 'emerald'
              : u.verificationStatus === 'REJECTED'
                ? 'red'
                : 'amber',
        });
      } else if (u.role === 'PASSENGER') {
        activities.push({
          id: `u-${u.uid}`,
          type: 'REGISTRATION',
          title: `New Passenger Registered: ${u.fullName}`,
          description: `Email: ${u.email}`,
          timestamp: u.createdAt,
          statusColor: 'blue',
        });
      }
    });

  tripsList
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
    .forEach((t) => {
      activities.push({
        id: `t-${t.id}`,
        type:
          t.status === 'COMPLETED'
            ? 'TRIP_COMPLETE'
            : t.status === 'CANCELLED'
              ? 'TRIP_CANCEL'
              : 'TRIP_REQUEST',
        title: `Trip ${t.status}: ${t.pickupAddress || 'Pickup'} → ${t.destinationAddress || 'Destination'}`,
        description: `Estimated Fare: R${(t.fareEstimateZar || 0).toFixed(2)} • Status: ${t.status}`,
        timestamp: t.createdAt,
        statusColor:
          t.status === 'COMPLETED' ? 'emerald' : t.status === 'CANCELLED' ? 'red' : 'purple',
      });
    });

  activities.sort((a, b) => b.timestamp - a.timestamp);
  return {
    metrics,
    dailyStats,
    topLocations,
    recentActivities: activities.slice(0, 8),
  };
}
