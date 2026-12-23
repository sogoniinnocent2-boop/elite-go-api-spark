/**
 * Payment-method catalogue: only genuinely supported methods are offered, per use case, with honest reasons.
 * Subscription disclosure uses the unchanged prices (independent R380, fleet R210 per vehicle) and promises no auto-charging.
 */
import request from 'supertest';
import app from '../src/app';
import { buildCatalogue, subscriptionDisclosure, type CatalogueEnv } from '../src/services/payments/paymentMethodCatalogue';

const base: CatalogueEnv = { paystackMode: 'TEST', liveChargingEnabled: false, payshapLive: false, sandboxPilot: true };
const ids = (u: Parameters<typeof buildCatalogue>[0], env = base) => buildCatalogue(u, env).available;

describe('payment method catalogue (pure)', () => {
  it('rides: cash, wallet and card (test) — never EFT or PayShap while not integrated/live', () => {
    expect(ids('RIDE_FARE')).toEqual(['CASH', 'ELITE_PAY_WALLET', 'CARD_PAYSTACK']);
    const eft = buildCatalogue('RIDE_FARE', base).methods.find((m) => m.id === 'INSTANT_EFT')!;
    expect(eft.available).toBe(false);
    expect(eft.unavailableReason).toMatch(/not set up/i);
    expect(buildCatalogue('RIDE_FARE', base).methods.find((m) => m.id === 'PAYSHAP')!.available).toBe(false);
  });
  it('with no card provider configured the card method disappears, with a reason', () => {
    const env = { ...base, paystackMode: 'DISABLED' as const };
    expect(ids('RIDE_FARE', env)).toEqual(['CASH', 'ELITE_PAY_WALLET']);
    expect(buildCatalogue('ELITE_PAY_TOPUP', env).available).toEqual([]);
    expect(buildCatalogue('ELITE_PAY_TOPUP', env).noMethodMessage).toMatch(/No payment method/);
    expect(buildCatalogue('RIDE_FARE', env).methods.find((m) => m.id === 'CARD_PAYSTACK')!.unavailableReason).toBeTruthy();
  });
  it('a live key that is blocked by the live gate is not offered', () => {
    expect(ids('ELITE_PAY_TOPUP', { ...base, paystackMode: 'LIVE_BLOCKED' })).toEqual([]);
  });
  it('test mode is labelled so nobody thinks real money moved', () => {
    const c = buildCatalogue('ELITE_PAY_TOPUP', base).methods[0];
    expect(c.mode).toBe('TEST');
    expect(c.explanation).toMatch(/no real money/i);
  });
  it('top-ups never offer cash or the wallet itself; memberships offer only staff-recorded payment', () => {
    expect(ids('ELITE_PAY_TOPUP')).toEqual(['CARD_PAYSTACK']);
    expect(ids('TAXI_SUBSCRIPTION')).toEqual(['STAFF_RECORDED_PAYMENT']);
    expect(ids('FLEET_SUBSCRIPTION', { ...base, sandboxPilot: false })).toEqual(['STAFF_RECORDED_PAYMENT']);
    const card = buildCatalogue('TAXI_SUBSCRIPTION', { ...base, sandboxPilot: false }).methods.find((m) => m.id === 'CARD_PAYSTACK')!;
    expect(card.available).toBe(false);
  });
  it('cash and digital flows are separate and labelled', () => {
    const flows = Object.fromEntries(buildCatalogue('RIDE_FARE', base).methods.map((m) => [m.id, m.flow]));
    expect(flows).toMatchObject({ CASH: 'CASH', ELITE_PAY_WALLET: 'WALLET', CARD_PAYSTACK: 'DIGITAL' });
    expect(buildCatalogue('RIDE_FARE', base).states).toEqual(['PENDING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED']);
  });
  it('card confirmation text says a return from the payment page alone never counts', () => {
    expect(buildCatalogue('RIDE_FARE', base).methods.find((m) => m.id === 'CARD_PAYSTACK')!.confirmation).toMatch(/never counts/);
  });
});

describe('subscription disclosure', () => {
  const cfg = { independentMonthlyCents: 38000, fleetVehicleMonthlyCents: 21000 };
  it('independent taxi is R380 per month; fleet is R210 per vehicle per month', () => {
    const one = subscriptionDisclosure({ kind: 'INDEPENDENT', vehicleCount: 1, ...cfg, status: 'AWAITING_PAYMENT', method: 'STAFF_RECORDED_PAYMENT', periodStartMs: 0 });
    expect(one.amountCents).toBe(38000);
    expect(one.summary).toContain('R380.00');
    const fleet = subscriptionDisclosure({ kind: 'FLEET_VEHICLE', vehicleCount: 5, ...cfg, status: 'AWAITING_PAYMENT', method: 'STAFF_RECORDED_PAYMENT' });
    expect(fleet.amountCents).toBe(105000);
    expect(fleet.summary).toContain('5 vehicles at R210.00');
  });
  it('states the period, the method, the next renewal, the status and that nothing is charged automatically', () => {
    const d = subscriptionDisclosure({ kind: 'INDEPENDENT', vehicleCount: 1, ...cfg, status: 'ACTIVE', method: 'STAFF_RECORDED_PAYMENT', periodStartMs: 1_000, periodEndMs: 5_000 });
    expect(d).toMatchObject({ period: 'MONTHLY', currency: 'ZAR', method: 'STAFF_RECORDED_PAYMENT', status: 'ACTIVE', nextRenewalMs: 5_000, automaticCharging: false });
    expect(d.summary).toMatch(/Nothing is charged automatically/);
  });
});

describe('GET /api/v1/payments/methods?useCase=', () => {
  const auth = { Authorization: 'Bearer mock-token-catalogue-user' };
  it('returns the per-use-case catalogue and keeps the legacy list', async () => {
    const res = await request(app).get('/api/v1/payments/methods').query({ useCase: 'RIDE_FARE' }).set(auth);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.methods)).toBe(true);
    expect(res.body.catalogue.useCase).toBe('RIDE_FARE');
    expect(res.body.catalogue.available).toContain('CASH');
    expect(res.body.catalogue.methods.find((m: any) => m.id === 'INSTANT_EFT').available).toBe(false);
  });
  it('is null for an unknown use case and needs sign-in', async () => {
    const res = await request(app).get('/api/v1/payments/methods').query({ useCase: 'NOPE' }).set(auth);
    expect(res.body.catalogue).toBeNull();
    expect((await request(app).get('/api/v1/payments/methods')).status).toBe(401);
  });
});
