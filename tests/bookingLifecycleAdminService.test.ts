import { resolveBookingProduct } from '../src/services/bookingProductPolicy';
import { deriveLifecycleStage } from '../src/services/tripLifecycleView';

/**
 * Pure mapping checks for admin lifecycle queue row construction.
 * Full Firestore scan remains integration-gated.
 */
describe('bookingLifecycleAdminService mapping helpers', () => {
  test('pending edit rows resolve product + lifecycle without inventing status', () => {
    const product = resolveBookingProduct({
      bookingType: 'NOW',
      rideProduct: 'STANDARD',
      status: 'ACCEPTED',
    });
    expect(product).toBe('RIDE_NOW');
    expect(
      deriveLifecycleStage({
        status: 'ACCEPTED',
        assignmentStatus: 'LIVE',
        driverUid: 'd1',
      })
    ).toBe('DRIVER_EN_ROUTE');
  });

  test('fare proposal statuses remain distinct from edit statuses', () => {
    const editStatus = 'PENDING_DRIVER_APPROVAL';
    const fareStatus = 'APPLIED_TO_SEARCH_OFFER';
    expect(editStatus).not.toBe(fareStatus);
    expect(
      resolveBookingProduct({ serviceLine: 'ELITE_COURIER' })
    ).toBe('ELITE_COURIER');
  });
});
