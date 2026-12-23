import {
  buildAdminOverview,
  parseOverviewDateRange,
  resolveOverviewStartMs,
} from '../src/services/adminOverviewService';

describe('adminOverviewService', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');

  it('parses known ranges and defaults unknown values', () => {
    expect(parseOverviewDateRange('TODAY')).toBe('TODAY');
    expect(parseOverviewDateRange('90_days')).toBe('90_DAYS');
    expect(parseOverviewDateRange('nope')).toBe('7_DAYS');
  });

  it('resolves start timestamps for date ranges', () => {
    expect(resolveOverviewStartMs('ALL', nowMs)).toBe(0);
    expect(resolveOverviewStartMs('7_DAYS', nowMs)).toBe(nowMs - 7 * 24 * 60 * 60 * 1000);
  });

  it('aggregates passengers, drivers, online heartbeats and trip value', () => {
    const overview = buildAdminOverview({
      nowMs,
      dateRange: '7_DAYS',
      users: [
        {
          uid: 'p1',
          fullName: 'Ada',
          email: 'ada@example.com',
          role: 'PASSENGER',
          createdAt: nowMs - 1000,
        },
        {
          uid: 'd1',
          fullName: 'Biko',
          email: 'biko@example.com',
          role: 'DRIVER',
          verificationStatus: 'APPROVED',
          isOnline: true,
          lastHeartbeat: nowMs - 60_000,
          createdAt: nowMs - 2000,
        },
        {
          uid: 'd2',
          fullName: 'Stale',
          email: 'stale@example.com',
          role: 'DRIVER',
          verificationStatus: 'PENDING',
          isOnline: true,
          lastHeartbeat: nowMs - 10 * 60_000,
          createdAt: nowMs - 3000,
        },
      ],
      trips: [
        {
          id: 't1',
          status: 'COMPLETED',
          passengerUid: 'p1',
          driverUid: 'd1',
          fareEstimateZar: 20,
          createdAt: nowMs - 1000,
          pickupAddress: 'Sandton',
          destinationAddress: 'Rosebank',
        },
        {
          id: 't2',
          status: 'CANCELLED',
          passengerUid: 'p1',
          driverUid: null,
          fareEstimateZar: 15,
          createdAt: nowMs - 2000,
          pickupAddress: 'Sandton',
          destinationAddress: 'Midrand',
        },
        {
          id: 't-old',
          status: 'COMPLETED',
          passengerUid: 'p1',
          driverUid: 'd1',
          fareEstimateZar: 99,
          createdAt: nowMs - 30 * 24 * 60 * 60 * 1000,
          pickupAddress: 'Old Town',
          destinationAddress: 'Somewhere',
        },
      ],
    });

    expect(overview.metrics.totalPassengers).toBe(1);
    expect(overview.metrics.totalDrivers).toBe(2);
    expect(overview.metrics.approvedDrivers).toBe(1);
    expect(overview.metrics.pendingDrivers).toBe(1);
    expect(overview.metrics.onlineDrivers).toBe(1);
    expect(overview.metrics.totalTrips).toBe(2);
    expect(overview.metrics.completedTrips).toBe(1);
    expect(overview.metrics.cancelledTrips).toBe(1);
    expect(overview.metrics.estimatedCompletedTripValue).toBe(20);
    expect(overview.metrics.completionRate).toBe(50);
    expect(overview.topLocations[0]?.name).toBe('Sandton');
    expect(overview.recentActivities.length).toBeGreaterThan(0);
  });
});
