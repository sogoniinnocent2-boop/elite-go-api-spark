/**
 * Elite Courier financial hardening — sandbox CARD only.
 * Does not claim real PSP charges or bank payouts.
 */
import { db } from '../src/config/firebase';
import {
  acceptEliteSend,
  cancelEliteSend,
  completeDelivery,
  confirmCourierRefund,
  createEliteSend,
  failDelivery,
  markArrivedAtDestination,
  markCollected,
  markInTransit,
  markReturned,
  requestCourierRefund,
  requestRedelivery,
  requestReturn,
  resolveCourierCommissionRatePercent,
  verifyCollectionPin,
  verifyDeliveryPin,
} from '../src/services/eliteSendService';
import {
  courierFinancials,
  financialAuditSnapshot,
  resolveCourierCommissionRatePercent as resolveRate,
} from '../src/services/courierPayments';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const PREFIX = `courier-fin-${Date.now()}`;

async function seedPassenger(uid: string) {
  await db.collection('users').doc(uid).set({
    role: 'PASSENGER',
    accountStatus: 'ACTIVE',
    fullName: 'Courier Finance Passenger',
  });
}

async function createCourier(passenger: string, key: string) {
  return createEliteSend({
    passengerUid: passenger,
    serviceLine: 'ELITE_COURIER',
    paymentMethod: 'CARD',
    prohibitedItemsAccepted: true,
    idempotencyKey: key,
    sender: { name: 'Sender', phone: '0821111111' },
    recipient: { name: 'Recipient', phone: '0822222222' },
    collection: { address: 'Boitekong', latitude: -25.62, longitude: 27.15 },
    delivery: { address: 'Rustenburg Mall', latitude: -25.67, longitude: 27.24 },
    parcel: {
      category: 'SMALL',
      description: 'Clothes parcel',
      weightKg: 2,
      photoRefs: [`elite_courier_evidence/${passenger}/pending/packaging.jpg`],
    },
  });
}

async function driveToReadyForComplete(deliveryId: string, driver: string, pins: { c: string; d: string }) {
  await acceptEliteSend(deliveryId, driver);
  await verifyCollectionPin(deliveryId, driver, pins.c);
  await markCollected(deliveryId, driver);
  await markInTransit(deliveryId, driver);
  await markArrivedAtDestination(deliveryId, driver);
  await verifyDeliveryPin(deliveryId, driver, pins.d);
}

describe('Elite Courier finance hardening', () => {
  jest.setTimeout(120000);
  const passenger = `${PREFIX}-p`;
  const driver = `${PREFIX}-d`;
  const admin = `${PREFIX}-admin`;

  beforeAll(async () => {
    await seedPassenger(passenger);
    await seedCompliantEliteDriver(driver, {
      isOnline: true,
      fullName: 'Courier Finance Driver',
      lastKnownLocation: { latitude: -25.67, longitude: 27.24, updatedAt: Date.now() },
    });
    await db.collection('users').doc(admin).set({
      role: 'SUPER_ADMIN',
      accountStatus: 'ACTIVE',
      fullName: 'Courier Finance Admin',
    });
  });

  it('commission rate is env-configurable with safe default', () => {
    const prev = process.env.COURIER_COMMISSION_RATE_PERCENT;
    delete process.env.COURIER_COMMISSION_RATE_PERCENT;
    expect(resolveRate()).toBe(10);
    expect(resolveCourierCommissionRatePercent()).toBe(10);
    process.env.COURIER_COMMISSION_RATE_PERCENT = '15';
    expect(resolveRate()).toBe(15);
    process.env.COURIER_COMMISSION_RATE_PERCENT = '999';
    expect(resolveRate()).toBe(100);
    process.env.COURIER_COMMISSION_RATE_PERCENT = '-5';
    expect(resolveRate()).toBe(0);
    if (prev === undefined) delete process.env.COURIER_COMMISSION_RATE_PERCENT;
    else process.env.COURIER_COMMISSION_RATE_PERCENT = prev;
  });

  it('idempotent create does not double-authorise', async () => {
    const key = `${PREFIX}-idemp-auth`;
    const a = await createCourier(passenger, key);
    const b = await createCourier(passenger, key);
    expect(a.deliveryId).toBe(b.deliveryId);
    expect(a.sandboxPaymentId).toBe(b.sandboxPaymentId);
    expect(a.paymentStatus).toBe('SANDBOX_AUTHORIZED');
    expect(a.lockedFareZar).toBeGreaterThan(0);
    expect(a.fareIsEstimate).toBe(false);
  });

  it('rejects local:// packaging refs', async () => {
    await expect(
      createEliteSend({
        passengerUid: passenger,
        serviceLine: 'ELITE_COURIER',
        paymentMethod: 'CARD',
        prohibitedItemsAccepted: true,
        idempotencyKey: `${PREFIX}-local-photo`,
        sender: { name: 'S', phone: '0821111111' },
        recipient: { name: 'R', phone: '0822222222' },
        collection: { address: 'A', latitude: -25.62, longitude: 27.15 },
        delivery: { address: 'B', latitude: -25.67, longitude: 27.24 },
        parcel: {
          category: 'SMALL',
          description: 'Docs',
          weightKg: 1,
          photoRefs: ['local://device/photo.jpg'],
        },
      })
    ).rejects.toMatchObject({ code: 'PHOTO_CLOUD_REQUIRED' });
  });

  it('cancel before assignment voids authorised payment', async () => {
    const created = await createCourier(passenger, `${PREFIX}-cancel-search`);
    const cancelled = await cancelEliteSend(String(created.deliveryId), passenger, 'CHANGED_MIND');
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.paymentStatus).toBe('SANDBOX_CANCELLED');
    expect(cancelled.payoutStatus).toBe('NOT_PAYABLE');
    expect(cancelled.driverNetZar).toBeNull();
  });

  it('cancel after assignment voids auth; cancel after collection blocked', async () => {
    const created = await createCourier(passenger, `${PREFIX}-cancel-assigned`);
    const deliveryId = String(created.deliveryId);
    await acceptEliteSend(deliveryId, driver);
    const cancelled = await cancelEliteSend(deliveryId, passenger, 'CUSTOMER_CANCELLED');
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.paymentStatus).toBe('SANDBOX_CANCELLED');
    expect(cancelled.cancelStage || cancelled.events).toBeTruthy();

    const c2 = await createCourier(passenger, `${PREFIX}-cancel-collected`);
    const id2 = String(c2.deliveryId);
    await acceptEliteSend(id2, driver);
    await verifyCollectionPin(id2, driver, String(c2.collectionPin));
    await markCollected(id2, driver);
    await expect(cancelEliteSend(id2, passenger, 'TOO_LATE')).rejects.toMatchObject({
      code: 'CANCEL_AFTER_COLLECTION',
    });
  });

  it('fail before capture voids auth and never captures', async () => {
    const created = await createCourier(passenger, `${PREFIX}-fail-void`);
    const deliveryId = String(created.deliveryId);
    await acceptEliteSend(deliveryId, driver);
    const failed = await failDelivery(
      deliveryId,
      driver,
      'Recipient not home',
      'RECIPIENT_UNAVAILABLE'
    );
    expect(failed.status).toBe('DELIVERY_FAILED');
    expect(failed.failureCode).toBe('RECIPIENT_UNAVAILABLE');
    expect(failed.paymentStatus).toBe('SANDBOX_CANCELLED');
    expect(failed.sandboxCaptureId).toBeNull();
    expect(failed.payoutStatus).toBe('NOT_PAYABLE');
  });

  it('capture once; duplicate complete does not create second capture', async () => {
    const created = await createCourier(passenger, `${PREFIX}-capture-once`);
    const deliveryId = String(created.deliveryId);
    await driveToReadyForComplete(deliveryId, driver, {
      c: String(created.collectionPin),
      d: String(created.deliveryPin),
    });
    const done = await completeDelivery(deliveryId, driver, { note: 'Handed over' });
    expect(done.status).toBe('DELIVERED');
    expect(done.paymentStatus).toBe('SANDBOX_CAPTURED');
    expect(done.sandboxCaptureId).toBeTruthy();
    expect(done.driverEarningsZar).toBe(done.driverNetZar);
    expect(done.driverPayableBalanceZar).toBe(done.driverNetZar);
    expect(done.payoutStatus).toBe('SANDBOX_PENDING_PAYOUT');
    expect(done.payoutCompletedAt).toBeNull();
    expect(done.receipt).toBeTruthy();
    expect((done.financialAudit as any).reconciles).toBe(true);
    expect(
      Number(done.commissionAmountZar) + Number(done.driverNetZar)
    ).toBeCloseTo(Number(done.lockedFareZar), 1);

    const again = await completeDelivery(deliveryId, driver, { note: 'retry' });
    expect(again.sandboxCaptureId).toBe(done.sandboxCaptureId);
    expect(again.paymentStatus).toBe('SANDBOX_CAPTURED');
  });

  it('earnings, payable balance and payout stay separate from passenger price', async () => {
    const created = await createCourier(passenger, `${PREFIX}-earn-sep`);
    const deliveryId = String(created.deliveryId);
    await driveToReadyForComplete(deliveryId, driver, {
      c: String(created.collectionPin),
      d: String(created.deliveryPin),
    });
    const done = await completeDelivery(deliveryId, driver, { note: 'OK' });
    expect(Number(done.passengerPriceZar ?? done.lockedFareZar)).toBeGreaterThan(
      Number(done.driverNetZar)
    );
    expect(done.payoutStatus).not.toBe('SANDBOX_PAID_OUT');
    const fin = courierFinancials(Number(done.lockedFareZar), Number(done.commissionRatePercent));
    expect(done.driverNetZar).toBeCloseTo(fin.driverNetZar, 2);
    const audit = financialAuditSnapshot({
      passengerPriceZar: Number(done.lockedFareZar),
      commissionAmountZar: Number(done.commissionAmountZar),
      driverNetZar: Number(done.driverNetZar),
      paymentStatus: String(done.paymentStatus),
      payoutStatus: String(done.payoutStatus),
      refundStatus: String(done.refundStatus),
      sandboxPaymentId: String(done.sandboxPaymentId),
      sandboxCaptureId: String(done.sandboxCaptureId),
    });
    expect(audit.reconciles).toBe(true);
  });

  it('refund request does not mark refunded; confirm does once', async () => {
    const created = await createCourier(passenger, `${PREFIX}-refund`);
    const deliveryId = String(created.deliveryId);
    await driveToReadyForComplete(deliveryId, driver, {
      c: String(created.collectionPin),
      d: String(created.deliveryPin),
    });
    await completeDelivery(deliveryId, driver, { note: 'Done' });

    // Force eligibility as if dispute after capture
    await db.collection('elite_send_deliveries').doc(deliveryId).update({
      refundStatus: 'ELIGIBLE',
      refundEligibilityNote: 'test',
    });

    const requested = await requestCourierRefund(deliveryId, passenger, 'Damaged on arrival');
    expect(requested.refundStatus).toBe('REQUESTED');
    expect(requested.paymentStatus).toBe('SANDBOX_CAPTURED');

    const confirmed = await confirmCourierRefund(deliveryId, admin, 'OPS_APPROVED');
    expect(confirmed.paymentStatus).toBe('SANDBOX_REFUNDED');
    expect(confirmed.refundStatus).toBe('SANDBOX_REFUNDED');
    expect(confirmed.sandboxRefundId).toBeTruthy();
    expect(confirmed.payoutStatus).toBe('FORFEITED');
    expect(confirmed.driverPayableBalanceZar).toBe(0);

    const again = await confirmCourierRefund(deliveryId, admin, 'retry');
    expect(again.sandboxRefundId).toBe(confirmed.sandboxRefundId);
  });

  it('redelivery after fail re-authorises when prior auth was voided', async () => {
    const created = await createCourier(passenger, `${PREFIX}-redeliver`);
    const deliveryId = String(created.deliveryId);
    const auth1 = created.sandboxPaymentId;
    await acceptEliteSend(deliveryId, driver);
    await failDelivery(deliveryId, driver, 'Wrong address', 'INCORRECT_ADDRESS');
    const again = await requestRedelivery(deliveryId, passenger);
    expect(again.status).toBe('SEARCHING_FOR_DRIVER');
    expect(again.paymentStatus).toBe('SANDBOX_AUTHORIZED');
    expect(again.sandboxPaymentId).toBeTruthy();
    expect(again.sandboxPaymentId).not.toBe(auth1);
  });

  it('return-to-sender after fail sets path without marking DELIVERED', async () => {
    const created = await createCourier(passenger, `${PREFIX}-rts`);
    const deliveryId = String(created.deliveryId);
    await acceptEliteSend(deliveryId, driver);
    await verifyCollectionPin(deliveryId, driver, String(created.collectionPin));
    await markCollected(deliveryId, driver);
    await failDelivery(deliveryId, driver, 'Unsafe drop-off', 'UNSAFE_DELIVERY');
    const ret = await requestReturn(deliveryId, passenger);
    expect(ret.status).toBe('RETURN_REQUESTED');
    expect(ret.status).not.toBe('DELIVERED');
    // Re-assign same driver for return completion in pilot
    await db.collection('elite_send_deliveries').doc(deliveryId).update({ driverUid: driver });
    const returned = await markReturned(deliveryId, driver);
    expect(returned.status).toBe('RETURNED');
    expect(returned.status).not.toBe('DELIVERED');
  });
});
