import {
  areShareCompatible,
  estimateShareFareZar,
  SHARE_CONFIG,
} from '../src/services/sharedRideService';
import {
  assertParcelAllowed,
  estimateEliteSendFare,
  PROHIBITED_KEYWORDS,
} from '../src/services/eliteSendService';
import { createTripSchema } from '../src/validation/schemas';

describe('Share a Ride compatibility', () => {
  const base = {
    pickup: { latitude: -25.75, longitude: 28.19 },
    destination: { latitude: -25.78, longitude: 28.25 },
    scheduledFor: Date.now() + 60 * 60 * 1000,
    seatsRequested: 1,
  };

  it('accepts nearby compatible legs', () => {
    const other = {
      ...base,
      pickup: { latitude: -25.751, longitude: 28.191 },
      destination: { latitude: -25.781, longitude: 28.251 },
      scheduledFor: base.scheduledFor + 5 * 60 * 1000,
    };
    const r = areShareCompatible(base, other);
    expect(r.compatible).toBe(true);
  });

  it('rejects distant pickups', () => {
    const other = {
      ...base,
      pickup: { latitude: -26.2, longitude: 28.0 },
    };
    const r = areShareCompatible(base, other);
    expect(r.compatible).toBe(false);
    expect(r.reason).toBe('PICKUP_TOO_FAR');
  });

  it('rejects departure window mismatches', () => {
    const other = {
      ...base,
      scheduledFor: base.scheduledFor + SHARE_CONFIG.maxDepartureDeltaMs + 60_000,
    };
    const r = areShareCompatible(base, other);
    expect(r.compatible).toBe(false);
    expect(r.reason).toBe('DEPARTURE_WINDOW');
  });

  it('estimates share fare below private fare', () => {
    expect(estimateShareFareZar(100)).toBe(70);
  });
});

describe('Elite Send parcel validation', () => {
  it('requires prohibited declaration', () => {
    expect(() => assertParcelAllowed('Books', false)).toThrow(/prohibited-items/i);
  });

  it('blocks prohibited keywords', () => {
    expect(() => assertParcelAllowed('Contains firearm parts', true)).toThrow(/prohibited/i);
    expect(PROHIBITED_KEYWORDS.length).toBeGreaterThan(3);
  });

  it('allows ordinary parcels with declaration', () => {
    expect(() => assertParcelAllowed('Clothing and shoes', true)).not.toThrow();
  });

  it('estimates fare with surcharges', () => {
    const fare = estimateEliteSendFare({ distanceKm: 10, category: 'LARGE', fragile: true });
    expect(fare.isEstimate).toBe(true);
    expect(fare.fareZar).toBeGreaterThan(35);
    expect(fare.surcharges.length).toBe(2);
  });
});

describe('createTripSchema ride products', () => {
  const baseBody = {
    pickupLocation: {
      address: 'A',
      latitude: -25.7,
      longitude: 28.2,
    },
    destination: {
      address: 'B',
      latitude: -25.8,
      longitude: 28.3,
    },
    fareEstimate: 80,
    bookingType: 'SCHEDULED' as const,
    scheduledFor: Date.now() + 60 * 60 * 1000,
  };

  it('requires seats for SHARE', () => {
    const bad = createTripSchema.safeParse({ ...baseBody, rideProduct: 'SHARE' });
    expect(bad.success).toBe(false);
    const ok = createTripSchema.safeParse({
      ...baseBody,
      rideProduct: 'SHARE',
      seatsRequested: 2,
    });
    expect(ok.success).toBe(true);
  });

  it('requires cities for CITY_TO_CITY', () => {
    const bad = createTripSchema.safeParse({ ...baseBody, rideProduct: 'CITY_TO_CITY' });
    expect(bad.success).toBe(false);
    const ok = createTripSchema.safeParse({
      ...baseBody,
      rideProduct: 'CITY_TO_CITY',
      departureCity: 'Pretoria',
      destinationCity: 'Rustenburg',
      tripCategory: 'CITY_TO_CITY',
    });
    expect(ok.success).toBe(true);
  });

  it('rejects past scheduledFor', () => {
    const bad = createTripSchema.safeParse({
      ...baseBody,
      scheduledFor: Date.now() - 1000,
    });
    expect(bad.success).toBe(false);
  });
});
