/**
 * M22 Elite Pay wallet — end to end on the Firestore emulator.
 * Covers top-up credit (exactly once), holds, capture, release, concurrency, shortfall, refunds,
 * the daily purchase cap, and a full token ride (booking → completion) with ledger reconciliation.
 */
import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { db } from '../src/config/firebase';
import { createPaystackIntent, applyPaystackVerification } from '../src/services/paystackTransactions';
import {
  creditEliteTopUpForReference,
  creditEliteRefund,
  ELITE_PAY_TOPUP_PURPOSE,
  getEliteWallet,
  holdEliteFareForTrip,
  prepareEliteCaptureInTx,
  releaseEliteHoldForTrip,
  planEliteSpend,
  quoteEliteTopUp,
  startEliteTopUp,
} from '../src/services/elitePay/elitePayService';
import { createFareQuote } from '../src/services/fareQuoteService';
import {
  acceptTripRequest,
  cancelTripTrusted,
  completeTripTrusted,
  createTripRequest,
} from '../src/services/tripLifecycle';
import { requestTripRefund } from '../src/services/tripRefundService';
import { setRoadRouteProviderForTests, type RoadRouteProvider } from '../src/services/pricing/pricingRuntime';
import { computeTripFinancials, allocateRefund } from '../src/services/pricing/tripFinancials';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const run = crypto.randomBytes(3).toString('hex');
let seq = 0;
const uid = (p: string) => `ep-${p}-${run}-${++seq}`;

async function newPassenger(): Promise<string> {
  const id = uid('pax');
  await db.collection('users').doc(id).set({ role: 'PASSENGER', fullName: 'Elite Pay Pax', email: `${id}@test.elitego`, accountStatus: 'ACTIVE' });
  return id;
}
async function newDriver(): Promise<string> {
  const id = uid('drv');
  await seedCompliantEliteDriver(id, { isOnline: true, fullName: 'Elite Pay Driver', email: `${id}@test.elitego` });
  return id;
}

/** Simulates a verified Paystack SUCCESS for a top-up, then credits it through the real code path. */
async function verifiedTopUp(passengerUid: string, amountCents: number, credit = true): Promise<string> {
  const reference = `EPT${run}${++seq}${crypto.randomBytes(3).toString('hex')}`;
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
  await applyPaystackVerification({
    reference,
    providerStatus: 'success',
    amountCents,
    paid: true,
    gatewayResponse: 'Approved',
    source: 'VERIFY_API',
    mode: 'TEST',
    currency: 'ZAR',
  });
  if (credit) await creditEliteTopUpForReference(reference);
  return reference;
}

/** Runs capture exactly as completeTripTrusted does: plan inside a transaction, then apply. */
async function captureInTx(passengerUid: string, tripId: string, finalCents: number) {
  return db.runTransaction(async (tx) => {
    const plan = await prepareEliteCaptureInTx(tx, { uid: passengerUid, tripId, finalCents });
    plan.apply();
    return plan;
  });
}

function zone() {
  const latitude = -34.2 + Math.random() * 0.3;
  const longitude = 18.3 + Math.random() * 0.3;
  return {
    pickup: { latitude, longitude, address: 'EP pickup' },
    destination: { latitude: latitude - 0.08, longitude: longitude + 0.05, address: 'EP destination' },
  };
}

let routeMeters = 12_000;
const provider: RoadRouteProvider = async () => ({ verifiedRoadRoute: true, distanceMeters: routeMeters, durationSeconds: 900 });

beforeAll(() => setRoadRouteProviderForTests(provider));
afterAll(() => setRoadRouteProviderForTests(null));

/** Books an Elite Pay ride for a 12 km standard trip. Returns the trip id and the server-priced payable. */
async function bookTokenRide(passengerUid: string) {
  const z = zone();
  const q = await createFareQuote({ passengerUid, pickup: z.pickup, destination: z.destination, distanceKm: 12, routeIsEstimated: false });
  const trip = await createTripRequest({
    passengerUid,
    pickupLocation: z.pickup,
    destination: z.destination,
    fareQuoteId: q.quoteId,
    rideCategory: 'standard',
    paymentMethod: 'TOKENS',
  } as any);
  const doc = (await db.collection('trips').doc(trip.tripId).get()).data()!;
  return { tripId: trip.tripId as string, payableCents: doc.passengerPayableCents as number, trip: doc };
}

const ledgerFor = async (tripId: string) =>
  (await db.collection('platform_financial_ledger').where('tripId', '==', tripId).get()).docs.map((d) => d.data() as any);
const sumCat = (rows: any[], cat: string) => rows.filter((r) => r.category === cat).reduce((a, r) => a + r.amountCents, 0);

describe('Elite Pay — pure rules', () => {
  it('quotes tokens at R2.50 with no purchase fee and rejects invalid counts', () => {
    expect(quoteEliteTopUp(8)).toEqual({ tokens: 8, amountCents: 2000, tokenValueCents: 250 });
    expect(quoteEliteTopUp(50).amountCents).toBe(12500);
    expect(() => quoteEliteTopUp(0)).toThrow();
    expect(() => quoteEliteTopUp(2001)).toThrow();
    expect(() => quoteEliteTopUp(1.5)).toThrow();
  });

  it('spends promotional tokens before purchased tokens and never overdraws', () => {
    expect(planEliteSpend({ promo: 300, purchased: 5000 }, 2000)).toEqual({ fromPromo: 300, fromPurchased: 1700 });
    expect(planEliteSpend({ promo: 0, purchased: 1000 }, 1001)).toBeNull();
  });

  it('R20 normal Elite Pay ride: fee R0.50, commission R1.95, driver R17.55 (ZAR)', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    expect(f.passengerPayableCents).toBe(2000);
    expect(f.tokenPaymentFeeCents).toBe(50);
    expect(f.commissionBaseCents).toBe(1950);
    expect(f.commissionCents).toBe(195);
    expect(f.driverNetCents).toBe(1755);
  });

  it('R20 high-demand Elite Pay ride: fee R0.50, commission R2.92, driver R16.58 (half cent to driver)', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 15, commissionRateType: 'HIGH_DEMAND', paymentMethod: 'TOKENS' });
    expect(f.tokenPaymentFeeCents).toBe(50);
    expect(f.commissionCents).toBe(292);
    expect(f.driverNetCents).toBe(1658);
    expect(f.driverNetCents + f.commissionCents + f.tokenPaymentFeeCents).toBe(2000);
  });

  it('charges the token fee only on token rides, never on cash', () => {
    const cash = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'CASH' });
    expect(cash.tokenPaymentFeeCents).toBe(0);
    expect(cash.commissionCents).toBe(200);
    expect(cash.driverNetCents).toBe(1800);
  });

  it('a token refund reverses the fee and commission in proportion, reconciling to the cent', () => {
    const f = computeTripFinancials({ agreedFareCents: 2000, commissionRatePercent: 10, commissionRateType: 'STANDARD', paymentMethod: 'TOKENS' });
    const a = allocateRefund(f, 2000);
    expect(a.grossReversalCents).toBe(2000);
    expect(a.tokenFeeReversalCents).toBe(50);
    expect(a.commissionReversalCents).toBe(195);
    expect(a.driverNetReversalCents).toBe(1755);
  });
});

describe('Elite Pay — top-ups', () => {
  it('credits a verified top-up exactly once, even when two verifications race', async () => {
    const pax = await newPassenger();
    const ref = await verifiedTopUp(pax, 2500, false);
    const [a, b] = await Promise.all([creditEliteTopUpForReference(ref), creditEliteTopUpForReference(ref)]);
    expect([a.credited, b.credited].filter(Boolean)).toHaveLength(1);
    const w = await getEliteWallet(pax);
    expect(w.purchasedCents).toBe(2500);
    expect(w.availableTokensDisplay).toBe('10.00');
  });

  it('refuses to credit a top-up that has not been verified as successful', async () => {
    const pax = await newPassenger();
    const ref = `EPF${run}${++seq}`;
    await createPaystackIntent({
      reference: ref, uid: pax, email: `${pax}@test.elitego`, amountCents: 2500, currency: 'ZAR', mode: 'TEST',
      tripId: null, purpose: ELITE_PAY_TOPUP_PURPOSE, accessCode: 'x', authorizationUrl: 'https://paystack.test/x', idempotencyKey: `idem-${ref}`,
    });
    const result = await creditEliteTopUpForReference(ref);
    expect(result.credited).toBe(false);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });

  it('rejects a repeated top-up request with the same idempotency key without touching the provider', async () => {
    const pax = await newPassenger();
    const key = `idem-${pax}-buy-10`;
    await createPaystackIntent({
      reference: `EPI${run}${++seq}`, uid: pax, email: `${pax}@test.elitego`, amountCents: 2500, currency: 'ZAR', mode: 'TEST',
      tripId: null, purpose: ELITE_PAY_TOPUP_PURPOSE, accessCode: 'x', authorizationUrl: 'https://paystack.test/x', idempotencyKey: key,
    });
    const again = await startEliteTopUp({ uid: pax, email: `${pax}@test.elitego`, tokens: 10, idempotencyKey: key });
    expect(again.replayed).toBe(true);
    expect(again.amountCents).toBe(2500);
  });

  it('enforces the rolling 24-hour purchase cap before any provider call', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 499_000); // R4,990 of the R5,000 cap
    await expect(
      startEliteTopUp({ uid: pax, email: `${pax}@test.elitego`, tokens: 10, idempotencyKey: `cap-${pax}-xxxxx` })
    ).rejects.toMatchObject({ code: 'ELITE_PAY_DAILY_LIMIT', status: 429 });
  });
});

describe('Elite Pay — holds, capture and release', () => {
  it('a hold is idempotent per trip and capture is exactly once', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 5000);
    const tripId = `trip-${uid('h')}`;
    const first = await holdEliteFareForTrip({ uid: pax, tripId, amountCents: 2000 });
    const second = await holdEliteFareForTrip({ uid: pax, tripId, amountCents: 2000 });
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect((await getEliteWallet(pax)).heldCents).toBe(2000);

    const cap = await captureInTx(pax, tripId, 2000);
    expect(cap.consumedCents).toBe(2000);
    const replay = await captureInTx(pax, tripId, 2000);
    expect(replay.replayed).toBe(true);
    const w = await getEliteWallet(pax);
    expect(w.purchasedCents).toBe(3000);
    expect(w.heldCents).toBe(0);
  });

  it('three concurrent holds on R20 of balance: exactly two succeed, no overdraft', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 2000);
    const results = await Promise.allSettled([1, 2, 3].map((i) =>
      holdEliteFareForTrip({ uid: pax, tripId: `trip-race-${run}-${pax}-${i}`, amountCents: 1000 })
    ));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(2);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toMatchObject({ code: 'INSUFFICIENT_ELITE_PAY_BALANCE', status: 402 });
    const w = await getEliteWallet(pax);
    expect(w.heldCents).toBe(2000);
    expect(w.availableCents).toBe(0);
  });

  it('a concurrent double capture debits the wallet once', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 2000);
    const tripId = `trip-dbl-${run}-${pax}`;
    await holdEliteFareForTrip({ uid: pax, tripId, amountCents: 2000 });
    await Promise.all([captureInTx(pax, tripId, 2000), captureInTx(pax, tripId, 2000)]);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(0);
  });

  it('cancelling releases the hold and restores the full available balance', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 2000);
    const tripId = `trip-rel-${run}-${pax}`;
    await holdEliteFareForTrip({ uid: pax, tripId, amountCents: 2000 });
    expect((await getEliteWallet(pax)).availableCents).toBe(0);
    expect((await releaseEliteHoldForTrip(tripId, 'TEST_CANCEL')).released).toBe(true);
    expect((await releaseEliteHoldForTrip(tripId, 'TEST_CANCEL')).released).toBe(false);
    const w = await getEliteWallet(pax);
    expect(w.availableCents).toBe(2000);
    expect(w.purchasedCents).toBe(2000);
  });

  it('waiting time is charged from free balance; any unpaid remainder is recorded as shortfall', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 2500);
    const tripId = `trip-wait-${run}-${pax}`;
    await holdEliteFareForTrip({ uid: pax, tripId, amountCents: 2000 }); // free = 500
    const cap = await captureInTx(pax, tripId, 2300); // +300 extra, covered by free 500
    expect(cap.shortfallCents).toBe(0);
    expect(cap.consumedCents).toBe(2300);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(200);

    const pax2 = await newPassenger();
    await verifiedTopUp(pax2, 2000);
    const tripId2 = `trip-short-${run}-${pax2}`;
    await holdEliteFareForTrip({ uid: pax2, tripId: tripId2, amountCents: 2000 }); // free = 0
    const cap2 = await captureInTx(pax2, tripId2, 2300);
    expect(cap2.consumedCents).toBe(2000);
    expect(cap2.shortfallCents).toBe(300);
    expect((await getEliteWallet(pax2)).purchasedCents).toBe(0);
  });

  it('refund credits the wallet exactly once per refund id', async () => {
    const pax = await newPassenger();
    const refundKey = `rf-${run}-${pax}`;
    const a = await creditEliteRefund({ uid: pax, tripId: 'trip-x', amountCents: 2000, refundKey });
    const b = await creditEliteRefund({ uid: pax, tripId: 'trip-x', amountCents: 2000, refundKey });
    expect([a.credited, b.credited]).toEqual([true, false]);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(2000);
  });
});

describe('Elite Pay — trip lifecycle', () => {
  it('booking without enough tokens is refused and leaves no trip behind', async () => {
    const pax = await newPassenger();
    await expect(bookTokenRide(pax)).rejects.toMatchObject({ code: 'INSUFFICIENT_ELITE_PAY_BALANCE', status: 402 });
    const trips = await db.collection('trips').where('passengerUid', '==', pax).get();
    expect(trips.size).toBe(0);
  });

  it('cancelling a booked Elite Pay ride frees the held tokens', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 100_000);
    const { tripId, payableCents } = await bookTokenRide(pax);
    expect((await getEliteWallet(pax)).heldCents).toBe(payableCents);
    await cancelTripTrusted(tripId, pax, 'PASSENGER');
    const w = await getEliteWallet(pax);
    expect(w.heldCents).toBe(0);
    expect(w.availableCents).toBe(100_000);
  });

  it('full token ride: hold at booking, capture at completion, fee/commission/driver ledger reconcile', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 100_000); // R1,000
    const driver = await newDriver();
    const { tripId, payableCents } = await bookTokenRide(pax);
    expect((await getEliteWallet(pax)).heldCents).toBe(payableCents);

    await acceptTripRequest(tripId, driver);
    await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
    await completeTripTrusted(tripId, driver);

    const w = await getEliteWallet(pax);
    expect(w.heldCents).toBe(0);
    expect(w.purchasedCents).toBe(100_000 - payableCents);

    const trip = (await db.collection('trips').doc(tripId).get()).data()!;
    expect(trip.paymentMethod).toBe('TOKENS');
    expect(trip.paymentStatus).toBe('PAID');
    expect(trip.elitePayCapturedCents).toBe(payableCents);
    expect(trip.elitePayShortfallCents).toBe(0);

    const rows = await ledgerFor(tripId);
    // TRIP_FARE is always gross (agreed + waiting). Auto passenger welcome promos may reduce
    // passengerPayableCents below fareEstimateCents — do not equate TRIP_FARE to payable.
    const gross = Number(trip.finalFareCents ?? trip.fareEstimateCents ?? 0);
    const promoDiscount = Number(trip.promoDiscountCents ?? 0);
    expect(gross).toBeGreaterThanOrEqual(payableCents);
    expect(payableCents + promoDiscount).toBe(gross);
    expect(sumCat(rows, 'TRIP_FARE')).toBe(gross);
    expect(sumCat(rows, 'TOKEN_RIDE_DEBIT')).toBe(payableCents);
    if (promoDiscount > 0) {
      expect(sumCat(rows, 'PROMOTION_DISCOUNT')).toBe(promoDiscount);
    }
    expect(sumCat(rows, 'TOKEN_PAYMENT_FEE')).toBe(50);
    const commission = sumCat(rows, 'RIDE_COMMISSION');
    const driverNet = sumCat(rows, 'DRIVER_NET_EARNINGS');
    expect(commission).toBeGreaterThan(0);
    expect(driverNet + commission + 50).toBe(gross);
    expect(driverNet).toBeGreaterThan(0);

    // A duplicate completion request replays the soft-idempotent result and must not charge again.
    await completeTripTrusted(tripId, driver);
    expect((await getEliteWallet(pax)).purchasedCents).toBe(100_000 - payableCents);
    expect(sumCat(await ledgerFor(tripId), 'TOKEN_RIDE_DEBIT')).toBe(payableCents);
  });

  it('refunding a completed token ride returns the value to the wallet and reverses the ledger; over-refund is refused', async () => {
    const pax = await newPassenger();
    await verifiedTopUp(pax, 100_000);
    const driver = await newDriver();
    const { tripId, payableCents } = await bookTokenRide(pax);
    await acceptTripRequest(tripId, driver);
    await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
    await completeTripTrusted(tripId, driver);

    const refund = await requestTripRefund({
      tripId,
      requesterUid: pax,
      requesterRole: 'PASSENGER',
      amountCents: payableCents,
      reason: 'Test full refund',
      idempotencyKey: `tok-refund-${tripId}`,
    });
    expect(refund.refund.status).toBe('SUCCEEDED');
    expect((await getEliteWallet(pax)).purchasedCents).toBe(100_000);

    const rows = await ledgerFor(tripId);
    expect(rows.some((r) => r.category === 'REFUND')).toBe(true);
    expect(sumCat(rows, 'TOKEN_PAYMENT_FEE')).toBe(0);
    expect(sumCat(rows, 'RIDE_COMMISSION')).toBe(0);
    expect(sumCat(rows, 'DRIVER_NET_EARNINGS')).toBe(0);

    await expect(
      requestTripRefund({ tripId, requesterUid: pax, requesterRole: 'PASSENGER', amountCents: 1, reason: 'again', idempotencyKey: `tok-refund2-${tripId}` })
    ).rejects.toThrow(/exceeds|refundable/i);
  });
});
