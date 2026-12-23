/**
 * Mission 8 defect: the Admin "Taxi / Fleet subscription desk" called GET /taxi/admin/subscriptions/desk-report, which did not exist,
 * so the whole desk failed to load. It also sent ?kind= which the list ignored. Regression tests (memory db + HTTP role gate).
 */
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import * as fleetAdmin from '../src/taxi/adminFleetDesk';

jest.setTimeout(60_000);

const NOW = Date.now();
const sub = (id: string, over: Record<string, any>) => ({
  subscriptionId: id, uid: `u-${id}`, kind: 'INDEPENDENT', amountCents: 38000, vehicleCount: 1, currency: 'ZAR',
  periodStart: NOW - 10 * 86_400_000, periodEnd: NOW + 20 * 86_400_000, dueAt: NOW + 86_400_000, graceUntil: NOW + 10 * 86_400_000,
  status: 'AWAITING_PAYMENT', ...over,
});

describe('adminSubscriptionDeskReport (service)', () => {
  it('counts by kind and DERIVED status, ignores a stored ACTIVE / paid claim, and never reports live revenue', async () => {
    const m = createMemoryDb();
    await m.set('taxi_subscriptions', 'a', sub('a', { status: 'ACTIVE', paid: true })); // claims paid, has no reference
    await m.set('taxi_subscriptions', 'b', sub('b', { paymentReference: 'SANDBOX:REF-1', status: 'SANDBOX_RECORDED' }));
    await m.set('taxi_subscriptions', 'c', sub('c', { kind: 'FLEET_VEHICLE', amountCents: 63000, vehicleCount: 3, dueAt: NOW - 3 * 86_400_000, graceUntil: NOW + 86_400_000 }));
    await m.set('taxi_subscriptions', 'd', sub('d', { kind: 'FLEET_VEHICLE', coverage: 'COVERED_BY_FLEET', status: 'COVERED_BY_FLEET' }));
    const r = await taxi.adminSubscriptionDeskReport(m);
    expect(r.totals).toMatchObject({ subscriptions: 4, independent: 2, fleet: 2 });
    expect(r.totals.byStatus).toMatchObject({ AWAITING_PAYMENT: 1, SANDBOX_RECORDED: 1, OVERDUE: 1, COVERED_BY_FLEET: 1 });
    expect(r.totals.byStatus.ACTIVE).toBeUndefined();
    expect(r.failedPaymentQueue.count).toBe(1);
    expect(r.failedPaymentQueue.outstandingCents).toBe(63000);
    expect(r.revenue).toMatchObject({ sandboxRevenueCents: 38000, sandboxRecordedCount: 1, liveRevenueCents: 0, liveChargingEnabled: false });
  });

  it('fleet examples are exactly N x R210', async () => {
    const r = await taxi.adminSubscriptionDeskReport(createMemoryDb());
    expect(r.fleetExamples).toEqual([
      { billableVehicles: 1, amountCents: 21000 },
      { billableVehicles: 2, amountCents: 42000 },
      { billableVehicles: 5, amountCents: 105000 },
      { billableVehicles: 10, amountCents: 210000 },
    ]);
    expect(r.totals.subscriptions).toBe(0);
  });
});

describe('adminListSubscriptions', () => {
  it('filters by kind and reports a derived status, not the stored one', async () => {
    const m = createMemoryDb();
    await m.set('taxi_subscriptions', 'a', sub('a', { status: 'ACTIVE', paid: true }));
    await m.set('taxi_subscriptions', 'c', sub('c', { kind: 'FLEET_VEHICLE' }));
    const fleet = await fleetAdmin.adminListSubscriptions(m, { kind: 'fleet_vehicle' });
    expect(fleet.subscriptions.map((s) => s.subscriptionId)).toEqual(['c']);
    const ind = await fleetAdmin.adminListSubscriptions(m, { kind: 'INDEPENDENT' });
    expect(ind.subscriptions[0].status).toBe('AWAITING_PAYMENT');
  });
});

describe('GET /taxi/admin/subscriptions/desk-report (HTTP)', () => {
  const run = `sdr${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const OPS = `${run}-ops`;
  const SUP = `${run}-sup`;
  const FIN = `${run}-fin`;
  beforeAll(async () => {
    await db.collection('admin_users').doc(OPS).set({ role: 'OPERATIONS_ADMIN', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(SUP).set({ role: 'SUPPORT_AGENT', isActive: true, status: 'ACTIVE' });
    await db.collection('admin_users').doc(FIN).set({ role: 'FINANCE_ADMIN', isActive: true, status: 'ACTIVE' });
  });
  afterAll(async () => {
    for (const id of [OPS, SUP, FIN]) await db.collection('admin_users').doc(id).delete();
  });

  it('is served (not shadowed, not 404) to operations and has the shape the desk reads', async () => {
    const r = await request(app).get('/api/v1/taxi/admin/subscriptions/desk-report').set(auth(OPS));
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('totals.byStatus');
    expect(r.body).toHaveProperty('failedPaymentQueue.count');
    expect(r.body).toHaveProperty('renewalsMonitoring.subscriptions');
    expect(r.body.revenue).toMatchObject({ liveRevenueCents: 0, liveChargingEnabled: false });
  });

  it('refuses support, finance and anonymous callers', async () => {
    expect((await request(app).get('/api/v1/taxi/admin/subscriptions/desk-report').set(auth(SUP))).status).toBe(403);
    expect((await request(app).get('/api/v1/taxi/admin/subscriptions/desk-report').set(auth(FIN))).status).toBe(403);
    expect((await request(app).get('/api/v1/taxi/admin/subscriptions/desk-report')).status).toBe(401);
  });
});
