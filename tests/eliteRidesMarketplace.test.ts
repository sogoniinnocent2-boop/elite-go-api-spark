import { createDriverJourneySchema, requestSeatBookingSchema, updateDriverJourneySchema, acceptJourneyPriceSchema } from '../src/validation/schemas';
import { ELITE_RIDES_CONFIG, JOURNEY_TYPES } from '../src/services/driverJourneyService';
import {
  MARKETPLACE_QUOTE_CATEGORY_IDS,
  isRideCategoryId,
  computeCategoryFareZar,
  createFareQuote,
} from '../src/services/fareQuoteService';

describe('Elite Rides marketplace schemas', () => {
  it('accepts LOCAL / TOWN / PROVINCE journey create payloads', () => {
    const base = {
      journeyType: 'LOCAL',
      origin: { address: 'Boitekong', latitude: -25.62, longitude: 27.24 },
      destination: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.242 },
      departureAt: Date.now() + 3 * 60 * 60 * 1000,
      totalSeats: 3,
      pricePerSeatZar: 25,
      publish: true,
    };
    expect(createDriverJourneySchema.parse(base).journeyType).toBe('LOCAL');
    expect(createDriverJourneySchema.parse({ ...base, journeyType: 'TOWN' }).journeyType).toBe('TOWN');
    expect(createDriverJourneySchema.parse({ ...base, journeyType: 'PROVINCE' }).journeyType).toBe(
      'PROVINCE'
    );
  });

  it('accepts route stops on journey create', () => {
    const parsed = createDriverJourneySchema.parse({
      journeyType: 'LOCAL',
      origin: { address: 'Boitekong', latitude: -25.62, longitude: 27.24 },
      destination: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.242 },
      stops: [{ address: 'Waterfall Mall', latitude: -25.65, longitude: 27.24 }],
      departureAt: Date.now() + 3 * 60 * 60 * 1000,
      totalSeats: 3,
      pricePerSeatZar: 25,
    });
    expect(parsed.stops).toHaveLength(1);
  });

  it('rejects invalid journey types and under-priced seats', () => {
    expect(() =>
      createDriverJourneySchema.parse({
        journeyType: 'ORBITAL',
        origin: { address: 'A', latitude: -25.62, longitude: 27.24 },
        destination: { address: 'B', latitude: -25.67, longitude: 27.242 },
        departureAt: Date.now() + 3 * 60 * 60 * 1000,
        totalSeats: 3,
        pricePerSeatZar: 25,
      })
    ).toThrow();
    expect(() =>
      createDriverJourneySchema.parse({
        journeyType: 'LOCAL',
        origin: { address: 'A', latitude: -25.62, longitude: 27.24 },
        destination: { address: 'B', latitude: -25.67, longitude: 27.242 },
        departureAt: Date.now() + 3 * 60 * 60 * 1000,
        totalSeats: 3,
        pricePerSeatZar: 1,
      })
    ).toThrow();
  });

  it('accepts seat booking with cash, electronic, or accepted price', () => {
    const cash = requestSeatBookingSchema.parse({
      journeyId: 'journey-abcdefgh',
      seatsRequested: 2,
      paymentMethod: 'CASH',
    });
    expect(cash.seatsRequested).toBe(2);
    const card = requestSeatBookingSchema.parse({
      journeyId: 'journey-abcdefgh',
      paymentMethod: 'ELECTRONIC',
      pickupPoint: { address: 'Near shop', latitude: -25.621, longitude: 27.241 },
      acceptedAgreedPriceZar: 42.5,
    });
    expect(card.paymentMethod).toBe('ELECTRONIC');
    expect(card.acceptedAgreedPriceZar).toBe(42.5);
  });

  it('validates journey edit and price-accept payloads', () => {
    expect(
      updateDriverJourneySchema.parse({
        stops: [{ address: 'Stop A', latitude: -25.63, longitude: 27.24 }],
        pricePerSeatZar: 30,
        totalSeats: 4,
      }).pricePerSeatZar
    ).toBe(30);
    expect(acceptJourneyPriceSchema.parse({ acceptedPricePerSeatZar: 30 }).acceptedPricePerSeatZar).toBe(30);
  });

  it('exports journey type constants used by the API', () => {
    expect(JOURNEY_TYPES).toEqual(['LOCAL', 'TOWN', 'PROVINCE']);
    expect(ELITE_RIDES_CONFIG.reconfirmLeadMs).toBe(2 * 60 * 60 * 1000);
    expect(ELITE_RIDES_CONFIG.seatHoldMs).toBeGreaterThan(0);
    expect(ELITE_RIDES_CONFIG.commissionRate).toBe(0.15);
  });
});

describe('Ride Now marketplace fare categories', () => {
  it('quotes Standard, Comfort, Fast, XL and Female Only', () => {
    expect(MARKETPLACE_QUOTE_CATEGORY_IDS).toEqual([
      'standard',
      'comfort',
      'faster',
      'xl',
      'female_only',
    ]);
    for (const id of MARKETPLACE_QUOTE_CATEGORY_IDS) {
      expect(isRideCategoryId(id)).toBe(true);
      expect(computeCategoryFareZar(id, 10)).toBeGreaterThan(0);
    }
    expect(MARKETPLACE_QUOTE_CATEGORY_IDS).not.toContain('priority');
    expect(isRideCategoryId('priority')).toBe(true);
    expect(computeCategoryFareZar('priority', 10)).toBeGreaterThan(0);
    expect(isRideCategoryId('send')).toBe(false);
  });

  it('describes Female Only as a server eligibility flag and does not publish gender', async () => {
    const quote = await createFareQuote({
      passengerUid: 'quote-pax',
      pickup: { latitude: -25.62, longitude: 27.24, address: 'Pickup' },
      destination: { latitude: -25.67, longitude: 27.242, address: 'Dropoff' },
      distanceKm: 8,
      routeIsEstimated: false,
      selectedCategory: 'female_only',
    });
    const female = quote.categories.find((c) => c.id === 'female_only');
    expect(female?.femaleOnly).toBe(true);
    expect(female?.description.toLowerCase()).toContain('marked eligible');
    expect(female?.description.toLowerCase()).toContain('gender is not shown publicly');
    expect(female?.description.toLowerCase()).not.toContain('opt-in');
    expect(female?.breakdown.note.toLowerCase()).not.toContain('opt-in');
    expect(female).not.toHaveProperty('gender');
  });

  it('keeps a Priority tariff for existing bookings above Fast', () => {
    const fast = computeCategoryFareZar('faster', 12);
    const priority = computeCategoryFareZar('priority', 12);
    expect(priority).toBeGreaterThanOrEqual(fast);
  });
});
