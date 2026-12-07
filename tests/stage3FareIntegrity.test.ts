/**
 * M11/M21 Stage 3 — fare integrity end to end on the Firestore emulator:
 * Share billing, offer changes, trip-edit re-pricing, promo codes, refunds, duplicate payments.
 * Every test uses fresh passengers/drivers and a random Cape Town zone so runs never collide.
 */
import crypto from 'crypto';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { createFareQuote } from '../src/services/fareQuoteService';
import {
  acceptTripRequest,
  cancelTripTrusted,
  completeTripTrusted,
  createTripRequest,
  increaseTripFare,
  proposeTripFare,
  requestTripEdit,
} from '../src/services/tripLifecycle';
import { setRoadRouteProviderForTests, type RoadRouteProvider } from '../src/services/pricing/pricingRuntime';
import { divHalfUp, shareFareCents } from '../src/services/pricing/tripFinancials';
import { confirmTripRefundWithEvidence, requestTripRefund } from '../src/services/tripRefundService';
import { seedCompliantEliteDriver } from './fixtures/eliteDriver';

const run = crypto.randomBytes(3).toString('hex');
let seq = 0;
const uid = (p: string) => `s3-${p}-${run}-${++seq}`;

async function newPassenger(): Promise<string> {
  const id = uid('pax');
  await db.collection('users').doc(id).set({ role: 'PASSENGER', fullName: 'Stage3 Pax', email: `${id}@test.elitego`, accountStatus: 'ACTIVE' });
  return id;
}
async function newDriver(): Promise<string> {
  const id = uid('drv');
  await seedCompliantEliteDriver(id, { isOnline: true, fullName: 'Stage3 Driver', email: `${id}@test.elitego` });
  return id;
}
function zone() {
  const latitude = -34.2 + Math.random() * 0.3;
  const longitude = 18.3 + Math.random() * 0.3;
  return {
    pickup: { latitude, longitude, address: 'S3 pickup' },
    destination: { latitude: latitude - 0.08, longitude: longitude + 0.05, address: 'S3 destination' },
  };
}

async function book(opts: {
  passengerUid?: string;
  rideProduct?: 'STANDARD' | 'SHARE';
  promoCode?: string;
  paymentMethod?: 'CASH' | 'ELECTRONIC';
  paymentProvider?: 'PAYSHAP';
  z?: ReturnType<typeof zone>;
}) {
  const passengerUid = opts.passengerUid ?? (await newPassenger());
  const z = opts.z ?? zone();
  const q = await createFareQuote({ passengerUid, pickup: z.pickup, destination: z.destination, distanceKm: 12, routeIsEstimated: false, rideProduct: opts.rideProduct });
  const trip = await createTripRequest({
    passengerUid,
    pickupLocation: z.pickup,
    destination: z.destination,
    fareQuoteId: q.quoteId,
    rideCategory: 'standard',
    rideProduct: opts.rideProduct,
    seatsRequested: opts.rideProduct === 'SHARE' ? 1 : undefined,
    promoCode: opts.promoCode,
    paymentMethod: opts.paymentMethod,
    paymentProvider: opts.paymentProvider,
  } as any);
  const privateFareCents = q.categories.find((c: any) => c.id === 'standard')!.fareCents as number;
  return { passengerUid, tripId: trip.tripId as string, quote: q, privateFareCents, z };
}

const tripDoc = async (id: string) => (await db.collection('trips').doc(id).get()).data()!;
const companyDoc = async (id: string) => (await db.collection('company_trip_financials').doc(id).get()).data()!;

async function acceptStartComplete(tripId: string, driverUid: string) {
  await acceptTripRequest(tripId, driverUid);
  await db.collection('trips').doc(tripId).update({ status: 'IN_PROGRESS', startedAt: Date.now() - 60_000 });
  return completeTripTrusted(tripId, driverUid);
}

async function ledgerFor(tripId: string) {
  const snap = await db.collection('platform_financial_ledger').where('tripId', '==', tripId).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}
const total = (lines: any[], category: string) =>
  lines.filter((l) => l.category === category).reduce((a, l) => a + l.amountCents, 0);

async function seedPromo(o: Record<string, unknown> = {}) {
  const code = `S3${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const ref = db.collection('passengerPromotions').doc();
  await ref.set({
    id: ref.id,
    code,
    name: `Stage3 ${code}`,
    active: true,
    percentOff: null,
    amountOffCents: 2000,
    perAccountLimit: 1,
    fundingSource: 'ELITE_GO',
    redeemedCount: 0,
    reservedCount: 0,
    createdAt: Date.now(),
    ...o,
  });
  return { code, id: ref.id };
}

let routeMeters = 12_000;
let routeFails = false;
const provider: RoadRouteProvider = async (_k, _p, _d, stops) => {
  if (routeFails) throw new Error('router down');
  return { verifiedRoadRoute: true, distanceMeters: routeMeters + stops.length * 4_000, durationSeconds: 900 + stops.length * 300 };
};

beforeAll(() => setRoadRouteProviderForTests(provider));
afterAll(() => setRoadRouteProviderForTests(null));

describe('Share a Ride billing', () => {
  it('bills, settles, receipts and ledgers the 70% share fare — not the private fare', async () => {
    const { tripId, privateFareCents } = await book({ rideProduct: 'SHARE' });
    const expected = shareFareCents(privateFareCents, 7000);
    const t = await tripDoc(tripId);
    expect(t.fareEstimateCents).toBe(expected);
    expect(t.privateFareCents).toBe(privateFareCents);
    expect(t.shareSavingsCents).toBe(privateFareCents - expected);
    expect(t.passengerPayableCents).toBe(expected - (t.promoDiscountCents || 0));
    const quoted = await companyDoc(tripId);
    expect(quoted.commissionEstimateCents ?? quoted.estimateCents ?? null).not.toBe(divHalfUp(privateFareCents * 10, 100));

    const driver = await newDriver();
    await acceptStartComplete(tripId, driver);
    const done = await tripDoc(tripId);
    const s = (await companyDoc(tripId)).settlement;
    expect(s.agreedFareCents).toBe(expected);
    expect(done.finalFareCents).toBe(expected + (done.waitingChargesCents || 0));
    expect(done.receipt.passengerPayableCents).toBe(s.passengerPayableCents);
    expect(s.commissionCents).toBe(divHalfUp(s.grossFareCents * s.commissionRatePercent, 100));
    expect(s.driverNetCents + s.commissionCents).toBe(s.grossFareCents);

    const lines = await ledgerFor(tripId);
    expect(total(lines, 'TRIP_FARE')).toBe(s.grossFareCents);
    expect(total(lines, 'CASH_COLLECTION') + total(lines, 'PROMOTION_DISCOUNT')).toBe(s.grossFareCents);
    expect(total(lines, 'DRIVER_NET_EARNINGS') + total(lines, 'RIDE_COMMISSION')).toBe(s.grossFareCents);
  });

  it('multiple passengers each pay their own share of their own route', async () => {
    const a = await book({ rideProduct: 'SHARE' });
    const b = await book({ rideProduct: 'SHARE' });
    for (const x of [a, b]) {
      expect((await tripDoc(x.tripId)).fareEstimateCents).toBe(shareFareCents(x.privateFareCents, 7000));
    }
  });

  it('high demand: 15% commission is charged on the share fare', async () => {
    const z = zone();
    for (let i = 0; i < 6; i++) {
      await db.collection('trips').add({ status: 'REQUESTED', passengerUid: `s3-seed-${run}-${i}`, pickupLocation: z.pickup, createdAt: Date.now() });
    }
    const { tripId, privateFareCents } = await book({ rideProduct: 'SHARE', z });
    const driver = await newDriver();
    await acceptStartComplete(tripId, driver);
    const s = (await companyDoc(tripId)).settlement;
    expect(s.commissionRatePercent).toBe(15);
    expect(s.agreedFareCents).toBe(shareFareCents(privateFareCents, 7000));
    expect(s.commissionCents).toBe(divHalfUp(s.grossFareCents * 15, 100));
  });

  it('a cancelled shared booking releases its promo code and writes no ledger lines', async () => {
    const promo = await seedPromo();
    const { tripId, passengerUid } = await book({ rideProduct: 'SHARE', promoCode: promo.code });
    await cancelTripTrusted(tripId, passengerUid, 'PASSENGER');
    const r = (await db.collection('promoCodeRedemptions').doc(tripId).get()).data()!;
    expect(r.status).toBe('RELEASED');
    expect((await db.collection('passengerPromotions').doc(promo.id).get()).data()!.reservedCount).toBe(0);
    expect(await ledgerFor(tripId)).toHaveLength(0);
  });
});

describe('Offer changes', () => {
  it('an increase recomputes commission from the new amount, versions the offer and keeps history', async () => {
    const { tripId, passengerUid } = await book({});
    const before = await tripDoc(tripId);
    const newZar = before.fareEstimateCents / 100 + 10;
    const res = await increaseTripFare(tripId, passengerUid, newZar, { idempotencyKey: `inc-${run}-1`, clientOfferVersion: 1 });
    expect(res.offerVersion).toBe(2);
    const t = await tripDoc(tripId);
    expect(t.fareEstimateCents).toBe(before.fareEstimateCents + 1000);
    expect(t.offerVersion).toBe(2);
    const c = await companyDoc(tripId);
    expect(c.commissionEstimateCents).toBe(divHalfUp(t.fareEstimateCents * c.commissionRatePercent, 100));
    expect(c.driverNetEstimateCents).toBe(t.fareEstimateCents - c.commissionEstimateCents);
    const hist = await db.collection('company_trip_financials').doc(tripId).collection('history').get();
    expect(hist.docs.map((d) => d.data().kind)).toContain('OFFER_INCREASE');

    const replay = await increaseTripFare(tripId, passengerUid, newZar, { idempotencyKey: `inc-${run}-1`, clientOfferVersion: 1 });
    expect(replay.idempotentReplay).toBe(true);
    expect((await tripDoc(tripId)).offerVersion).toBe(2);

    await expect(
      increaseTripFare(tripId, passengerUid, newZar + 5, { idempotencyKey: `inc-${run}-2`, clientOfferVersion: 1 })
    ).rejects.toThrow(/outdated/);
  });

  it('two simultaneous increases on the same version: exactly one wins', async () => {
    const { tripId, passengerUid } = await book({});
    const base = (await tripDoc(tripId)).fareEstimateCents / 100;
    const results = await Promise.allSettled([
      increaseTripFare(tripId, passengerUid, base + 10, { idempotencyKey: `c-${run}-a`, clientOfferVersion: 1 }),
      increaseTripFare(tripId, passengerUid, base + 20, { idempotencyKey: `c-${run}-b`, clientOfferVersion: 1 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const t = await tripDoc(tripId);
    expect(t.offerVersion).toBe(2);
    const c = await companyDoc(tripId);
    expect(c.commissionEstimateCents).toBe(divHalfUp(t.fareEstimateCents * c.commissionRatePercent, 100));
  });

  it('a driver accepting a stale offer is refused; acceptance locks the snapshot; later changes are rejected', async () => {
    const { tripId, passengerUid } = await book({});
    const original = (await tripDoc(tripId)).fareEstimateCents;
    await increaseTripFare(tripId, passengerUid, original / 100 + 15, { idempotencyKey: `s-${run}`, clientOfferVersion: 1 });
    const driver = await newDriver();
    await expect(acceptTripRequest(tripId, driver, { fareCents: original })).rejects.toMatchObject({ code: 'OFFER_CHANGED', status: 409 });
    await acceptTripRequest(tripId, driver, { fareCents: original + 1500, offerVersion: 2 });
    const t = await tripDoc(tripId);
    expect(t.acceptedFinancialSnapshot).toMatchObject({ agreedFareCents: original + 1500, offerVersion: 2 });
    const c = await companyDoc(tripId);
    expect(c.acceptedFareCents).toBe(original + 1500);
    expect(c.acceptedCommissionEstimateCents).toBe(divHalfUp((original + 1500) * c.commissionRatePercent, 100));
    await expect(increaseTripFare(tripId, passengerUid, original / 100 + 30, { idempotencyKey: `s2-${run}` })).rejects.toThrow();
    await expect(proposeTripFare(tripId, passengerUid, original / 100 - 5)).rejects.toThrow();
    expect((await companyDoc(tripId)).acceptedFareCents).toBe(original + 1500);
  });

  it('a lowered offer recomputes commission and cannot compound below 70% of the initial quote', async () => {
    const { tripId, passengerUid } = await book({});
    const initial = (await tripDoc(tripId)).fareEstimateCents;
    const lower = Math.ceil(initial * 0.85) / 100;
    const res = await proposeTripFare(tripId, passengerUid, lower);
    expect(res.offerVersion).toBe(2);
    const t = await tripDoc(tripId);
    expect(t.fareEstimateCents).toBe(Math.round(lower * 100));
    const c = await companyDoc(tripId);
    expect(c.commissionEstimateCents).toBe(divHalfUp(t.fareEstimateCents * c.commissionRatePercent, 100));
    await expect(proposeTripFare(tripId, passengerUid, lower - 1)).rejects.toThrow(/already active/);
    await db.collection('trips').doc(tripId).update({ 'pendingFareProposal.expiresAt': Date.now() - 1 });
    const below = Math.floor(initial * 0.65) / 100;
    await expect(proposeTripFare(tripId, passengerUid, below)).rejects.toThrow(/minimum/);
  });
});

describe('Trip edits re-priced on the road route', () => {
  it('an increase waits for passenger approval, then applies with both snapshots and new commission', async () => {
    routeMeters = 12_000;
    const { tripId, passengerUid, z } = await book({});
    const before = await tripDoc(tripId);
    routeMeters = 30_000;
    const newDest = { address: 'Further away', latitude: z.destination.latitude - 0.1, longitude: z.destination.longitude };
    const ask = await requestTripEdit(tripId, passengerUid, { destination: newDest });
    expect(ask.editStatus).toBe('AWAITING_PASSENGER_APPROVAL');
    const q = ask.revisedQuote!;
    expect(q.originalFareCents).toBe(before.fareEstimateCents);
    expect(q.revisedFareCents).toBeGreaterThan(before.fareEstimateCents);
    expect(q.fareDifferenceCents).toBe(q.revisedFareCents - q.originalFareCents);
    expect(q.distanceMeters).toBe(30_000);
    expect(q.routeSource).toBe('SERVER_ROAD_ROUTE');
    expect(typeof q.pricingRuleVersion).toBe('string');
    expect(q.expiresAt).toBeGreaterThan(Date.now());
    const untouched = await tripDoc(tripId);
    expect(untouched.fareEstimateCents).toBe(before.fareEstimateCents);
    expect(untouched.destination.address).toBe(before.destination.address);

    const applied = await requestTripEdit(tripId, passengerUid, { destination: newDest, revisedQuoteId: q.quoteId });
    expect(applied.editStatus).toBe('APPLIED');
    const t = await tripDoc(tripId);
    expect(t.fareEstimateCents).toBe(q.revisedFareCents);
    expect(t.distanceKm).toBe(30);
    expect(t.destination.address).toBe('Further away');
    expect(t.originalTripSnapshot.fareEstimateCents).toBe(before.fareEstimateCents);
    expect(t.amendedTripSnapshot.fareEstimateCents).toBe(q.revisedFareCents);
    expect(t.editVersion).toBe(1);
    const c = await companyDoc(tripId);
    expect(c.commissionEstimateCents).toBe(divHalfUp(q.revisedFareCents * c.commissionRatePercent, 100));

    await expect(requestTripEdit(tripId, passengerUid, { destination: newDest, revisedQuoteId: q.quoteId })).rejects.toThrow(/already used|changed/);
  });

  it('added stops raise the fare (approval) and removed stops lower it (applied directly)', async () => {
    routeMeters = 12_000;
    const { tripId, passengerUid, z } = await book({});
    const base = (await tripDoc(tripId)).fareEstimateCents;
    const stop = { address: 'Stop A', latitude: z.pickup.latitude - 0.03, longitude: z.pickup.longitude + 0.02 };
    const ask = await requestTripEdit(tripId, passengerUid, { stops: [stop] });
    expect(ask.editStatus).toBe('AWAITING_PASSENGER_APPROVAL');
    await requestTripEdit(tripId, passengerUid, { stops: [stop], revisedQuoteId: ask.revisedQuote!.quoteId });
    const withStop = await tripDoc(tripId);
    expect(withStop.stops).toHaveLength(1);
    expect(withStop.fareEstimateCents).toBeGreaterThan(base);

    const removed = await requestTripEdit(tripId, passengerUid, { stops: [] });
    expect(removed.editStatus).toBe('APPLIED');
    const after = await tripDoc(tripId);
    expect(after.stops).toHaveLength(0);
    expect(after.fareEstimateCents).toBeLessThan(withStop.fareEstimateCents);
    expect(after.editVersion).toBe(2);
    expect(after.originalTripSnapshot.fareEstimateCents).toBe(base);
  });

  it('routing failure: 503, trip and fare unchanged, no distance invented', async () => {
    const { tripId, passengerUid, z } = await book({});
    const before = await tripDoc(tripId);
    routeFails = true;
    try {
      await expect(
        requestTripEdit(tripId, passengerUid, { destination: { address: 'X', latitude: z.destination.latitude - 0.05, longitude: z.destination.longitude } })
      ).rejects.toMatchObject({ status: 503, code: 'ROUTING_UNAVAILABLE' });
    } finally {
      routeFails = false;
    }
    const after = await tripDoc(tripId);
    expect(after.fareEstimateCents).toBe(before.fareEstimateCents);
    expect(after.distanceKm).toBe(before.distanceKm);
    expect(after.destination.address).toBe(before.destination.address);
    expect(after.editVersion).toBe(0);
  });

  it('two concurrent applications of one approved quote: exactly one succeeds', async () => {
    routeMeters = 12_000;
    const { tripId, passengerUid, z } = await book({});
    routeMeters = 25_000;
    const dest = { address: 'Concurrent', latitude: z.destination.latitude - 0.07, longitude: z.destination.longitude };
    const ask = await requestTripEdit(tripId, passengerUid, { destination: dest });
    const results = await Promise.allSettled([
      requestTripEdit(tripId, passengerUid, { destination: dest, revisedQuoteId: ask.revisedQuote!.quoteId }),
      requestTripEdit(tripId, passengerUid, { destination: dest, revisedQuoteId: ask.revisedQuote!.quoteId }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await tripDoc(tripId)).editVersion).toBe(1);
    routeMeters = 12_000;
  });

  it('an approved quote cannot be used for a different change', async () => {
    routeMeters = 12_000;
    const { tripId, passengerUid, z } = await book({});
    routeMeters = 25_000;
    const ask = await requestTripEdit(tripId, passengerUid, { destination: { address: 'A', latitude: z.destination.latitude - 0.07, longitude: z.destination.longitude } });
    await expect(
      requestTripEdit(tripId, passengerUid, {
        destination: { address: 'B', latitude: z.destination.latitude - 0.2, longitude: z.destination.longitude },
        revisedQuoteId: ask.revisedQuote!.quoteId,
      })
    ).rejects.toThrow(/does not match/);
    routeMeters = 12_000;
  });
});

describe('Promo codes', () => {
  it('reduces the payable, is consumed on completion, and the ledger separates every party', async () => {
    const promo = await seedPromo({ amountOffCents: 2500, fundingSource: 'SPONSOR', sponsorId: `sp-${run}`, sponsorName: 'Mall' });
    const { tripId } = await book({ promoCode: promo.code });
    const t = await tripDoc(tripId);
    expect(t.promoDiscountCents).toBe(2500);
    expect(t.passengerPayableCents).toBe(t.fareEstimateCents - 2500);
    expect(t.promoName).toBe(`Stage3 ${promo.code}`);

    const driver = await newDriver();
    await acceptStartComplete(tripId, driver);
    const s = (await companyDoc(tripId)).settlement;
    expect(s.promoDiscountCents).toBe(2500);
    expect(s.sponsorLiabilityCents).toBe(2500);
    expect(s.commissionCents).toBe(divHalfUp(s.grossFareCents * s.commissionRatePercent, 100));
    const done = await tripDoc(tripId);
    expect(done.receipt.passengerPayableCents).toBe(s.grossFareCents - 2500);

    const lines = await ledgerFor(tripId);
    expect(total(lines, 'PROMOTION_DISCOUNT')).toBe(2500);
    expect(total(lines, 'PROMOTION_SPONSOR_LIABILITY')).toBe(2500);
    expect(total(lines, 'CASH_COLLECTION')).toBe(s.grossFareCents - 2500);
    expect(total(lines, 'DRIVER_NET_EARNINGS')).toBe(s.driverNetCents);

    const r = (await db.collection('promoCodeRedemptions').doc(tripId).get()).data()!;
    expect(r.status).toBe('CONSUMED');
    const def = (await db.collection('passengerPromotions').doc(promo.id).get()).data()!;
    expect(def.redeemedCount).toBe(1);
    expect(def.reservedCount).toBe(0);
    expect(def.sponsorLiabilityCents).toBe(2500);

    // Cash trip: the driver collected the discounted amount, so the discount is reimbursed to the driver.
    // It is payable but not extra earnings: TRIP_EARNING already carries the full gross.
    const driverTx = (await db.collection('driverTransactions').where('tripId', '==', tripId).get()).docs.map((d) => d.data());
    expect(driverTx.filter((t) => t.type === 'PROMO_REIMBURSEMENT').map((t) => t.amountCents)).toEqual([2500]);
    expect(driverTx.filter((t) => t.type === 'ADJUSTMENT')).toHaveLength(0);
    const earning = driverTx.find((t) => t.type === 'TRIP_EARNING')!;
    const wallet = (await db.collection('driverWallets').doc(driver).get()).data()!;
    expect(wallet.totalEarnedCents).toBe(earning.amountCents);
    expect(wallet.availableBalanceCents).toBe(2500);
  });

  it('an expired code rejects the booking and releases the quote', async () => {
    const promo = await seedPromo({ expiresAt: Date.now() - 1000 });
    const passengerUid = await newPassenger();
    const z = zone();
    const q = await createFareQuote({ passengerUid, pickup: z.pickup, destination: z.destination, distanceKm: 12, routeIsEstimated: false });
    await expect(
      createTripRequest({ passengerUid, pickupLocation: z.pickup, destination: z.destination, fareQuoteId: q.quoteId, rideCategory: 'standard', promoCode: promo.code } as any)
    ).rejects.toThrow(/EXPIRED|expired/);
    const again = await createTripRequest({ passengerUid, pickupLocation: z.pickup, destination: z.destination, fareQuoteId: q.quoteId, rideCategory: 'standard' } as any);
    expect(again.tripId).toBeTruthy();
  });

  it('single-use code: two simultaneous bookings, only one reservation', async () => {
    const promo = await seedPromo({ usageLimit: 1 });
    const results = await Promise.allSettled([book({ promoCode: promo.code }), book({ promoCode: promo.code })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const def = (await db.collection('passengerPromotions').doc(promo.id).get()).data()!;
    expect(def.reservedCount).toBe(1);
  });

  it('per-account limit holds across bookings; cancelling returns the use', async () => {
    const promo = await seedPromo();
    const passengerUid = await newPassenger();
    const first = await book({ passengerUid, promoCode: promo.code });
    await cancelTripTrusted(first.tripId, passengerUid, 'PASSENGER');
    const second = await book({ passengerUid, promoCode: promo.code });
    expect((await tripDoc(second.tripId)).promoDiscountCents).toBe(2000);
    await cancelTripTrusted(second.tripId, passengerUid, 'PASSENGER');
  });

  it('a fare increase re-prices a percentage promo from the new amount', async () => {
    const promo = await seedPromo({ amountOffCents: null, percentOff: 10, maxDiscountCents: 100_000 });
    const { tripId, passengerUid } = await book({ promoCode: promo.code });
    const before = await tripDoc(tripId);
    await increaseTripFare(tripId, passengerUid, before.fareEstimateCents / 100 + 20, { idempotencyKey: `pp-${run}`, clientOfferVersion: 1 });
    const t = await tripDoc(tripId);
    expect(t.promoDiscountCents).toBe(divHalfUp(t.fareEstimateCents * 1000, 10_000));
    expect(t.passengerPayableCents).toBe(t.fareEstimateCents - t.promoDiscountCents);
  });
});

describe('Refunds and duplicate payments', () => {
  it('a refund writes reversal lines that reconcile and reverses the promo share', async () => {
    const promo = await seedPromo({ amountOffCents: 1000 });
    const { tripId, passengerUid } = await book({ promoCode: promo.code, paymentMethod: 'ELECTRONIC', paymentProvider: 'PAYSHAP' });
    const driver = await newDriver();
    await acceptStartComplete(tripId, driver);
    const s = (await companyDoc(tripId)).settlement;
    expect(s.paymentMethod).toBe('PAYSHAP');
    const reference = `s3-ref-${run}-${tripId}`;
    await db.collection('paystack_transactions').doc(reference).set({ reference, uid: passengerUid, tripId, status: 'SUCCESS', amountCents: s.passengerPayableCents, currency: 'ZAR' });
    await db.collection('trips').doc(tripId).update({ paymentReference: reference });

    const half = Math.floor(s.passengerPayableCents / 2);
    const r1 = await requestTripRefund({ tripId, requesterUid: 'admin-s3', requesterRole: 'ADMIN', amountCents: half, reason: 'test', idempotencyKey: `rf1-${run}-${tripId}` });
    await confirmTripRefundWithEvidence({ refundId: r1.refund.refundId, adminUid: 'admin-s3', providerRefundReference: `SANDBOX-${run}-1` });
    // Confirming twice must not double the reversal.
    await confirmTripRefundWithEvidence({ refundId: r1.refund.refundId, adminUid: 'admin-s3', providerRefundReference: `SANDBOX-${run}-1` });
    const r2 = await requestTripRefund({ tripId, requesterUid: 'admin-s3', requesterRole: 'ADMIN', amountCents: s.passengerPayableCents - half, reason: 'test', idempotencyKey: `rf2-${run}-${tripId}` });
    await confirmTripRefundWithEvidence({ refundId: r2.refund.refundId, adminUid: 'admin-s3', providerRefundReference: `SANDBOX-${run}-2` });

    const lines = await ledgerFor(tripId);
    expect(total(lines, 'REFUND')).toBe(s.passengerPayableCents);
    for (const c of ['TRIP_FARE', 'RIDE_COMMISSION', 'DRIVER_NET_EARNINGS', 'PROMOTION_DISCOUNT', 'PROMOTION_PLATFORM_COST']) {
      expect(total(lines, c)).toBe(0);
    }
    const c = await companyDoc(tripId);
    expect(c.refundedCents).toBe(s.passengerPayableCents);
    expect(c.refundedCommissionCents).toBe(s.commissionCents);
    const red = (await db.collection('promoCodeRedemptions').doc(tripId).get()).data()!;
    expect(red.status).toBe('REVERSED');
    expect(red.reversedDiscountCents).toBe(1000);
  });

  it('payment initialisation refuses an already-paid trip and resumes an open intent instead of a second charge', async () => {
    const { tripId, passengerUid } = await book({ paymentMethod: 'ELECTRONIC', paymentProvider: 'PAYSHAP' });
    const t = await tripDoc(tripId);
    const reference = `s3-open-${run}-${tripId}`;
    await db.collection('paystack_transactions').doc(reference).set({
      reference,
      uid: passengerUid,
      tripId,
      status: 'INITIALIZED',
      amountCents: t.passengerPayableCents,
      mode: 'TEST',
      accessCode: 'acc',
      authorizationUrl: 'https://checkout.paystack.com/acc',
    });
    const resumed = await request(app)
      .post('/api/v1/payments/paystack/initialize')
      .set('Authorization', `Bearer mock-token-${passengerUid}`)
      .send({ amountCents: 1, tripId, idempotencyKey: `init-${run}-1` });
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ replayed: true, reference, amountCents: t.passengerPayableCents });

    await db.collection('trips').doc(tripId).update({ paymentStatus: 'PAYSTACK_TEST_SUCCESS' });
    const dup = await request(app)
      .post('/api/v1/payments/paystack/initialize')
      .set('Authorization', `Bearer mock-token-${passengerUid}`)
      .send({ amountCents: t.passengerPayableCents, tripId, idempotencyKey: `init-${run}-2` });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('ALREADY_PAID');
    await db.collection('trips').doc(tripId).update({ status: 'CANCELLED' });
  });
});
