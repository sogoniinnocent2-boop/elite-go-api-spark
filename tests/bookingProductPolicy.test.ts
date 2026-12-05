import {
  evaluateCancelPolicy,
  evaluateEditPolicy,
  evaluateFareProposalPolicy,
  evaluateFareIncreasePolicy,
  suggestFareIncreaseSteps,
  productPolicySummary,
  resolveBookingProduct,
} from '../src/services/bookingProductPolicy';

describe('bookingProductPolicy — product identity', () => {
  test('resolves all six products distinctly', () => {
    expect(resolveBookingProduct({ bookingType: 'NOW', rideProduct: 'STANDARD' })).toBe('RIDE_NOW');
    expect(resolveBookingProduct({ bookingType: 'SCHEDULED', status: 'SCHEDULED' })).toBe('SCHEDULED');
    expect(resolveBookingProduct({ rideProduct: 'SHARE' })).toBe('SHARE');
    expect(resolveBookingProduct({ rideProduct: 'CITY_TO_CITY' })).toBe('CITY_TO_CITY');
    expect(resolveBookingProduct({ serviceLine: 'ELITE_SEND' })).toBe('ELITE_SEND');
    expect(resolveBookingProduct({ serviceLine: 'ELITE_COURIER' })).toBe('ELITE_COURIER');
  });

  test('summaries keep parcel vs ride identities separate', () => {
    expect(productPolicySummary('RIDE_NOW').identity).toBe('RIDE');
    expect(productPolicySummary('ELITE_SEND').identity).toBe('PARCEL');
    expect(productPolicySummary('ELITE_COURIER').fareProposalWhileSearching).toBe(false);
    expect(productPolicySummary('SCHEDULED').driverCancelUsesRematch).toBe(true);
  });
});

describe('bookingProductPolicy — edit rules', () => {
  test('Ride Now owner can edit destination while REQUESTED without driver approval', () => {
    const d = evaluateEditPolicy({
      product: 'RIDE_NOW',
      status: 'REQUESTED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: null,
      requestedFields: ['destination'],
    });
    expect(d.allowed).toBe(true);
    expect(d.requiresDriverApproval).toBe(false);
    expect(d.requiresFareRecalc).toBe(true);
  });

  test('Scheduled material edit with assigned driver requires approval', () => {
    const d = evaluateEditPolicy({
      product: 'SCHEDULED',
      status: 'SCHEDULED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: 'd1',
      requestedFields: ['scheduledFor', 'destination'],
    });
    expect(d.allowed).toBe(true);
    expect(d.requiresDriverApproval).toBe(true);
  });

  test('Share blocks conflicting pending edit', () => {
    const d = evaluateEditPolicy({
      product: 'SHARE',
      status: 'REQUESTED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      requestedFields: ['seatsRequested'],
      hasPendingEdit: true,
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('EDIT_PENDING');
  });

  test('City-to-City ARRIVED only allows pickupLocation', () => {
    const ok = evaluateEditPolicy({
      product: 'CITY_TO_CITY',
      status: 'ARRIVED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: 'd1',
      requestedFields: ['pickupLocation'],
    });
    expect(ok.allowed).toBe(true);
    const denied = evaluateEditPolicy({
      product: 'CITY_TO_CITY',
      status: 'ARRIVED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: 'd1',
      requestedFields: ['destination'],
    });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('EDIT_FIELD_DENIED');
  });

  test('Elite Send forbids deliveryAddress edit after driver assigned', () => {
    const d = evaluateEditPolicy({
      product: 'ELITE_SEND',
      status: 'DRIVER_ASSIGNED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      driverUid: 'd1',
      requestedFields: ['deliveryAddress'],
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('EDIT_FIELD_DENIED');
  });

  test('Elite Courier allows collectionAddress edit before collection', () => {
    const d = evaluateEditPolicy({
      product: 'ELITE_COURIER',
      status: 'SEARCHING_FOR_DRIVER',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      requestedFields: ['collectionAddress', 'recipientName'],
    });
    expect(d.allowed).toBe(true);
    expect(d.requiresDriverApproval).toBe(false);
  });

  test('unauthorized passenger cannot edit', () => {
    const d = evaluateEditPolicy({
      product: 'RIDE_NOW',
      status: 'REQUESTED',
      actorRole: 'PASSENGER',
      actorUid: 'intruder',
      ownerUid: 'p1',
      requestedFields: ['destination'],
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('EDIT_OWNERSHIP');
  });
});

describe('bookingProductPolicy — cancel rules', () => {
  test.each(['RIDE_NOW', 'SCHEDULED', 'SHARE', 'CITY_TO_CITY'] as const)(
    '%s passenger can cancel before start',
    (product) => {
      const d = evaluateCancelPolicy({
        product,
        status: product === 'SCHEDULED' ? 'SCHEDULED' : 'REQUESTED',
        actorRole: 'PASSENGER',
        actorUid: 'p1',
        ownerUid: 'p1',
      });
      expect(d.allowed).toBe(true);
      expect(d.feePolicy?.autoFeeZar).toBe(0);
    }
  );

  test('passenger cannot cancel after trip started', () => {
    const d = evaluateCancelPolicy({
      product: 'RIDE_NOW',
      status: 'IN_PROGRESS',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('CANCEL_STATUS');
  });

  test('scheduled driver cancel signals rematch notifications', () => {
    const d = evaluateCancelPolicy({
      product: 'SCHEDULED',
      status: 'SCHEDULED',
      actorRole: 'DRIVER',
      actorUid: 'd1',
      ownerUid: 'p1',
      driverUid: 'd1',
      assignmentStatus: 'RESERVED',
    });
    expect(d.allowed).toBe(true);
    expect(d.notifyEvents).toContain('TRIP_CANCELLED_REMATCH');
  });

  test('wrong driver cannot cancel', () => {
    const d = evaluateCancelPolicy({
      product: 'RIDE_NOW',
      status: 'ACCEPTED',
      actorRole: 'DRIVER',
      actorUid: 'd2',
      driverUid: 'd1',
      ownerUid: 'p1',
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('CANCEL_DRIVER_MISMATCH');
  });

  test('Elite Send cancel blocked after collection', () => {
    const d = evaluateCancelPolicy({
      product: 'ELITE_SEND',
      status: 'COLLECTED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('CANCEL_AFTER_COLLECTION');
  });

  test('Elite Courier cancel represents sandbox void/refund eligibility without claiming live pay', () => {
    const voided = evaluateCancelPolicy({
      product: 'ELITE_COURIER',
      status: 'SEARCHING_FOR_DRIVER',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      paymentStatus: 'SANDBOX_AUTHORIZED',
    });
    expect(voided.allowed).toBe(true);
    expect(voided.feePolicy?.refundRepresentation).toBe('SANDBOX_VOID_ELIGIBLE');

    const refund = evaluateCancelPolicy({
      product: 'ELITE_COURIER',
      status: 'DRIVER_ASSIGNED',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      paymentStatus: 'SANDBOX_AUTHORIZED',
    });
    expect(refund.allowed).toBe(true);

    const captured = evaluateCancelPolicy({
      product: 'ELITE_COURIER',
      status: 'DRIVER_ARRIVING',
      actorRole: 'PASSENGER',
      actorUid: 'p1',
      ownerUid: 'p1',
      paymentStatus: 'SANDBOX_CAPTURED',
    });
    expect(captured.feePolicy?.refundRepresentation).toBe('SANDBOX_REFUND_ELIGIBLE');
  });

  test('drivers cannot cancel parcel products', () => {
    const d = evaluateCancelPolicy({
      product: 'ELITE_SEND',
      status: 'DRIVER_ASSIGNED',
      actorRole: 'DRIVER',
      actorUid: 'd1',
      driverUid: 'd1',
      ownerUid: 'p1',
    });
    expect(d.allowed).toBe(false);
    expect(d.code).toBe('CANCEL_DRIVER_PARCEL');
  });
});

describe('bookingProductPolicy — fare proposal', () => {
  test('allows lower proposal while Ride Now is searching', () => {
    const d = evaluateFareProposalPolicy({
      product: 'RIDE_NOW',
      status: 'REQUESTED',
      originalFareZar: 100,
      proposedFareZar: 80,
      minFareZar: 70,
    });
    expect(d.allowed).toBe(true);
  });

  test('rejects zero/negative/below-min and post-accept silent changes', () => {
    expect(
      evaluateFareProposalPolicy({
        product: 'SHARE',
        status: 'REQUESTED',
        originalFareZar: 100,
        proposedFareZar: 0,
      }).code
    ).toBe('FARE_PROPOSAL_INVALID');
    expect(
      evaluateFareProposalPolicy({
        product: 'CITY_TO_CITY',
        status: 'REQUESTED',
        originalFareZar: 200,
        proposedFareZar: 50,
        minFareZar: 140,
      }).code
    ).toBe('FARE_PROPOSAL_BELOW_MIN');
    expect(
      evaluateFareProposalPolicy({
        product: 'RIDE_NOW',
        status: 'ACCEPTED',
        originalFareZar: 100,
        proposedFareZar: 80,
        hasAcceptedDriver: true,
      }).code
    ).toBe('FARE_PROPOSAL_STATUS');
    expect(
      evaluateFareProposalPolicy({
        product: 'ELITE_COURIER',
        status: 'SEARCHING_FOR_DRIVER',
        originalFareZar: 90,
        proposedFareZar: 70,
      }).code
    ).toBe('FARE_PROPOSAL_UNSUPPORTED');
  });
});

describe('bookingProductPolicy — fare increase', () => {
  test('allows higher Ride Now offer while searching',
    () => {
      const d = evaluateFareIncreasePolicy({
        product: 'RIDE_NOW',
        status: 'REQUESTED',
        currentOfferZar: 100,
        increasedOfferZar: 125,
      });
      expect(d.allowed).toBe(true);
      expect(d.notifyEvents).toContain('FARE_OFFER_INCREASED');
    }
  );

  test('rejects decrease, accepted lock, scheduled and parcels', () => {
    expect(
      evaluateFareIncreasePolicy({
        product: 'RIDE_NOW',
        status: 'REQUESTED',
        currentOfferZar: 100,
        increasedOfferZar: 90,
      }).code
    ).toBe('FARE_INCREASE_NOT_HIGHER');
    expect(
      evaluateFareIncreasePolicy({
        product: 'RIDE_NOW',
        status: 'ACCEPTED',
        currentOfferZar: 100,
        increasedOfferZar: 130,
        hasAcceptedDriver: true,
      }).code
    ).toBe('FARE_INCREASE_STATUS');
    expect(
      evaluateFareIncreasePolicy({
        product: 'SCHEDULED',
        status: 'REQUESTED',
        currentOfferZar: 100,
        increasedOfferZar: 130,
      }).code
    ).toBe('FARE_INCREASE_PRODUCT');
    expect(
      evaluateFareIncreasePolicy({
        product: 'ELITE_SEND',
        status: 'REQUESTED',
        currentOfferZar: 80,
        increasedOfferZar: 100,
      }).code
    ).toBe('FARE_INCREASE_UNSUPPORTED');
  });

  test('rejects stale offer versions and above-max increases', () => {
    expect(
      evaluateFareIncreasePolicy({
        product: 'RIDE_NOW',
        status: 'REQUESTED',
        currentOfferZar: 100,
        increasedOfferZar: 110,
        offerVersion: 3,
        clientOfferVersion: 2,
      }).code
    ).toBe('FARE_INCREASE_STALE_VERSION');
    expect(
      evaluateFareIncreasePolicy({
        product: 'SHARE',
        status: 'REQUESTED',
        currentOfferZar: 100,
        increasedOfferZar: 400,
        maxOfferZar: 200,
      }).code
    ).toBe('FARE_INCREASE_ABOVE_MAX');
  });

  test('suggests transparent higher steps only', () => {
    const steps = suggestFareIncreaseSteps(100);
    expect(steps.every((s) => s > 100)).toBe(true);
    expect(productPolicySummary('RIDE_NOW').fareIncreaseWhileSearching).toBe(true);
    expect(productPolicySummary('SCHEDULED').fareIncreaseWhileSearching).toBe(false);
  });
});
