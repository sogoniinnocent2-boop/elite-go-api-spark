import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { sql } from '../src/db/postgres';
import { identityAdmin } from '../src/auth/authService';
import { account, passenger, saId } from './helpers';

function ok(res: request.Response, ...codes: number[]) {
  const allowed = codes.length ? codes : [200];
  if (!allowed.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 1500)}`);
  return res.body;
}

async function admin(role: string) {
  const a = await account(role.toLowerCase());
  await db.collection('admin_users').doc(a.uid).set({ uid: a.uid, email: a.email, role, status: 'ACTIVE', isActive: true, assignedAt: Date.now() });
  await identityAdmin.setCustomUserClaims(a.uid, { admin: true, role });
  return a;
}

async function operator(kind: 'INDEPENDENT_DRIVER' | 'FLEET_OWNER', tag: string) {
  const a = await account(tag);
  const body: Record<string, any> = {
    accountKind: kind, fullName: `Test ${tag}`, phone: `+2783${String(1000000 + a.seed).slice(-7)}`,
    email: a.email, servicesRequested: ['LOCAL'], saIdNumber: saId(1000 + a.seed), declarationAccepted: true,
  };
  if (kind === 'FLEET_OWNER') Object.assign(body, { businessName: `${tag} Fleet`, companyRegistration: '2020/123456/07', businessAddress: '1 Main Rd' });
  else Object.assign(body, { licenceNumber: 'LIC123', prdpNumber: 'PRDP123', prdpExpiry: '2035-01-01' });
  ok(await request(app).post('/api/v1/taxi/operators').set(a.auth).send(body), 201);
  return a;
}

async function approve(adminAuth: Record<string, string>, uid: string, fleet = false) {
  const documents = fleet
    ? { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' }
    : { identity: 'VERIFIED', personal: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' };
  return ok(await request(app).post(`/api/v1/taxi/admin/operators/${uid}/review`).set(adminAuth).send({ documents, servicesApproved: ['LOCAL'], reason: 'Integration test review' }));
}

async function sandboxMembership(adminAuth: Record<string, string>, auth: Record<string, string>) {
  const sub = ok(await request(app).post('/api/v1/taxi/membership/accept').set(auth).send({ kind: 'INDEPENDENT' }), 201);
  ok(await request(app).post(`/api/v1/taxi/admin/subscriptions/${sub.subscriptionId}/record-payment`).set(adminAuth).send({ paymentReference: 'SANDBOX-TEST-0001', reason: 'Integration test' }));
}

describe('PostgreSQL taxi, fleet, admin and staging personas', () => {
  it('runs a taxi driver booking with enforced vehicle rules', async () => {
    const ops = await admin('OPERATIONS_ADMIN');
    const t = await operator('INDEPENDENT_DRIVER', 'taxi');
    const me = ok(await request(app).get('/api/v1/taxi/operators/me').set(t.auth));
    expect(me.operator.accountKind).toBe('INDEPENDENT_DRIVER');
    expect((await db.collection('users').doc(t.uid).get()).data()?.role).toBe('TAXI_DRIVER');

    const vehicle = { registration: 'TX100GP', makeModel: 'Toyota Quantum', year: '2018', capacity: 14 };
    expect((await request(app).post('/api/v1/taxi/vehicles').set(t.auth).send({ ...vehicle, year: '2009' })).status).toBe(422);
    expect((await request(app).post('/api/v1/taxi/vehicles').set(t.auth).send({ ...vehicle, makeModel: 'VW Polo', capacity: 4, vehicleClass: 'MINIBUS', taxiCategoryApproved: true })).status).toBe(422);
    const v = ok(await request(app).post('/api/v1/taxi/vehicles').set(t.auth).send(vehicle), 201);
    expect(v.vehicleClass).toBe('MINIBUS');

    expect((await request(app).post('/api/v1/taxi/availability').set(t.auth).send({ online: true })).status).toBe(403);
    await approve(ops.auth, t.uid);
    ok(await request(app).post('/api/v1/taxi/admin/inspections').set(ops.auth).send({ vehicleId: v.vehicleId, outcome: 'PASS' }), 201);
    await sandboxMembership(ops.auth, t.auth);
    ok(await request(app).post('/api/v1/taxi/availability').set(t.auth).send({ online: true }));

    const route = ok(await request(app).post('/api/v1/taxi/admin/routes').set(ops.auth).send({ origin: 'Boitekong', destination: 'Rustenburg', serviceType: 'LOCAL', farePerPassengerCents: 2000 }), 201);
    const travelDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const dep = ok(await request(app).post('/api/v1/taxi/departures').set(t.auth).send({ routeId: route.routeId, vehicleId: v.vehicleId, travelDate, departureTime: '10:00' }), 201);

    const p = await passenger('taxipax');
    const booking = ok(await request(app).post('/api/v1/taxi/local-requests').set(p.auth).send({ departureId: dep.departureId, passengerName: 'Test Pax', seatCount: 1 }), 201);
    const inbox = ok(await request(app).get('/api/v1/taxi/inbox').set(t.auth));
    expect(JSON.stringify(inbox.local)).toContain(booking.bookingId);
    ok(await request(app).post(`/api/v1/taxi/local-requests/${booking.bookingId}/accept`).set(t.auth).send({}));
    const mine = ok(await request(app).get('/api/v1/taxi/bookings/mine').set(p.auth));
    expect(JSON.stringify(mine)).toContain('CONFIRMED');
  });

  it('isolates fleets from each other', async () => {
    const ops = await admin('OPERATIONS_ADMIN');
    const f1 = await operator('FLEET_OWNER', 'fleetone');
    const f2 = await operator('FLEET_OWNER', 'fleettwo');
    await approve(ops.auth, f1.uid, true);
    await approve(ops.auth, f2.uid, true);
    const v = ok(await request(app).post('/api/v1/taxi/vehicles').set(f1.auth).send({ registration: 'FL100GP', makeModel: 'Toyota Quantum', year: '2019', capacity: 14 }), 201);
    ok(await request(app).post('/api/v1/taxi/admin/inspections').set(ops.auth).send({ vehicleId: v.vehicleId, outcome: 'PASS' }), 201);
    const d = await operator('INDEPENDENT_DRIVER', 'fleetdrv');
    await approve(ops.auth, d.uid);
    await db.collection('taxi_operators').doc(d.uid).set({ sponsoredByFleetId: f1.uid, fleetId: f1.uid }, { merge: true });
    ok(await request(app).post('/api/v1/taxi/assignments').set(f1.auth).send({ vehicleId: v.vehicleId, driverUid: d.uid }), 200, 201);

    const one = ok(await request(app).get('/api/v1/taxi/fleet').set(f1.auth));
    expect(one.vehicles.map((x: any) => x.vehicleId)).toEqual([v.vehicleId]);
    expect(one.assignments).toHaveLength(1);
    expect(one.drivers).toHaveLength(1);
    ok(await request(app).get('/api/v1/taxi/fleet/operations').set(f1.auth));

    const two = ok(await request(app).get('/api/v1/taxi/fleet').set(f2.auth));
    expect(two.vehicles).toHaveLength(0);
    expect(two.assignments).toHaveLength(0);
    expect((await request(app).post(`/api/v1/taxi/vehicles/${v.vehicleId}/remove`).set(f2.auth).send({})).status).toBe(403);
    expect((await request(app).post('/api/v1/taxi/assignments').set(f2.auth).send({ vehicleId: v.vehicleId, driverUid: d.uid })).status).toBe(403);
  });

  it('serves the admin command centre and audits actions', async () => {
    const founder = await admin('FOUNDER');
    const support = await admin('SUPPORT_AGENT');
    const p = await passenger('adminpax');
    expect(ok(await request(app).get('/api/v1/admin/session').set(founder.auth)).role).toBe('FOUNDER');
    for (const path of ['overview', 'trips', 'live-ops', 'passengers', 'drivers', 'analytics', 'command-centre', 'safety-incidents', 'passenger-support-cases', 'staff', 'operations/health']) {
      const res = await request(app).get(`/api/v1/admin/${path}`).set(founder.auth);
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 800)}`);
    }
    for (const path of ['fleets', 'taxi-drivers', 'bookings', 'incidents']) {
      const res = await request(app).get(`/api/v1/taxi/admin/${path}`).set(founder.auth);
      if (res.status !== 200) throw new Error(`taxi ${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 800)}`);
    }
    ok(await request(app).patch(`/api/v1/admin/passengers/${p.uid}/status`).set(founder.auth).send({ newStatus: 'SUSPENDED', reason: 'Integration test' }));
    const audit = await sql('SELECT action, outcome FROM system_audit_logs WHERE target LIKE $1', [`%${p.uid}%`]);
    expect(audit.rows.length).toBeGreaterThan(0);
    ok(await request(app).patch(`/api/v1/admin/passengers/${p.uid}/status`).set(founder.auth).send({ newStatus: 'ACTIVE' }));

    expect((await request(app).patch(`/api/v1/admin/staff/${support.uid}/role`).set(support.auth).send({ role: 'FOUNDER' })).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/founder-vault').set(support.auth)).status).toBe(403);
    expect((await request(app).post('/api/v1/admin/staging-personas/reset').set(support.auth).send({})).status).toBe(403);
  });

  it('provisions read-only staging personas', async () => {
    const founder = await admin('SUPER_ADMIN');
    const created = ok(await request(app).post('/api/v1/admin/staging-personas/reset').set(founder.auth).send({}));
    expect(created.personas).toHaveLength(5);
    const sessions: Record<string, any> = {};
    for (const persona of created.personas) {
      const login = ok(await request(app).post('/api/v1/auth/login').send({ email: persona.email, password: persona.password }));
      sessions[persona.persona] = { ...persona, auth: { Authorization: `Bearer ${login.accessToken}` } };
    }
    const dashboards: Record<string, string[]> = {
      ADMIN: ['/api/v1/admin/session', '/api/v1/admin/overview'],
      ELITE_DRIVER: ['/api/v1/driver/online-eligibility', '/api/v1/driver/earnings-dashboard', '/api/v1/auth/otp/status'],
      TAXI_DRIVER: ['/api/v1/taxi/operators/me', '/api/v1/taxi/workspace', '/api/v1/taxi/vehicles/mine', '/api/v1/taxi/eligibility'],
      FLEET_OWNER: ['/api/v1/taxi/fleet', '/api/v1/taxi/fleet/operations'],
      PASSENGER: ['/api/v1/users/me', '/api/v1/passenger/trips', '/api/v1/passenger/preferences'],
    };
    for (const [persona, paths] of Object.entries(dashboards)) {
      for (const path of paths) {
        const res = await request(app).get(path).set(sessions[persona].auth);
        if (res.status !== 200) throw new Error(`${persona} ${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 800)}`);
      }
    }
    const fleet = ok(await request(app).get('/api/v1/taxi/fleet').set(sessions.FLEET_OWNER.auth));
    expect(fleet.vehicles).toHaveLength(1);
    expect(fleet.sponsoredDrivers).toHaveLength(1);
    const driverDoc = (await db.collection('users').doc(sessions.ELITE_DRIVER.uid).get()).data();
    expect(driverDoc?.verificationStatus).toBe('PENDING');
    const blocked = await request(app).post('/api/v1/driver/heartbeat').set(sessions.ELITE_DRIVER.auth).send({ isOnline: true });
    expect(blocked.body.code).toBe('STAGING_TEST_READ_ONLY');
    expect((await request(app).post('/api/v1/trips').set(sessions.PASSENGER.auth).send({})).status).toBe(403);
    const route = await request(app).post('/api/v1/maps/route/driving').set(sessions.PASSENGER.auth).send({});
    expect(route.body.code).not.toBe('STAGING_TEST_READ_ONLY');
    ok(await request(app).post('/api/v1/auth/otp/logout').set(sessions.ELITE_DRIVER.auth).send({}));
    ok(await request(app).post('/api/v1/passenger/fare-quote').set(sessions.PASSENGER.auth).send({
      pickup: { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 },
      destination: { address: 'Rosebank', latitude: -26.1467, longitude: 28.0436 },
      distanceKm: 6,
      selectedCategory: 'standard',
    }), 201);

    const reset = ok(await request(app).post('/api/v1/admin/staging-personas/reset').set(founder.auth).send({}));
    expect((await db.collection('fareQuotes').where('passengerUid', '==', sessions.PASSENGER.uid).get()).size).toBe(0);
    expect(reset.personas.every((x: any) => !x.password)).toBe(true);
    expect((await request(app).get('/api/v1/auth/me').set(sessions.PASSENGER.auth)).status).toBe(401);
    ok(await request(app).post('/api/v1/auth/login').send({ email: sessions.PASSENGER.email, password: sessions.PASSENGER.password }));
  });

  it('keeps projections consistent', async () => {
    expect((await sql('SELECT * FROM projection_failures')).rows).toEqual([]);
  });
});
