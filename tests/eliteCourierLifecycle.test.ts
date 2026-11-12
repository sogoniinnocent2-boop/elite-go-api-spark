/**
 * Elite Courier P0 lifecycle: CARD-only sandbox, earnings net, PIN → complete.
 * Does not claim real card charges.
 */
import { db } from '../src/config/firebase';
import {
  acceptEliteSend,
  adminListEliteSend,
  completeDelivery,
  createEliteSend,
  listEliteSendOffers,
  markArrivedAtDestination,
  markCollected,
  markInTransit,
  verifyCollectionPin,
  verifyDeliveryPin,
} from '../src/services/eliteSendService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `courier-p0-${Date.now()}`;

describe('Elite Courier lifecycle (CARD sandbox)', () => {
  jest.setTimeout(90000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;

  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      accountStatus: 'ACTIVE',
      fullName: 'Courier Pilot Passenger',
    });
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      fullName: 'Courier Pilot Driver',
      lastKnownLocation: { latitude: -25.67, longitude: 27.24, updatedAt: Date.now() },
    });
  });

  it('rejects Cash for Elite Courier', async () => {
    await expect(
      createEliteSend({
        passengerUid: passenger,
        serviceLine: 'ELITE_COURIER',
        paymentMethod: 'CASH',
        prohibitedItemsAccepted: true,
        sender: { name: 'A', phone: '0820000001' },
        recipient: { name: 'B', phone: '0820000002' },
        collection: { address: 'Boitekong', latitude: -25.62, longitude: 27.15 },
        delivery: { address: 'Rustenburg Mall', latitude: -25.67, longitude: 27.24 },
        parcel: { category: 'SMALL', description: 'Documents envelope', weightKg: 1 },
      })
    ).rejects.toMatchObject({ code: 'COURIER_CARD_ONLY' });
  });

  it('create → accept → PIN → deliver with sandbox capture and driver net', async () => {
    const created = await createEliteSend({
      passengerUid: passenger,
      serviceLine: 'ELITE_COURIER',
      paymentMethod: 'CARD',
      prohibitedItemsAccepted: true,
      idempotencyKey: `${PREFIX}-idemp`,
      sender: { name: 'Sender', phone: '0821111111', collectionInstructions: 'Gate' },
      recipient: { name: 'Recipient', phone: '0822222222', deliveryInstructions: 'Reception' },
      collection: { address: 'Boitekong Ext 2', latitude: -25.62, longitude: 27.15 },
      delivery: { address: 'Rustenburg CBD', latitude: -25.67, longitude: 27.24 },
      parcel: {
        category: 'SMALL',
        description: 'Clothes parcel',
        weightKg: 2,
        photoRefs: [`elite_courier_evidence/${passenger}/pending/packaging.jpg`],
      },
    });

    expect(created.bookingReference).toMatch(/^EC-/);
    expect(created.serviceLine).toBe('ELITE_COURIER');
    expect(created.paymentMethod).toBe('CARD');
    expect(created.paymentStatus).toBe('SANDBOX_AUTHORIZED');
    expect(created.paymentSandbox).toBe(true);
    expect(created.lockedFareZar).toBeGreaterThan(0);
    expect(created.fareIsEstimate).toBe(false);
    expect(created.collectionPin).toMatch(/^\d{4}$/);
    expect(created.deliveryPin).toMatch(/^\d{4}$/);

    const deliveryId = String(created.deliveryId);
    const offers = await listEliteSendOffers(driver);
    const offer = offers.offers.find((o: any) => o.deliveryId === deliveryId);
    expect(offer).toBeDefined();
    if (!offer) throw new Error('expected courier offer');
    expect(offer.passengerFareZar).toBe(created.lockedFareZar);
    expect(offer.estimatedEarningsZar).toBeLessThan(offer.passengerFareZar);
    expect(offer.estimatedEarningsZar).toBeCloseTo(offer.passengerFareZar * 0.9, 1);

    await acceptEliteSend(deliveryId, driver);
    await verifyCollectionPin(deliveryId, driver, String(created.collectionPin));
    await markCollected(deliveryId, driver);
    await markInTransit(deliveryId, driver);
    await markArrivedAtDestination(deliveryId, driver);
    await verifyDeliveryPin(deliveryId, driver, String(created.deliveryPin));
    const done = await completeDelivery(deliveryId, driver, { note: 'Handed to recipient' });

    expect(done.status).toBe('DELIVERED');
    expect(done.paymentStatus).toBe('SANDBOX_CAPTURED');
    expect(done.driverNetZar).toBeCloseTo(Number(done.lockedFareZar) * 0.9, 1);
    expect(done.commissionAmountZar).toBeGreaterThan(0);
    expect(done.payoutStatus).toBe('SANDBOX_PENDING_PAYOUT');

    const courierOnly = await adminListEliteSend({ serviceLine: 'ELITE_COURIER', limit: 200 });
    expect(courierOnly.deliveries.every((d: any) => d.serviceLine === 'ELITE_COURIER')).toBe(true);
    expect(courierOnly.deliveries.some((d: any) => d.deliveryId === deliveryId)).toBe(true);
  });
});
