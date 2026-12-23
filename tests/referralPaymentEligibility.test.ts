import { referralPaymentEligibility } from '../src/services/growth/referralPaymentEligibility';

const cashTrip = {
  tripId: 'trip-1',
  status: 'COMPLETED',
  paymentMethod: 'CASH',
  tripPaymentMethod: 'CASH',
  driverUid: 'driver-1',
  passengerUid: 'pax-1',
  finalFareCents: 15000,
};

describe('referral payment eligibility', () => {
  it('does not treat COMPLETED cash without collection as paid', () => {
    expect(referralPaymentEligibility({ ...cashTrip }, 'trip-1')).toMatchObject({
      ok: false,
      skipReason: 'AWAITING_CASH_COLLECTION',
    });
  });

  it('rejects pending collection labels and client booleans', () => {
    expect(
      referralPaymentEligibility(
        { ...cashTrip, paymentStatus: 'CASH_DUE', cashCollected: true, collectionStatus: 'PENDING' },
        'trip-1'
      )
    ).toMatchObject({ ok: false, skipReason: 'AWAITING_CASH_COLLECTION' });
  });

  it('accepts authoritative CASH_COLLECTED by the assigned driver', () => {
    expect(
      referralPaymentEligibility(
        {
          ...cashTrip,
          paymentStatus: 'CASH_COLLECTED',
          cashCollectedAt: 1,
          cashCollectedByUid: 'driver-1',
        },
        'trip-1'
      )
    ).toMatchObject({ ok: true, reason: 'cash_collected' });
  });

  it('rejects disputed and reversed collection without automatic credit', () => {
    expect(
      referralPaymentEligibility(
        {
          ...cashTrip,
          paymentStatus: 'CASH_COLLECTED',
          cashCollectedAt: 1,
          cashCollectedByUid: 'driver-1',
          cashDisputedAt: 2,
        },
        'trip-1'
      )
    ).toMatchObject({ ok: false, skipReason: 'COLLECTION_DISPUTED' });
    expect(
      referralPaymentEligibility(
        {
          ...cashTrip,
          paymentStatus: 'REVERSED',
          cashCollectedAt: 1,
          cashCollectedByUid: 'driver-1',
        },
        'trip-1'
      )
    ).toMatchObject({ ok: false, skipReason: 'COLLECTION_REVERSED' });
  });

  it('rejects a missing trip, a mismatched trip id, and an unauthorised collector', () => {
    expect(referralPaymentEligibility(null, 'trip-1')).toMatchObject({ ok: false, skipReason: 'TRIP_NOT_FOUND' });
    expect(referralPaymentEligibility({ ...cashTrip, tripId: 'other' }, 'trip-1')).toMatchObject({
      ok: false,
      skipReason: 'TRIP_MISMATCH',
    });
    expect(
      referralPaymentEligibility(
        {
          ...cashTrip,
          paymentStatus: 'CASH_COLLECTED',
          cashCollectedAt: 1,
          cashCollectedByUid: 'stranger',
        },
        'trip-1'
      )
    ).toMatchObject({ ok: false, skipReason: 'AWAITING_CASH_COLLECTION' });
  });

  it('does not invent collection from a payment label or wallet amount', () => {
    expect(
      referralPaymentEligibility(
        { ...cashTrip, paymentStatus: 'PAID', walletAmountCents: 15000, paymentLabel: 'Cash collected' },
        'trip-1'
      )
    ).toMatchObject({ ok: false });
  });
});
