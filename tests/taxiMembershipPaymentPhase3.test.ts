import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';

async function seedApprovedDriver(db: ReturnType<typeof createMemoryDb>, uid = 'driver-pay') {
  await taxi.registerOperator(db, uid, {
    accountKind: 'INDEPENDENT_DRIVER',
    fullName: 'Pay Driver',
    phone: '0730000001',
    email: 'pay-driver@example.com',
    saIdNumber: '8001015009087',
    dateOfBirth: '1980-01-01',
    licenceNumber: 'L1',
    licenceCode: 'C1',
    licenceExpiry: '2028-01-01',
    prdpNumber: 'P1',
    prdpCategory: 'P',
    prdpExpiry: '2028-01-01',
    servicesRequested: ['LOCAL'],
    declarationAccepted: true,
    isTermsAccepted: true,
    isPrivacyAcknowledged: true,
    termsVersion: '1.0',
    privacyVersion: '1.0',
  });
  await taxi.reviewOperator(db, 'admin', uid, {
    documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
    servicesApproved: ['LOCAL'],
  });
  return taxi.acceptMembershipTerms(db, uid, 'INDEPENDENT');
}

describe('phase 3 sandbox membership payment', () => {
  it('1/4/5/6: eligible driver initiates membership payment with backend amount/currency/purpose', async () => {
    const db = createMemoryDb();
    const sub = await seedApprovedDriver(db);
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay', {
      subscriptionId: sub.subscriptionId,
    });
    expect(started.paymentId).toBeTruthy();
    expect(started.amountCents).toBe(sub.amountCents);
    expect(started.currency).toBe('ZAR');
    expect(started.purpose).toBe('TAXI_MEMBERSHIP');
    expect(started.status).toBe('PENDING');
    expect(started.environment).toBe('SANDBOX_ONLY');
    expect(started.liveChargingEnabled).toBe(false);
    expect(started.checkoutSecret).toHaveLength(48);
    expect(started.paymentCollectedByApp).toBe(false);
  });

  it('client live flags and amounts cannot flip the sandbox gate', async () => {
    const db = createMemoryDb();
    const sub = await seedApprovedDriver(db);
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay', {
      subscriptionId: sub.subscriptionId,
      environment: 'LIVE',
      amountCents: 1,
      provider: 'LIVE_PSP',
      liveChargingEnabled: true,
      paymentCollectedByApp: true,
    });
    expect(started.environment).toBe('SANDBOX_ONLY');
    expect(started.amountCents).toBe(sub.amountCents);
    expect(started.amountCents).not.toBe(1);
    expect(started.provider).toBe('ELITE_GO_SANDBOX');
    expect(started.liveChargingEnabled).toBe(false);
    expect(started.sandbox).toBe(true);
    expect(started.paymentCollectedByApp).toBe(false);

    const recorded = await taxi.recordExternalPayment(db, 'ops-admin', sub.subscriptionId, 'LIVE-CARD-9999');
    expect(recorded.status).toBe('SANDBOX_RECORDED');
    const billing = await taxi.billingFor(db, 'driver-pay');
    const paidRow = billing.find((row) => row.subscriptionId === sub.subscriptionId);
    expect(String(paidRow?.paymentReference || '')).toMatch(/^SANDBOX:/);
    expect(paidRow?.paid).toBe(false);
    expect(paidRow?.paymentCollectedByApp).toBe(false);

    const poisonedId = 'pay_poisoned';
    await db.set('taxi_payment_records', poisonedId, {
      paymentId: poisonedId,
      uid: 'driver-pay',
      purpose: 'TAXI_MEMBERSHIP',
      status: 'SUCCESSFUL',
      environment: 'LIVE',
      sandbox: false,
      liveChargingEnabled: true,
      amountCents: 1,
      currency: 'ZAR',
      provider: 'LIVE_PSP',
      paymentCollectedByApp: true,
      createdAt: Date.now(),
    });
    const history = await taxi.listMembershipPayments(db, 'driver-pay');
    const poisoned = history.payments.find((row: { paymentId: string }) => row.paymentId === poisonedId);
    if (!poisoned) throw new Error('poisoned payment was not listed');
    expect(poisoned.environment).toBe('SANDBOX_ONLY');
    expect(poisoned.sandbox).toBe(true);
    expect(poisoned.liveChargingEnabled).toBe(false);
    expect(poisoned.paymentCollectedByApp).toBe(false);
    expect(history.environment).toBe('SANDBOX_ONLY');
  });

  it('2/3: another user cannot charge or confirm this membership', async () => {
    const db = createMemoryDb();
    const sub = await seedApprovedDriver(db);
    await seedApprovedDriver(db, 'driver-other');
    await expect(
      taxi.initiateMembershipSandboxCheckout(db, 'driver-other', { subscriptionId: sub.subscriptionId })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_MEMBERSHIP' });
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    await expect(
      taxi.confirmMembershipSandboxCheckout(db, 'driver-other', started.paymentId, {
        checkoutSecret: started.checkoutSecret,
        outcome: 'SUCCESS',
      })
    ).rejects.toMatchObject({ code: 'NOT_YOUR_PAYMENT' });
  });

  it('7: duplicate initiation returns the same pending checkout', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    const first = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    const second = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    expect(second.replayed).toBe(true);
    expect(second.paymentId).toBe(first.paymentId);
  });

  it('8/18/24: successful sandbox verification activates membership and issues receipt', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    const confirmed = await taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', started.paymentId, {
      checkoutSecret: started.checkoutSecret,
      outcome: 'SUCCESS',
    });
    expect(confirmed.payment.status).toBe('SUCCESSFUL');
    expect(confirmed.subscription?.status).toBe('SANDBOX_RECORDED');
    expect(confirmed.receipt?.receiptId).toMatch(/^RCP-/);
    expect(confirmed.receipt.sandbox).toBe(true);
    expect(confirmed.receipt.collectedLive).toBe(false);
    const gate = await taxi.explainOnlineEligibility(db, 'driver-pay');
    expect(gate.code).not.toBe('MEMBERSHIP_AWAITING_PAYMENT');
  });

  it('9/17: invalid checkout secret is rejected and does not activate', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    await expect(
      taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', started.paymentId, {
        checkoutSecret: 'wrong-secret',
        outcome: 'SUCCESS',
      })
    ).rejects.toMatchObject({ code: 'INVALID_CHECKOUT_SECRET' });
    const billing = await taxi.billingFor(db, 'driver-pay');
    expect(billing[0].status).toBe('AWAITING_PAYMENT');
  });

  it('10/11/12/19/20/25: failed/cancelled/pending never activate or mint success receipts', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    const failedStart = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    const failed = await taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', failedStart.paymentId, {
      checkoutSecret: failedStart.checkoutSecret,
      outcome: 'FAILED',
    });
    expect(failed.payment.status).toBe('FAILED');
    expect((await taxi.billingFor(db, 'driver-pay'))[0].status).toBe('AWAITING_PAYMENT');
    await expect(taxi.membershipPaymentReceipt(db, 'driver-pay', failedStart.paymentId)).rejects.toMatchObject({
      code: 'RECEIPT_UNAVAILABLE',
    });

    const cancelStart = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    const cancelled = await taxi.cancelMembershipSandboxCheckout(db, 'driver-pay', cancelStart.paymentId);
    expect(cancelled.payment.status).toBe('CANCELLED');
    expect((await taxi.billingFor(db, 'driver-pay'))[0].status).toBe('AWAITING_PAYMENT');

    const pending = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    expect(pending.status).toBe('PENDING');
    expect((await taxi.billingFor(db, 'driver-pay'))[0].status).toBe('AWAITING_PAYMENT');
  });

  it('16/22: replayed successful confirmation is idempotent', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    const first = await taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', started.paymentId, {
      checkoutSecret: started.checkoutSecret,
      outcome: 'SUCCESS',
    });
    const second = await taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', started.paymentId, {
      checkoutSecret: started.checkoutSecret,
      outcome: 'SUCCESS',
    });
    expect(second.replayed).toBe(true);
    expect(second.payment.paymentReference).toBe(first.payment.paymentReference);
    const history = await taxi.listMembershipPayments(db, 'driver-pay');
    expect(history.payments.filter((row: any) => row.status === 'SUCCESSFUL')).toHaveLength(1);
  });

  it('21/26: payment for another membership cannot activate this one; foreign receipt denied', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db, 'driver-a');
    await seedApprovedDriver(db, 'driver-b');
    const payB = await taxi.initiateMembershipSandboxCheckout(db, 'driver-b');
    await taxi.confirmMembershipSandboxCheckout(db, 'driver-b', payB.paymentId, {
      checkoutSecret: payB.checkoutSecret,
      outcome: 'SUCCESS',
    });
    expect((await taxi.billingFor(db, 'driver-a'))[0].status).toBe('AWAITING_PAYMENT');
    expect((await taxi.billingFor(db, 'driver-b'))[0].status).toBe('SANDBOX_RECORDED');
    await expect(taxi.membershipPaymentReceipt(db, 'driver-a', payB.paymentId)).rejects.toMatchObject({
      code: 'NOT_YOUR_PAYMENT',
    });
  });

  it('27/28/32/33: unpaid blocks online; confirmed payment removes payment blocker; online only when fully eligible', async () => {
    const db = createMemoryDb();
    await seedApprovedDriver(db);
    expect((await taxi.explainOnlineEligibility(db, 'driver-pay')).code).toBe('MEMBERSHIP_AWAITING_PAYMENT');
    await expect(taxi.setAvailability(db, 'driver-pay', true)).rejects.toMatchObject({
      code: 'MEMBERSHIP_AWAITING_PAYMENT',
    });

    const started = await taxi.initiateMembershipSandboxCheckout(db, 'driver-pay');
    await taxi.confirmMembershipSandboxCheckout(db, 'driver-pay', started.paymentId, {
      checkoutSecret: started.checkoutSecret,
      outcome: 'SUCCESS',
    });
    const afterPay = await taxi.explainOnlineEligibility(db, 'driver-pay');
    expect(afterPay.code).not.toBe('MEMBERSHIP_AWAITING_PAYMENT');
    // Still needs vehicle assignment/cert for full online.
    expect(['VEHICLE_NOT_ASSIGNED', 'VEHICLE_NOT_CERTIFIED', 'ELIGIBLE']).toContain(afterPay.code);

    // Attach certified own vehicle → fully eligible.
    const vehicle = await taxi.addVehicle(db, 'driver-pay', {
      registration: 'EGT333GP',
      capacity: 15,
      makeModel: 'Toyota',
      colour: 'White',
      year: '2020',
    });
    await taxi.submitVehicleDocuments(db, 'driver-pay', vehicle.vehicleId, {
      licenceDisc: true,
      roadworthy: true,
    });
    await taxi.pilotRecordVehicleInspection(db, 'driver-pay', { vehicleId: vehicle.vehicleId, outcome: 'PASS' });
    const eligible = await taxi.explainOnlineEligibility(db, 'driver-pay');
    expect(eligible.code).toBe('ELIGIBLE');
    const online = await taxi.setAvailability(db, 'driver-pay', true);
    expect(online.online).toBe(true);
    expect(online.operationalStatus).toBe('ONLINE');
    const offline = await taxi.setAvailability(db, 'driver-pay', false);
    expect(offline.operationalStatus).toBe('OFFLINE');
  });

  it('ops record-payment path remains valid and idempotent-safe', async () => {
    const db = createMemoryDb();
    const sub = await seedApprovedDriver(db);
    const recorded = await taxi.recordExternalPayment(db, 'ops-admin', sub.subscriptionId, 'EFT-PHASE3');
    expect(recorded.status).toBe('SANDBOX_RECORDED');
    const again = await taxi.recordExternalPayment(db, 'ops-admin', sub.subscriptionId, 'EFT-PHASE3');
    expect(again.replayed).toBe(true);
  });
});
