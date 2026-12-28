import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { sql } from '../src/db/postgres';
import { identityAdmin } from '../src/auth/authService';
import { SCHOOL_CONSENT_VERSION, WORK_CONSENT_VERSION } from '../src/taxi/schoolSafeguarding';
import { resolveSmsProvider } from '../src/taxi/deliveryProviders';
import { seedCompliantEliteDriver } from '../tests/fixtures/eliteDriver';
import { account, passenger } from './helpers';

const PICKUP = { address: 'Sandton City', latitude: -26.1076, longitude: 28.0567 };
const DEST = { address: 'Rosebank', latitude: -26.1467, longitude: 28.0436 };

function ok(res: request.Response, ...codes: number[]) {
  const allowed = codes.length ? codes : [200];
  if (!allowed.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 1500)}`);
  return res.body;
}

async function sweep(auth: Record<string, string>, paths: string[]) {
  const failures: string[] = [];
  for (const path of paths) {
    const res = await request(app).get(`/api/v1${path}`).set(auth);
    if (res.status !== 200) failures.push(`${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
  }
  expect(failures).toEqual([]);
}

async function driver(tag: string) {
  const a = await account(tag);
  await seedCompliantEliteDriver(a.uid, { email: a.email, fullName: tag, status: 'ACTIVE' });
  const now = Date.now();
  await db.collection('identity_challenges').doc(`ic-${a.uid}`).set({
    challengeId: `ic-${a.uid}`, driverUid: a.uid, status: 'VERIFIED', trigger: 'INTERVAL',
    createdAt: now, updatedAt: now, completedAt: now, dueAt: now + 600000,
  });
  return a;
}

async function admin(role: string) {
  const a = await account(role.toLowerCase());
  await db.collection('admin_users').doc(a.uid).set({ uid: a.uid, email: a.email, role, status: 'ACTIVE', isActive: true, assignedAt: Date.now() });
  await identityAdmin.setCustomUserClaims(a.uid, { admin: true, role });
  return a;
}

describe('Additional modules on PostgreSQL', () => {
  it('runs an Elite Send delivery that needs both PINs', async () => {
    const p = await passenger('sender');
    const d = await driver('courier');
    ok(await request(app).post('/api/v1/driver/heartbeat').set(d.auth).send({ latitude: PICKUP.latitude, longitude: PICKUP.longitude, isOnline: true, accuracyMeters: 8 }));
    const created = ok(await request(app).post('/api/v1/passenger/elite-send').set(p.auth).send({
      collection: PICKUP, delivery: DEST,
      sender: { name: 'Test Sender', phone: '+27821234567' },
      recipient: { name: 'Test Recipient', phone: '+27827654321', deliveryInstructions: 'Leave at reception' },
      parcel: { category: 'SMALL', description: 'Documents', weightKg: 1 },
      prohibitedItemsAccepted: true, idempotencyKey: 'send-key-0001', paymentMethod: 'CASH',
    }), 201);
    const id = created.deliveryId || created.delivery?.deliveryId || created.id;
    if (!id) throw new Error(JSON.stringify(created));

    const stranger = await passenger('nosy');
    expect([403, 404]).toContain((await request(app).get(`/api/v1/passenger/elite-send/${id}`).set(stranger.auth)).status);

    const pins = ok(await request(app).post('/api/v1/data/get').set(p.auth).send({ path: `elite_send_deliveries/${id}/secure/pins` })).data;
    expect(pins.collectionPin).toBeTruthy();
    const step = (s: string, body: object = {}) => request(app).post(`/api/v1/driver/elite-send/${id}/${s}`).set(d.auth).send(body);
    ok(await step('accept'));
    expect((await request(app).post('/api/v1/data/get').set(d.auth).send({ path: `elite_send_deliveries/${id}/secure/pins` })).status).toBe(403);
    expect((await step('collected')).status).toBeGreaterThanOrEqual(400);
    ok(await step('verify-collection', { pin: pins.collectionPin }));
    ok(await step('collected'));
    ok(await step('in-transit'));
    ok(await step('arrived'));
    expect((await step('complete')).status).toBeGreaterThanOrEqual(400);
    ok(await step('verify-delivery', { pin: pins.deliveryPin }));
    ok(await step('complete'));
    expect((await db.collection('elite_send_deliveries').doc(id).get()).data()?.status).toBe('DELIVERED');
    expect(JSON.stringify(ok(await request(app).get('/api/v1/passenger/elite-send').set(p.auth)))).toContain(id);
    ok(await request(app).post('/api/v1/driver/heartbeat').set(d.auth).send({ isOnline: false }));
  });

  it('keeps school and work records private to their owners', async () => {
    const parent = await passenger('parent');
    const other = await passenger('other');
    const learner = ok(await request(app).post('/api/v1/taxi/school/learners').set(parent.auth).send({
      firstName: 'Lerato', schoolName: 'Test Primary', pickupArea: 'Sandton', dropoffArea: 'Rosebank',
      guardianConsent: true, guardianFullName: 'Test Parent', guardianRelationship: 'PARENT', consentVersion: SCHOOL_CONSENT_VERSION,
    }), 201);
    ok(await request(app).post('/api/v1/taxi/school/requests').set(parent.auth).send({ learnerId: learner.learnerId, plan: 'MONTHLY' }), 201);
    expect((await request(app).post('/api/v1/taxi/school/requests').set(other.auth).send({ learnerId: learner.learnerId, plan: 'MONTHLY' })).status).toBe(403);
    expect(ok(await request(app).get('/api/v1/taxi/school/learners').set(other.auth)).learners).toHaveLength(0);
    expect([403, 404]).toContain((await request(app).get(`/api/v1/taxi/school/learners/${learner.learnerId}/emergency-contacts`).set(other.auth)).status);

    const employer = ok(await request(app).post('/api/v1/taxi/work/employers').set(parent.auth).send({
      businessName: 'Test Works', employerAuthorityConsent: true, authorisedName: 'Test Owner', authorityRole: 'OWNER', consentVersion: WORK_CONSENT_VERSION,
    }), 201);
    expect(JSON.stringify(ok(await request(app).get('/api/v1/taxi/work/employers').set(parent.auth)))).toContain(employer.employerId);
    expect(JSON.stringify(ok(await request(app).get('/api/v1/taxi/work/employers').set(other.auth)))).not.toContain(employer.employerId);
    await sweep(parent.auth, ['/taxi/school/requests', '/taxi/work/requests', '/taxi/work/employees/mine']);
  });

  it('records an SOS incident for the safety team', async () => {
    const p = await passenger('sos');
    const safety = await admin('SAFETY_OFFICER');
    ok(await request(app).post('/api/v1/safety/sos').set(p.auth).send({ requestId: `sos-${Date.now()}`, currentLocation: { latitude: PICKUP.latitude, longitude: PICKUP.longitude } }), 200, 201);
    const incidents = await db.collection('safety_incidents').where('passengerUid', '==', p.uid).get();
    expect(incidents.size).toBe(1);
    expect(JSON.stringify(ok(await request(app).get('/api/v1/admin/safety-incidents').set(safety.auth)))).toContain(incidents.docs[0].id);
    expect((await request(app).get('/api/v1/admin/safety-incidents').set(p.auth)).status).toBe(403);
  });

  it('serves passenger, driver, play and finance dashboards', async () => {
    const p = await passenger('dash');
    await sweep(p.auth, [
      '/passenger/providers', '/passenger/elite-pay/wallet', '/passenger/elite-pay/transactions', '/passenger/cancel-reasons',
      '/passenger/rewards', '/passenger/membership', '/passenger/promotions', '/passenger/promotions/account', '/passenger/insights',
      '/passenger/preferences', '/passenger/support/cases', '/passenger/support/safety-categories', '/passenger/suggestions',
      '/passenger/elite-rides/bookings', '/passenger/schedule-centre',
      '/play/eligibility', '/play/catalogue', '/play/daily', '/play/summary', '/play/leaderboard', '/play/privacy',
    ]);
    const d = await driver('dashdrv');
    await sweep(d.auth, ['/financial/balance', '/financial/history', '/financial/statements', '/play/summary']);
    const finance = await admin('FOUNDER');
    await sweep(finance.auth, [
      '/financial/admin/payment-providers', '/financial/admin/summary', '/financial/admin/trip-financials', '/financial/admin/commission-rules',
      '/financial/admin/reconciliation', '/financial/admin/withdrawals', '/financial/admin/stuck-trips', '/financial/admin/refunds',
      '/financial/admin/payment-disputes', '/financial/admin/payment-centre/summary', '/financial/admin/payment-centre/payments',
      '/financial/admin/payment-centre/reconciliation', '/financial/admin/payment-centre/wallets',
    ]);
    expect((await request(app).get('/api/v1/financial/admin/summary').set(d.auth)).status).toBe(403);
    const support = await admin('SUPPORT_AGENT');
    expect((await request(app).get('/api/v1/financial/admin/summary').set(support.auth)).status).toBe(403);
  });

  it('recovers trip state after a session refresh', async () => {
    const p = await passenger('recover');
    const quote = ok(await request(app).post('/api/v1/passenger/fare-quote').set(p.auth).send({ pickup: PICKUP, destination: DEST, distanceKm: 6, selectedCategory: 'standard' }), 201);
    const body = { pickupLocation: PICKUP, destination: DEST, fareQuoteId: quote.quoteId || quote.fareQuoteId || quote.id, rideCategory: 'standard', idempotencyKey: 'recover-key-1', paymentMethod: 'CASH' };
    const trip = ok(await request(app).post('/api/v1/trips').set(p.auth).send(body), 201);
    const tripId = trip.tripId || trip.trip?.tripId || trip.id;
    const refreshed = ok(await request(app).post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }));
    const auth = { Authorization: `Bearer ${refreshed.accessToken}` };
    const again = ok(await request(app).post('/api/v1/trips').set(auth).send(body), 200, 201);
    expect(again.tripId || again.trip?.tripId || again.id).toBe(tripId);
    expect(JSON.stringify(ok(await request(app).get(`/api/v1/trips/${tripId}`).set(auth)))).toContain('REQUESTED');
    expect((await db.collection('trips').where('passengerUid', '==', p.uid).get()).size).toBe(1);
    ok(await request(app).post(`/api/v1/trips/${tripId}/cancel`).set(auth).send({}));
  });

  it('does not enable paid SMS just because email is live', () => {
    const saved = { ...process.env };
    Object.assign(process.env, { TWILIO_ACCOUNT_SID: 'x', TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM_NUMBER: '+10000000000', EMAIL_LIVE_SEND: '1' });
    try {
      expect(resolveSmsProvider('OTP').name).toBe('sms-dry-run');
    } finally {
      for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'EMAIL_LIVE_SEND']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('runs ride schedulers on PostgreSQL', async () => {
    const { activateDueScheduledTrips } = await import('../src/services/tripLifecycle');
    const { runEliteRidesMaintenance } = await import('../src/services/driverJourneyService');
    const { runPickupReminderTick } = await import('../src/services/pickupReminderService');
    const { processDeferredNotificationsTick } = await import('../src/services/notificationService');
    const { runScheduledJobWithLease } = await import('../src/services/schedulerLeaseService');
    const p = await passenger('sched');
    const now = Date.now();
    const ref = db.collection('trips').doc('sched-due');
    await ref.set({ passengerUid: p.uid, status: 'SCHEDULED', bookingType: 'SCHEDULED', scheduledFor: now + 60_000, pickupLocation: PICKUP, destination: DEST, createdAt: now });
    const result = await runScheduledJobWithLease({ jobName: 'scheduled-trip-activation', run: () => activateDueScheduledTrips(now) });
    expect(result.status).not.toBe('FAILED');
    expect((await ref.get()).data()?.status).toBe('REQUESTED');
    await runEliteRidesMaintenance();
    await runPickupReminderTick();
    await processDeferredNotificationsTick();
  });

  it('streams trip changes only to participants', async () => {
    const p = await passenger('stream');
    const d = await driver('streamdrv');
    const other = await passenger('streamother');
    const server = app.listen(0);
    const { port } = server.address() as { port: number };
    const ctrl = new AbortController();
    const open = async (auth: Record<string, string>) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/data/stream`, { headers: auth, signal: ctrl.signal });
      const reader = res.body!.getReader();
      const seen = { text: '' };
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            seen.text += new TextDecoder().decode(value);
          }
        } catch { /* aborted */ }
      })();
      return seen;
    };
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(fn()).toBe(true);
    };
    try {
      const [ps, ds, os] = await Promise.all([open(p.auth), open(d.auth), open(other.auth)]);
      await until(() => [ps, ds, os].every((s) => s.text.includes('event: ready')));
      const now = Date.now();
      await db.runTransaction(async (tx) => {
        tx.set(db.collection('trips').doc('stream-trip'), { passengerUid: p.uid, driverUid: d.uid, status: 'ACCEPTED', pickupLocation: PICKUP, destination: DEST, createdAt: now });
      });
      await until(() => ps.text.includes('trips/stream-trip') && ds.text.includes('trips/stream-trip'));
      expect(os.text).not.toContain('trips/stream-trip');
    } finally {
      ctrl.abort();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it('keeps projections consistent', async () => {
    expect((await sql('SELECT * FROM projection_failures')).rows).toEqual([]);
  });
});
