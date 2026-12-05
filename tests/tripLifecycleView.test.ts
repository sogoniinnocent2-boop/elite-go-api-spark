import { deriveLifecycleStage } from '../src/services/tripLifecycleView';

describe('trip lifecycle stage mapper', () => {
  test('maps reserved scheduled assignment to waiting live dispatch', () => {
    expect(
      deriveLifecycleStage({
        status: 'SCHEDULED',
        assignmentStatus: 'RESERVED',
        driverUid: 'd1',
      })
    ).toBe('WAITING_LIVE_DISPATCH');
  });

  test('maps accepted/live to driver en route', () => {
    expect(
      deriveLifecycleStage({
        status: 'ACCEPTED',
        assignmentStatus: 'LIVE',
        driverUid: 'd1',
      })
    ).toBe('DRIVER_EN_ROUTE');
  });

  test('maps in-progress/completed/cancelled terminal states', () => {
    expect(deriveLifecycleStage({ status: 'IN_PROGRESS' })).toBe('IN_PROGRESS');
    expect(deriveLifecycleStage({ status: 'COMPLETED' })).toBe('COMPLETED');
    expect(deriveLifecycleStage({ status: 'CANCELLED' })).toBe('CANCELLED');
  });
});

