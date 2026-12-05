import {
  evaluateCancelPolicy,
  evaluateEditPolicy,
  evaluateFareProposalPolicy,
  resolveBookingProduct,
  type BookingProduct,
} from '../src/services/bookingProductPolicy';

const RIDE_PRODUCTS: BookingProduct[] = ['RIDE_NOW', 'SCHEDULED', 'SHARE', 'CITY_TO_CITY'];
const PARCEL_PRODUCTS: BookingProduct[] = ['ELITE_SEND', 'ELITE_COURIER'];

describe('booking product matrix — unauthorized and race-safe gates', () => {
  test.each(RIDE_PRODUCTS)('%s rejects wrong passenger edit/cancel', (product) => {
    expect(
      evaluateEditPolicy({
        product,
        status: 'REQUESTED',
        actorRole: 'PASSENGER',
        actorUid: 'intruder',
        ownerUid: 'owner',
        requestedFields: ['destination'],
      }).allowed
    ).toBe(false);
    expect(
      evaluateCancelPolicy({
        product,
        status: 'REQUESTED',
        actorRole: 'PASSENGER',
        actorUid: 'intruder',
        ownerUid: 'owner',
      }).allowed
    ).toBe(false);
  });

  test.each(RIDE_PRODUCTS)('%s blocks second edit while one is pending', (product) => {
    const d = evaluateEditPolicy({
      product,
      status: 'ACCEPTED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: 'd1',
      requestedFields: ['destination'],
      hasPendingEdit: true,
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('EDIT_PENDING');
  });

  test.each(RIDE_PRODUCTS)('%s passenger cannot cancel after start', (product) => {
    expect(
      evaluateCancelPolicy({
        product,
        status: 'IN_PROGRESS',
        actorRole: 'PASSENGER',
        actorUid: 'p1',
        ownerUid: 'p1',
        driverUid: 'd1',
      }).code
    ).toBe('CANCEL_STATUS');
  });

  test.each(RIDE_PRODUCTS)('%s rejects fare proposal after accept', (product) => {
    expect(
      evaluateFareProposalPolicy({
        product,
        status: 'ACCEPTED',
        originalFareZar: 120,
        proposedFareZar: 90,
        hasAcceptedDriver: true,
      }).code
    ).toBe('FARE_PROPOSAL_STATUS');
  });

  test.each(PARCEL_PRODUCTS)('%s remains distinct from ride fare negotiation', (product) => {
    expect(resolveBookingProduct({ serviceLine: product })).toBe(product);
    expect(
      evaluateFareProposalPolicy({
        product,
        status: 'SEARCHING_FOR_DRIVER',
        originalFareZar: 80,
        proposedFareZar: 60,
      }).code
    ).toBe('FARE_PROPOSAL_UNSUPPORTED');
  });

  test.each(PARCEL_PRODUCTS)('%s blocks cancel after collection and driver cancel', (product) => {
    expect(
      evaluateCancelPolicy({
        product,
        status: 'IN_TRANSIT',
        actorRole: 'PASSENGER',
        actorUid: 'p1',
        ownerUid: 'p1',
      }).code
    ).toBe('CANCEL_AFTER_COLLECTION');
    expect(
      evaluateCancelPolicy({
        product,
        status: 'DRIVER_ASSIGNED',
        actorRole: 'DRIVER',
        actorUid: 'd1',
        driverUid: 'd1',
        ownerUid: 'p1',
      }).code
    ).toBe('CANCEL_DRIVER_PARCEL');
  });

  test('wrong driver cannot cancel an assigned Ride Now trip', () => {
    expect(
      evaluateCancelPolicy({
        product: 'RIDE_NOW',
        status: 'ACCEPTED',
        actorRole: 'DRIVER',
        actorUid: 'other',
        driverUid: 'assigned',
        ownerUid: 'p1',
      }).code
    ).toBe('CANCEL_DRIVER_MISMATCH');
  });

  test('duplicate fare proposal below min remains rejected for all ride products', () => {
    for (const product of RIDE_PRODUCTS) {
      expect(
        evaluateFareProposalPolicy({
          product,
          status: 'REQUESTED',
          originalFareZar: 100,
          proposedFareZar: 10,
          minFareZar: 70,
        }).code
      ).toBe('FARE_PROPOSAL_BELOW_MIN');
    }
  });
});
