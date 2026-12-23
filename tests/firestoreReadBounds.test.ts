import {
  DRIVER_ACTIVE_PASSENGER_TRIP_QUERY_LIMIT,
  DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES,
  ELITE_SEND_ACTIVE_DOCS_MAX,
  ELITE_SEND_ACTIVE_STATUSES,
  IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE,
  JOURNEY_BOOKINGS_PER_JOURNEY_MAX,
  clampIdentityMigrationPageSize,
  filterActiveEliteSendDocs,
  hasActivePassengerTripStatus,
  isLastMigrationPage,
} from '../src/services/firestoreReadBounds';
import { JOURNEY_BOOKINGS_READ_MAX, ELITE_RIDES_CONFIG } from '../src/services/driverJourneyService';
import { VAULT_SLOTS } from '../src/services/driverIntelligenceService';
import { isRoleAllowed } from '../src/middleware/authorization';

describe('firestoreReadBounds (PHASE 2.8)', () => {
  test('Elite Send active filter ignores completed/cancelled history', () => {
    expect(ELITE_SEND_ACTIVE_DOCS_MAX).toBe(40);
    expect(ELITE_SEND_ACTIVE_STATUSES).toContain('IN_TRANSIT');
    const docs = filterActiveEliteSendDocs([
      { id: 'a', data: () => ({ status: 'IN_TRANSIT' }) },
      { id: 'b', data: () => ({ status: 'DELIVERED' }) },
      { id: 'c', data: () => ({ status: 'CANCELLED' }) },
      { id: 'd', data: () => ({ status: 'COLLECTED' }) },
    ]);
    expect(docs.map((d) => d.id)).toEqual(['a', 'd']);
  });

  test('active passenger trip gate uses live statuses only', () => {
    expect(DRIVER_ACTIVE_PASSENGER_TRIP_QUERY_LIMIT).toBe(10);
    expect(hasActivePassengerTripStatus(['COMPLETED', 'CANCELLED'])).toBe(false);
    expect(hasActivePassengerTripStatus(['REQUESTED', 'ACCEPTED'])).toBe(true);
    expect(DRIVER_ACTIVE_PASSENGER_TRIP_STATUSES).toEqual(['ACCEPTED', 'ARRIVED', 'IN_PROGRESS']);
  });

  test('journey booking bound exceeds seat capacity and refuses silent total corruption', () => {
    expect(JOURNEY_BOOKINGS_READ_MAX).toBe(100);
    expect(JOURNEY_BOOKINGS_PER_JOURNEY_MAX).toBe(100);
    expect(JOURNEY_BOOKINGS_READ_MAX).toBeGreaterThan(ELITE_RIDES_CONFIG.maxSeats);
  });

  test('identity migration pages are complete when short; page size clamped', () => {
    expect(clampIdentityMigrationPageSize(undefined)).toBe(IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE);
    expect(clampIdentityMigrationPageSize(0)).toBe(IDENTITY_MIGRATION_DEFAULT_PAGE_SIZE);
    expect(clampIdentityMigrationPageSize(50)).toBe(50);
    expect(clampIdentityMigrationPageSize(9999)).toBe(500);
    expect(isLastMigrationPage(200, 199)).toBe(true);
    expect(isLastMigrationPage(200, 200)).toBe(false);
    expect(isLastMigrationPage(200, 0)).toBe(true);
  });

  test('verificationStudio vault slots are a finite known set for getAll', () => {
    expect(VAULT_SLOTS.length).toBeGreaterThanOrEqual(8);
    expect(VAULT_SLOTS).toContain('LICENCE');
    expect(new Set(VAULT_SLOTS).size).toBe(VAULT_SLOTS.length);
  });

  test('empty / missing docs do not invent active state', () => {
    expect(filterActiveEliteSendDocs([])).toEqual([]);
    expect(hasActivePassengerTripStatus([])).toBe(false);
  });

  test('Admin finance reconciliation remains role-gated conceptually', () => {
    expect(isRoleAllowed('SUPER_ADMIN', ['SUPER_ADMIN', 'FOUNDER', 'FINANCE_ADMIN'])).toBe(true);
    expect(isRoleAllowed('DRIVER', ['SUPER_ADMIN', 'FOUNDER', 'FINANCE_ADMIN'])).toBe(false);
  });
});
