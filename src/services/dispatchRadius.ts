/** Ride Now search radius. Scheduled and city trips stay on the wider cap. */

export function dispatchRadiusKm(input: {
  pickupRadiusKm: number;
  categoryId?: string;
  rideProduct?: string;
  scheduledOpen?: boolean;
}): number {
  const radius = Number(input.pickupRadiusKm);
  if (input.rideProduct === 'CITY_TO_CITY' || input.scheduledOpen) {
    return Math.max(radius, 80);
  }
  const category = String(input.categoryId || '').toLowerCase();
  if (category === 'priority') return radius * 1.5;
  if (category === 'faster') return radius * 1.25;
  return radius;
}
