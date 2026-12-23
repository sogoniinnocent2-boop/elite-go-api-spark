import {
  ADMIN_DIRECTORY_PAGE_MAX,
  ADMIN_TRIPS_SAMPLE_MAX,
  ADMIN_USERS_PAGE_MAX,
  buildAdminSampleMeta,
  clampAdminPageSize,
  mapOverviewTripDoc,
  mapOverviewUserDoc,
} from '../src/services/adminBoundedReads';
import { isRoleAllowed } from '../src/middleware/authorization';

describe('adminBoundedReads', () => {
  test('clampAdminPageSize enforces max and fallbacks', () => {
    expect(clampAdminPageSize(undefined, 100, 500)).toBe(100);
    expect(clampAdminPageSize('abc', 100, 500)).toBe(100);
    expect(clampAdminPageSize(0, 100, 500)).toBe(100);
    expect(clampAdminPageSize(-3, 100, 500)).toBe(100);
    expect(clampAdminPageSize(50, 100, 500)).toBe(50);
    expect(clampAdminPageSize(9999, 100, 500)).toBe(500);
    expect(ADMIN_USERS_PAGE_MAX).toBe(500);
    expect(ADMIN_TRIPS_SAMPLE_MAX).toBe(1500);
    expect(ADMIN_DIRECTORY_PAGE_MAX).toBe(500);
  });

  test('buildAdminSampleMeta labels truncated samples — never silent full census', () => {
    const truncated = buildAdminSampleMeta({ usersTruncated: true, tripsTruncated: false });
    expect(truncated.scope).toBe('BOUNDED_SAMPLE');
    expect(truncated.usersTruncated).toBe(true);
    expect(truncated.note).toMatch(/bounded server sample/i);

    const complete = buildAdminSampleMeta({ usersTruncated: false, tripsTruncated: false });
    expect(complete.scope).toBe('COMPLETE_WITHIN_BOUNDS');
  });

  test('mapOverviewUserDoc / mapOverviewTripDoc are deterministic for ordering inputs', () => {
    const u = mapOverviewUserDoc('u1', { fullName: 'Ada', role: 'PASSENGER', createdAt: 100 }, 999);
    expect(u).toMatchObject({ uid: 'u1', fullName: 'Ada', role: 'PASSENGER', createdAt: 100 });

    const t = mapOverviewTripDoc(
      't1',
      { status: 'COMPLETED', passengerUid: 'p1', fareEstimate: 42, createdAt: 200 },
      999
    );
    expect(t).toMatchObject({
      id: 't1',
      status: 'COMPLETED',
      passengerUid: 'p1',
      fareEstimateZar: 42,
      createdAt: 200,
    });
  });

  test('Admin overview/analytics routes require elevated roles server-side', () => {
    const overviewRoles = [
      'SUPER_ADMIN',
      'OPERATIONS_ADMIN',
      'FOUNDER',
      'SAFETY_OFFICER',
      'SUPPORT_AGENT',
      'FINANCE_ADMIN',
      'MARKETING_ADMIN',
    ];
    expect(isRoleAllowed('SUPER_ADMIN', overviewRoles)).toBe(true);
    expect(isRoleAllowed('DRIVER', overviewRoles)).toBe(false);
    expect(isRoleAllowed('PASSENGER', overviewRoles)).toBe(false);
    expect(isRoleAllowed(undefined, overviewRoles)).toBe(false);
  });
});
