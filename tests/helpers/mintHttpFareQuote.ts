import request from 'supertest';

/** Mint a server fare quote for HTTP trip-create tests. */
export async function mintHttpFareQuote(
  app: unknown,
  passengerUid: string,
  pickup: { address?: string; latitude: number; longitude: number },
  destination: { address?: string; latitude: number; longitude: number },
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await request(app as any)
    .post('/api/v1/passenger/fare-quote')
    .set('Authorization', `Bearer mock-token-${passengerUid}`)
    .send({
      pickup: {
        latitude: pickup.latitude,
        longitude: pickup.longitude,
        address: pickup.address || 'Pickup',
      },
      destination: {
        latitude: destination.latitude,
        longitude: destination.longitude,
        address: destination.address || 'Destination',
      },
      distanceKm: 8,
      routeIsEstimated: false,
      selectedCategory: extra.selectedCategory || 'standard',
      paymentMethod: extra.paymentMethod || 'CASH',
      ...extra,
    });
  if (![200, 201].includes(res.status) || !res.body?.quoteId) {
    throw new Error(`fare quote failed ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return String(res.body.quoteId);
}
