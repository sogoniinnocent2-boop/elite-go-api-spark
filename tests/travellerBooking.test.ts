import {
  normalizeSaMobile,
  normalizeTravellerBooking,
  shouldRevokeTravellerContact,
  travellerTripFields,
  TravellerBookingError,
} from '../src/services/travellerBooking';

describe('travellerBooking', () => {
  it('ignores traveller fields when not booking for someone else', () => {
    const result = normalizeTravellerBooking({
      bookedForOther: false,
      travellerName: 'Ignored',
      travellerPhone: '0821234567',
    });
    expect(result.bookedForOther).toBe(false);
    expect(result.travellerName).toBeNull();
    expect(travellerTripFields(result)).toEqual({ bookedForOther: false });
  });

  it('requires a traveller name and SA mobile when booking for someone else', () => {
    expect(() => normalizeTravellerBooking({ bookedForOther: true })).toThrow(TravellerBookingError);
    expect(() =>
      normalizeTravellerBooking({ bookedForOther: true, travellerName: 'A', travellerPhone: '0821234567' })
    ).toThrow(/traveller name/i);
    expect(() =>
      normalizeTravellerBooking({ bookedForOther: true, travellerName: 'Thandi Nkosi', travellerPhone: '123' })
    ).toThrow(/mobile/i);
  });

  it('normalizes SA mobiles and never puts the full phone on trip fields', () => {
    expect(normalizeSaMobile('+27 82 123 4567')).toBe('0821234567');
    const result = normalizeTravellerBooking({
      bookedForOther: true,
      travellerName: 'Thandi Nkosi',
      travellerPhone: '+27821234567',
    });
    expect(result.travellerPhone).toBe('0821234567');
    const tripFields = travellerTripFields(result);
    expect(tripFields.travellerName).toBe('Thandi Nkosi');
    expect(tripFields.travellerPhoneLast4).toBe('4567');
    expect(tripFields).not.toHaveProperty('travellerPhone');
    expect(String(tripFields.travellerNotifyNote)).toMatch(/does not claim an SMS/i);
  });

  it('revokes private traveller contact when the trip is no longer active', () => {
    expect(shouldRevokeTravellerContact('CANCELLED')).toBe(true);
    expect(shouldRevokeTravellerContact('COMPLETED')).toBe(true);
    expect(shouldRevokeTravellerContact('EXPIRED')).toBe(true);
    expect(shouldRevokeTravellerContact('ACCEPTED')).toBe(false);
    expect(shouldRevokeTravellerContact('REQUESTED')).toBe(false);
  });
});
