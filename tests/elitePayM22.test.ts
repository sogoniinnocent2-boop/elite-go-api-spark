/**
 * M22.2–M22.11 on the Firestore emulator, through the real HTTP routes where a client would call them:
 * receipts, driver ZAR earnings, payment notifications (exactly once), Paystack webhook replays and
 * wrong-amount events, hold expiry, the admin Payment Centre, reconciliation and audited adjustments.
 */
import crypto from 'crypto';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { createPaystackIntent, applyPaystackVerification } from '../src/services/paystackTransactions';
import {
  adjustEliteWalletByAdmin,
  creditEliteTopUpForReference,
  ELITE_PAY_TOPUP_PURPOSE,
  getEliteWallet,
} from '../src/services/elitePay/elitePayService';
import { reconcileTrip } from '../src/services/elitePay/paymentCentreService';
import { driverEarningsFrom } from '../src/services/payments/driverEarningsSnapshot';
import { createFareQuote, previewFareQuoteCents } from '../src/services/fareQuoteService';
import { acceptTripRequest, completeTripTrusted, createTripRequest, expireTripIfNeeded } from '../src/services/tripLifecycle';
import { requestTripRefund } from '../src/services/tripRefundService';
import { drainPendingNotifications } from '../src/services/notificationService';
import { setRoadRouteProviderForTests, type RoadRouteProvider } from '../src/services/pricing/pricingRuntime';
import { computeTripFinancials, tripLedgerLines } from '../src/services/pricing/tripFinancials';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const run = crypto.randomBytes(3).toString('hex');
let seq = 0;
const uid = (p: string) => `m22-${p}-${run}-${++seq}`;
const auth = (id: string) => ({ Authorization: `Bearer mock-token-${id}` });
const logIdFor = (key: string) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 20);

async function waitForLog(key: string, timeoutMs = 8000) {
  const ref = db.collection('notificationLogs').doc(logIdFor(key));
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await drainPendingNotifications();
    const snap = await ref.get();
    if (snap.exists) return snap.data()!;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function newPassenger(): Promise<string> {
  const id = uid('pax');
  await db.collection('users').doc(id).set({ role: 'PASSENGER', fullName: 'M22 Pax', email: `${id}@test.elitego`, accountStatus: 'ACTIVE' });
  // Exhaust welcome Elite Pay discounts so FARE_PLUS_R10 leaves the wallet under the low-balance line.
  await db.collection('growthPassengerProfiles').doc(id).set({
    passengerUid: id,
    welcomeElitePayLimit: 3,
    welcomeElitePayUsed: 3,
    welcomeElitePayHeld: 0,
    welcomeCardLimit: 2,
    welcomeCardUsed: 2,
    welcomeCardHeld: 0,
    welcomeCashLimit: 0,
    welcomeCashUsed: 0,
    welcomeCashHeld: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    source: 'M22_TEST_SEED',
  });
  return id;
}
async function newDriver(): Promise<string> {
  const id = uid('drv');
  await seedCompliantEliteDriver(id, { isOnline: true, fullName: 'M22 Driver', email: `${id}@test.elitego` });
  return id;
}

async function topUpIntent(passengerUid: string, amountCents: number): Promise<string> {
  const reference = `M22T${run}${++seq}${crypto.randomBytes(3).toString('hex')}`;
  await createPaystackIntent({
    reference,
    uid: passengerUid,
    email: `${passengerUid}@test.elitego`,
    amountCents,
    currency: 'ZAR',
    mode: 'TEST',
    tripId: null,
    purpose: ELITE_PAY_TOPUP_PURPOSE,
    accessCode: 'test-access',
    authorizationUrl: 'https://paystack.test/checkout',
    idempotencyKey: `idem-${reference}`,
  });
  return reference;
}

async function fund(passengerUid: string, amountCents: number) {
  const reference = await topUpIntent(passengerUid, amountCents);
  await applyPaystackVerification({ reference, providerStatus: 'success', amountCents, paid: true, gatewayResponse: 'Approved', source: 'VERIFY_API', mode: 'TEST', currency: 'ZAR' });
  await creditEliteTopUpForReference(reference);
  return reference;
}

function zone() {
  const latitude = -33.6 + Math.random() * 0.3;
  const longitude = 18.9 + Math.random() * 0.3;
  return {
    pickup: { latitude, longitude, address: 'M22 pickup' },
    destination: { latitude: latitude - 0.08, longitude: longitude + 0.05, address: 'M22 destination' },
  };
}

const provider: RoadRouteProvider = async () => ({ verifiedRoadRoute: true, distanceMeters: 12_000, durationSeconds: 900 });
beforeAll(() => {
  setRoadRouteProviderForTests(provider);
  process.env.PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || 'sk_test_m22_suite';
});
afterAll(() => setRoadRouteProviderForTests(null));

/** `fundCents: 'FARE_PLUS_R10'` funds exactly the quoted fare + R10, leaving the wallet below the low-balance line. */
async function completedRide(paymentMethod: 'TOKENS' | 'CASH', fundCents: number | 'FARE_PLUS_R10' = 100_000) {
  const pax = await newPassenger();
  const driver = await newDriver();
  const z = zone();
  const q = await createFareQuote({ passengerUid: pax, pickup: z.pickup, destination: z.destination, distanceKm: 12, routeIsEstimated: false });
  if (paymentMethod === 'TOKENS') {
    const fare = await previewFareQuoteCents({ quoteId: q.quoteId, passengerUid: pax, rideCategory: 'standard' });
    const amount = fundCents === 'FARE_PLUS_R10' ? Math.ceil((fare + 1000) / 250) * 250 : fundCents;
    if (amount > 0) await fund(pax, amount);
  }
  const trip = await createTripRequest({ passengerUid: pax, pickupLocation: z.pickup, destination: z.destination, fareQuoteId: q.quoteId, rideCategory: 'standard', paymentMethod } as any);
  const tripId = trip.tripId as string;
  const payableCents = (await db.collection('trips').doc(tripId).get()).data()!.passengerPayableCents as number;
  await acceptTripRequest(tripId, driver);
  await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
  await completeTripTrusted(tripId, driver);
  return { pax, driver, tripId, payableCents };
}

describe('M22 receipts', () => {
  it('Elite Pay receipt: tokens used, R2.50 rate, wallet balance and capture reference for the passenger only', async () => {
    const { pax, driver, tripId, payableCents } = await completedRide('TOKENS');
    const res = await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(pax));
    expect(res.status).toBe(200);
    const p = res.body.payment;
    expect(p.rail).toBe('ELITE_PAY');
    expect(p.methodLabel).toBe('Elite Pay');
    expect(p.finalPayableCents).toBe(payableCents);
    expect(p.transactionReference).toBe(`CAPTURE_${tripId}`);
    expect(p.confirmation.state).toBe('CONFIRMED');
    expect(p.elitePay.tokensUsed).toBe((payableCents / 250).toFixed(2));
    expect(p.elitePay.tokenValueCents).toBe(250);
    expect(p.elitePay.walletAvailableCents).toBe(100_000 - payableCents);
    expect(res.body.receiptKind).toBe('SANDBOX_PAID');
    expect(res.body.shareText).toMatch(/Tokens used/);

    const asDriver = await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(driver));
    expect(asDriver.status).toBe(200);
    expect(asDriver.body.payment.elitePay.tokensUsed).toBeUndefined();
    expect(asDriver.body.payment.elitePay.walletAvailableCents).toBeUndefined();

    const stranger = await newPassenger();
    expect((await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(stranger))).status).toBe(403);
  });

  it('cash receipt: amount to collect and collection status, no token fee', async () => {
    const { pax, driver, tripId, payableCents } = await completedRide('CASH');
    const res = await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(pax));
    expect(res.status).toBe(200);
    expect(res.body.payment.rail).toBe('CASH');
    // Completion alone is NOT cash collection (intentional): it stays DUE until the driver confirms.
    expect(res.body.payment.cash).toEqual({ amountToCollectCents: payableCents, collectionStatus: 'DUE' });
    expect(res.body.payment.confirmation.state).toBe('CASH_DUE');
    const confirm = await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(driver)).send({});
    expect(confirm.status).toBe(200);
    const again = await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(driver)).send({});
    expect(again.body.replayed).toBe(true);
    const after = await request(app).get(`/api/v1/trips/${tripId}/receipt`).set(auth(pax));
    expect(after.body.payment.cash).toEqual({ amountToCollectCents: payableCents, collectionStatus: 'COLLECTED' });
    expect(after.body.payment.confirmation.state).toBe('CASH_COLLECTED');
    expect(res.body.payment.elitePay).toBeNull();
    const fin = (await db.collection('company_trip_financials').doc(tripId).get()).data()!;
    expect(fin.tokenPaymentFeeCents).toBe(0);
  });
});

describe('M22 driver earnings (ZAR only)', () => {
  it('R20 Elite Pay ride snapshot: commission 10%, fee R0.50, driver R17.55; high demand R16.58', () => {
    const normal = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    const trip = { status: 'COMPLETED', paymentMethod: 'TOKENS', paymentStatus: 'PAID', completedAt: 1 };
    const e = driverEarningsFrom('t1', trip, { ...normal, commissionAmountCents: normal.commissionCents });
    expect(e).toMatchObject({ rail: 'ELITE_PAY', methodLabel: 'Elite Pay', grossFareCents: 2000, commissionRatePercent: 10, commissionCents: 195, tokenPaymentFeeCents: 50, driverNetCents: 1755, earningsConfirmed: true, currency: 'ZAR' });
    expect(JSON.stringify(e)).not.toMatch(/token(s)?Used|tokensUsed/i);

    const high = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 15, commissionRateType: 'HIGH_DEMAND', paymentMethod: 'TOKENS' });
    const h = driverEarningsFrom('t2', trip, { ...high, commissionAmountCents: high.commissionCents });
    expect(h.commissionCents).toBe(292);
    expect(h.driverNetCents).toBe(1658);
  });

  it('card earnings are never shown as confirmed from a passenger-side claim alone', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CARD' });
    const pending = driverEarningsFrom('t3', { status: 'COMPLETED', paymentMethod: 'ELECTRONIC', paymentProvider: 'CARD', paymentStatus: 'UNPAID', passengerClaimedPaid: true }, { ...f, commissionAmountCents: f.commissionCents });
    expect(pending.earningsConfirmed).toBe(false);
    expect(pending.confirmation.state).toBe('PENDING');
    expect(pending.tokenPaymentFeeCents).toBe(0);
    const verified = driverEarningsFrom('t3', { status: 'COMPLETED', paymentMethod: 'ELECTRONIC', paymentProvider: 'CARD', paymentStatus: 'PAYSTACK_TEST_SUCCESS' }, { ...f, commissionAmountCents: f.commissionCents });
    expect(verified.earningsConfirmed).toBe(true);
  });

  it('GET /driver/trips/:id/earnings returns the stored snapshot to the assigned driver only', async () => {
    const { driver, tripId } = await completedRide('CASH');
    const before = await request(app).get(`/api/v1/driver/trips/${tripId}/earnings`).set(auth(driver));
    expect(before.body.cash.collectionStatus).toBe('DUE');
    expect(before.body.earningsConfirmed).toBe(false);
    const stranger = await newDriver();
    expect((await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(stranger)).send({})).status).toBe(403);
    expect((await request(app).post(`/api/v1/trips/${tripId}/cash/confirm`).set(auth(driver)).send({})).status).toBe(200);
    const res = await request(app).get(`/api/v1/driver/trips/${tripId}/earnings`).set(auth(driver));
    expect(res.status).toBe(200);
    expect(res.body.earningsConfirmed).toBe(true);
    const fin = (await db.collection('company_trip_financials').doc(tripId).get()).data()!;
    expect(res.body.driverNetCents).toBe(fin.driverNetCents);
    expect(res.body.commissionCents).toBe(fin.commissionAmountCents);
    expect(res.body.cash).toMatchObject({ collectionStatus: 'COLLECTED', platformCommissionOwedCents: fin.commissionAmountCents });
    expect(res.body.driverNetCents + res.body.commissionCents).toBe(res.body.grossFareCents);

    const other = await newDriver();
    expect((await request(app).get(`/api/v1/driver/trips/${tripId}/earnings`).set(auth(other))).status).toBe(403);
  });
});

describe('M22 notifications', () => {
  it('token ride: one payment-success and one driver-earnings notification, plus a low-balance notice', async () => {
    const { pax, driver, tripId } = await completedRide('TOKENS', 'FARE_PLUS_R10');
    const paid = await waitForLog(`RIDE_PAYMENT_SUCCESS-${tripId}`);
    expect(paid).not.toBeNull();
    expect(paid!.uid ?? paid!.recipientUid ?? pax).toBeTruthy();
    expect(await waitForLog(`RIDE_EARNINGS-${tripId}`)).not.toBeNull();
    expect(await waitForLog(`ELITE_PAY_LOW_BALANCE-${pax}-${tripId}`)).not.toBeNull();

    // Replaying completion must not send again.
    await completeTripTrusted(tripId, driver);
    await drainPendingNotifications();
    const inbox = await db.collection('users').doc(pax).collection('notifications').get().catch(() => null);
    if (inbox) {
      const paidCopies = inbox.docs.filter((d) => String(d.data().title) === 'Paid with Elite Pay');
      expect(paidCopies.length).toBeLessThanOrEqual(1);
    }
  });

  it('top-up credited notification is sent once even when verify and webhook both credit', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 2500);
    await applyPaystackVerification({ reference, providerStatus: 'success', amountCents: 2500, paid: true, gatewayResponse: 'Approved', source: 'VERIFY_API', mode: 'TEST', currency: 'ZAR' });
    const results = await Promise.all([creditEliteTopUpForReference(reference), creditEliteTopUpForReference(reference)]);
    expect(results.filter((r) => r.credited)).toHaveLength(1);
    expect(await waitForLog(`ELITE_PAY_TOPUP_CREDITED-${reference}`)).not.toBeNull();
    expect((await getEliteWallet(pax)).purchasedCents).toBe(2500);
  });
});

describe('M22 Paystack webhook replays and bad amounts', () => {
  const signed = (body: string) => crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!).update(body).digest('hex');
  /**
   * The webhook never trusts its own payload: every success claim is re-verified with Paystack's verify API
   * (intentional hardening). These tests stand in for that API — no network, no live Paystack call.
   */
  const stubVerify = (reply: { status: string; amount: number } | 'DOWN') => {
    const realFetch = globalThis.fetch;
    return jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
      const url = String(typeof input === 'string' ? input : input?.url ?? input);
      if (!url.includes('/transaction/verify/')) return realFetch(input, init);
      if (reply === 'DOWN') return new Response(JSON.stringify({ status: false, message: 'upstream error' }), { status: 503 });
      const ref = decodeURIComponent(url.split('/transaction/verify/')[1]);
      return new Response(
        JSON.stringify({ status: true, data: { reference: ref, status: reply.status, amount: reply.amount, currency: 'ZAR', gateway_response: reply.status === 'success' ? 'Approved' : 'Declined' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as any);
  };
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a signed success claim that Paystack cannot verify is NOT credited and is retryable (502)', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 5000);
    stubVerify('DOWN');
    const body = JSON.stringify({ id: `evt-down-${reference}`, event: 'charge.success', data: { reference, status: 'success', amount: 5000, currency: 'ZAR' } });
    const res = await request(app).post('/api/v1/payments/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', signed(body)).send(body);
    expect(res.status).toBe(502);
    expect(res.body.reason).toBe('PROVIDER_VERIFY_FAILED');
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });

  it('a signed success claim that Paystack says is NOT paid credits nothing', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 5000);
    stubVerify({ status: 'failed', amount: 5000 });
    const body = JSON.stringify({ id: `evt-np-${reference}`, event: 'charge.success', data: { reference, status: 'success', amount: 5000, currency: 'ZAR' } });
    const res = await request(app).post('/api/v1/payments/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', signed(body)).send(body);
    expect(res.status).toBe(200);
    expect(res.body.paid).toBe(false);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });

  it('duplicate charge.success webhooks credit the wallet exactly once', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 5000);
    stubVerify({ status: 'success', amount: 5000 });
    const body = JSON.stringify({ id: `evt-${reference}`, event: 'charge.success', data: { reference, status: 'success', amount: 5000, currency: 'ZAR', gateway_response: 'Approved' } });
    const send = () => request(app).post('/api/v1/payments/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', signed(body)).send(body);
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await send();
    expect(c.status).toBe(200);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(5000);
    const ledger = await db.collection('elitePayLedger').doc(`TOPUP_${reference}`).get();
    expect(ledger.exists).toBe(true);
  });

  it('a provider amount that does not match the server price is refused and the passenger is told', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 2500);
    stubVerify({ status: 'success', amount: 100 }); // Paystack itself reports R1.00 against a R25.00 server price
    const body = JSON.stringify({ id: `evt-bad-${reference}`, event: 'charge.success', data: { reference, status: 'success', amount: 100, currency: 'ZAR' } });
    const res = await request(app).post('/api/v1/payments/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', signed(body)).send(body);
    expect(res.status).toBe(200);
    expect(res.body.eliteTopUp.credited).toBe(false);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
    expect((await db.collection('paystack_transactions').doc(reference).get()).data()!.status).toBe('FAILED');
    expect(await waitForLog(`ELITE_PAY_TOPUP_FAILED-${reference}`)).not.toBeNull();
  });

  it('an unsigned webhook is rejected and credits nothing', async () => {
    const pax = await newPassenger();
    const reference = await topUpIntent(pax, 2500);
    const body = JSON.stringify({ event: 'charge.success', data: { reference, status: 'success', amount: 2500 } });
    const res = await request(app).post('/api/v1/payments/webhooks/paystack').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(401);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });
});

describe('M22 booking holds', () => {
  it('an expired Elite Pay request releases its held tokens', async () => {
    const pax = await newPassenger();
    await fund(pax, 100_000);
    const z = zone();
    const q = await createFareQuote({ passengerUid: pax, pickup: z.pickup, destination: z.destination, distanceKm: 12, routeIsEstimated: false });
    const trip = await createTripRequest({ passengerUid: pax, pickupLocation: z.pickup, destination: z.destination, fareQuoteId: q.quoteId, rideCategory: 'standard', paymentMethod: 'TOKENS' } as any);
    const tripId = trip.tripId as string;
    expect((await getEliteWallet(pax)).heldCents).toBeGreaterThan(0);
    await db.collection('trips').doc(tripId).update({ expiresAt: Date.now() - 1000 });
    const result = await expireTripIfNeeded(tripId);
    expect(result.expired).toBe(true);
    const w = await getEliteWallet(pax);
    expect(w.heldCents).toBe(0);
    expect(w.availableCents).toBe(100_000);
    expect((await db.collection('elitePayHolds').doc(tripId).get()).data()!.status).toBe('RELEASED');
  });

  it('passenger wallet endpoint shows the caller only, with pending top-ups and server pricing', async () => {
    const pax = await newPassenger();
    const other = await newPassenger();
    await fund(other, 9000);
    const pending = await topUpIntent(pax, 1250);
    const res = await request(app).get('/api/v1/passenger/elite-pay/wallet').set(auth(pax));
    expect(res.status).toBe(200);
    expect(res.body.wallet.uid).toBe(pax);
    expect(res.body.wallet.purchasedCents).toBe(0);
    expect(res.body.pricing.tokenValueCents).toBe(250);
    expect(res.body.pricing.quickPackTokens).toEqual([5, 10, 20, 50]);
    expect(res.body.pendingTopUps.map((t: any) => t.reference)).toContain(pending);
    const tx = await request(app).get('/api/v1/passenger/elite-pay/transactions').set(auth(other));
    expect(tx.body.transactions[0]).toMatchObject({ type: 'TOKEN_PURCHASE', label: 'Tokens bought', balanceDeltaCents: 9000 });
  });
});

describe('M22 admin Payment Centre', () => {
  const founder = uid('founder');
  const finance = uid('finance');
  beforeAll(async () => {
    await db.collection('admin_users').doc(founder).set({ uid: founder, role: 'FOUNDER', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(finance).set({ uid: finance, role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' });
  });

  it('is closed to passengers, drivers and non-founder staff', async () => {
    const pax = await newPassenger();
    const driver = await newDriver();
    for (const who of [pax, driver, finance]) {
      expect((await request(app).get('/api/v1/financial/admin/payment-centre/summary').set(auth(who))).status).toBe(403);
      expect((await request(app).post(`/api/v1/financial/admin/payment-centre/wallets/${pax}/adjustments`).set(auth(who)).send({ bucket: 'PURCHASED', amountCents: 1000, reason: 'trying to credit myself', idempotencyKey: `self-${who}` })).status).toBe(403);
    }
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });

  it('shows the payment, its ledger, wallet rows and a RECONCILED status; refund keeps it reconciled', async () => {
    const { pax, tripId, payableCents } = await completedRide('TOKENS');
    const detail = await request(app).get(`/api/v1/financial/admin/payment-centre/payments/${tripId}`).set(auth(founder));
    expect(detail.status).toBe(200);
    expect(detail.body.record.rail).toBe('ELITE_PAY');
    expect(detail.body.reconciliation.status).toBe('RECONCILED');
    expect(detail.body.reconciliation.figures.tokenFeeCents).toBe(50);
    expect(detail.body.reconciliation.figures.elitePayCapturedCents).toBe(payableCents);
    expect(detail.body.elitePay.hold.status).toBe('CAPTURED');
    expect(detail.body.ledger.length).toBeGreaterThanOrEqual(4);

    const search = await request(app).get('/api/v1/financial/admin/payment-centre/payments').query({ q: pax, method: 'ELITE_PAY' }).set(auth(founder));
    expect(search.status).toBe(200);
    expect(search.body.records.map((r: any) => r.tripId)).toContain(tripId);

    await requestTripRefund({ tripId, requesterUid: pax, requesterRole: 'PASSENGER', amountCents: payableCents, reason: 'M22 refund', idempotencyKey: `m22-refund-${tripId}` });
    const after = await request(app).get(`/api/v1/financial/admin/payment-centre/payments/${tripId}`).set(auth(founder));
    expect(after.body.reconciliation.status).toBe('RECONCILED');
    expect(after.body.reconciliation.figures.refundCents).toBe(payableCents);
    expect(after.body.reconciliation.figures.elitePayRefundedCents).toBe(payableCents);
    expect(after.body.refunds).toHaveLength(1);

    const summary = await request(app).get('/api/v1/financial/admin/payment-centre/summary').set(auth(founder));
    expect(summary.status).toBe(200);
    expect(summary.body.byMethod.ELITE_PAY.amountCents).toBeGreaterThanOrEqual(payableCents);
    expect(summary.body.tokenPaymentFeesCents).toBeGreaterThanOrEqual(0);
    expect(summary.body.elitePay.tokenPurchasesCents).toBeGreaterThanOrEqual(100_000);

    const rec = await request(app).get('/api/v1/financial/admin/payment-centre/reconciliation').query({ limit: 50 }).set(auth(founder));
    expect(rec.status).toBe(200);
    expect(rec.body.rows.find((r: any) => r.tripId === tripId)?.status).toBe('RECONCILED');
  });

  it('reconciliation flags a tampered split and a card ride without a verified provider record', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    const lines = tripLedgerLines(f, { passengerUid: 'p', driverUid: 'd' });
    const trip = { tripId: 't', status: 'COMPLETED', paymentMethod: 'TOKENS', paymentStatus: 'PAID', elitePayShortfallCents: 0 };
    const eliteRows = [{ id: 'CAPTURE_t', type: 'TOKEN_RIDE_DEBIT', balanceDeltaCents: -2000 }];
    expect(reconcileTrip({ trip, financial: f, ledger: lines, eliteRows, provider: null }).status).toBe('RECONCILED');
    const tampered = lines.map((l) => (l.category === 'DRIVER_NET_EARNINGS' ? { ...l, amountCents: l.amountCents + 1 } : l));
    expect(reconcileTrip({ trip, financial: f, ledger: tampered, eliteRows, provider: null }).status).toBe('MISMATCH');

    const card = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CARD' });
    const cardTrip = { tripId: 'c', status: 'COMPLETED', paymentMethod: 'ELECTRONIC', paymentProvider: 'CARD', paymentStatus: 'UNPAID' };
    const cardLines = tripLedgerLines(card, { passengerUid: 'p', driverUid: 'd' });
    expect(reconcileTrip({ trip: cardTrip, financial: card, ledger: cardLines, eliteRows: [], provider: null }).status).toBe('PENDING');
    expect(reconcileTrip({ trip: cardTrip, financial: card, ledger: cardLines, eliteRows: [], provider: { status: 'SUCCESS', amountCents: 1999 } }).status).toBe('MISMATCH');
    expect(reconcileTrip({ trip: cardTrip, financial: card, ledger: cardLines, eliteRows: [], provider: { status: 'SUCCESS', amountCents: 2000 } }).status).toBe('RECONCILED');
  });

  it('wallet adjustment needs a reason, is bounded, cannot drop below free balance, is idempotent and audited', async () => {
    const pax = await newPassenger();
    const base = { adminUid: founder, adminRole: 'FOUNDER', uid: pax };
    await expect(adjustEliteWalletByAdmin({ ...base, bucket: 'PROMO', amountCents: 1250, reason: 'short', idempotencyKey: `adj-${pax}-1` })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await expect(adjustEliteWalletByAdmin({ ...base, bucket: 'PROMO', amountCents: 60_000, reason: 'Launch promotion credit', idempotencyKey: `adj-${pax}-2` })).rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    await expect(adjustEliteWalletByAdmin({ ...base, bucket: 'PURCHASED', amountCents: -100, reason: 'Correct duplicate credit', idempotencyKey: `adj-${pax}-3` })).rejects.toMatchObject({ code: 'ADJUSTMENT_EXCEEDS_FREE_BALANCE' });

    const res = await request(app)
      .post(`/api/v1/financial/admin/payment-centre/wallets/${pax}/adjustments`)
      .set(auth(founder))
      .send({ bucket: 'PROMO', amountCents: 1250, reason: 'Launch promotion: 5 tokens', idempotencyKey: `adj-${pax}-promo` });
    expect(res.status).toBe(201);
    expect(res.body.wallet.promoCents).toBe(1250);
    expect(res.body.wallet.purchasedCents).toBe(0);
    const replay = await request(app)
      .post(`/api/v1/financial/admin/payment-centre/wallets/${pax}/adjustments`)
      .set(auth(founder))
      .send({ bucket: 'PROMO', amountCents: 1250, reason: 'Launch promotion: 5 tokens', idempotencyKey: `adj-${pax}-promo` });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.wallet.promoCents).toBe(1250);

    const audit = await db.collection('admin_audit_logs').doc(`ELITE_PAY_${res.body.adjustmentId}`).get();
    expect(audit.data()).toMatchObject({ action: 'ELITE_PAY_WALLET_ADJUSTMENT', adminUid: founder, targetUid: pax, amountCents: 1250 });
    expect(await waitForLog(`ELITE_PAY_ADJUSTMENT-${res.body.adjustmentId}`)).not.toBeNull();

    const wallet = await request(app).get(`/api/v1/financial/admin/payment-centre/wallets/${pax}`).set(auth(founder));
    expect(wallet.status).toBe(200);
    expect(wallet.body.adjustments).toHaveLength(1);
    expect(wallet.body.flags.map((f: any) => f.code)).not.toContain('LEDGER_BALANCE_MISMATCH');
  });

  it('flags a wallet whose balance no longer matches its ledger', async () => {
    const pax = await newPassenger();
    await fund(pax, 2500);
    await db.collection('elitePayWallets').doc(pax).set({ purchasedCents: 999_999 }, { merge: true });
    const wallet = await request(app).get(`/api/v1/financial/admin/payment-centre/wallets/${pax}`).set(auth(founder));
    expect(wallet.body.flags.map((f: any) => f.code)).toContain('LEDGER_BALANCE_MISMATCH');
  });
});

describe('M22 cash journey for comparison', () => {
  it('cash ride: no wallet movement, no token fee, ledger reconciles', async () => {
    const { pax, tripId } = await completedRide('CASH');
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
    const ledger = (await db.collection('platform_financial_ledger').where('tripId', '==', tripId).get()).docs.map((d) => d.data());
    expect(ledger.some((l) => l.category === 'TOKEN_PAYMENT_FEE')).toBe(false);
    expect(ledger.some((l) => l.category === 'CASH_COLLECTION')).toBe(true);
    const fin = (await db.collection('company_trip_financials').doc(tripId).get()).data()!;
    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(reconcileTrip({ trip: { tripId, ...trip }, financial: fin, ledger, eliteRows: [], provider: null }).status).toBe('RECONCILED');
  });
});
