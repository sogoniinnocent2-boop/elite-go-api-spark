/** Ride Now search radius. Long trips and scheduled bookings use a wider cap. */

export function dispatchRadiusKm(input: {
  pickupRadiusKm: number;
  categoryId?: string;
  rideProduct?: string;
  /** Distance-band category (LOCAL / CITY_TO_CITY). Not the City to City product. */
  tripCategory?: string;
  distanceKm?: number | null;
  scheduledOpen?: boolean;
}): number {
  const radius = Number(input.pickupRadiusKm);
  const longTrip =
    input.rideProduct === 'CITY_TO_CITY' ||
    input.tripCategory === 'CITY_TO_CITY' ||
    (typeof input.distanceKm === 'number' && input.distanceKm >= 40);
  if (longTrip || input.scheduledOpen) {
    // Long Ride Now (any cities) and City to City product both need a wide pickup search.
    return Math.max(radius, 120);
  }
  const category = String(input.categoryId || '').toLowerCase();
  if (category === 'priority') return radius * 1.5;
  if (category === 'faster') return radius * 1.25;
  return radius;
}
