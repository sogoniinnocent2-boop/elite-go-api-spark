/**
 * Mission 11: meaningful path coverage for previously no_test_ref admin overview/trips/drivers,
 * platform pickup-hours config, driver pickup-hours prefs, and public elite-courier track.
 * Emulator only. Not a status-code-only smoke — asserts role gates, ownership, and payload honesty.
 */
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { requireFirestoreEmulator } from './helpers/requireEmulator';

jest.setTimeout(120_000);

describe('Mission 11 — admin auth paths + driver prefs + courier track', () => {
  const run = `m11${Date.now().toString(36)}`;
  const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });
  const ops = `${run}-ops`;
  const marketing = `${run}-mkt`;
  const driverUid = `${run}-drv`;
  const passengerUid = `${run}-pax`;
  const deliveryId = `${run}-del`;
  const rawToken = crypto.randomBytes(24).toString('hex'); // 48 hex chars
  const cleanupAdmin = [ops, marketing];
  /** Snapshot so platformConfig is restored — do not leave suite mutations on the shared emulator. */
  let priorPickupHoursConfig: Record<string, unknown> | null = null;

  beforeAll(async () => {
    await requireFirestoreEmulator('adminAuthAndDriverPrefsMission11');
    const phSnap = await db.collection('platformConfig').doc('pickupHours').get();
    priorPickupHoursConfig = phSnap.exists ? { ...(phSnap.data() as Record<string, unknown>) } : null;
    await db.collection('admin_users').doc(ops).set({
      email: `${ops}@admin.test`,
      role: 'OPERATIONS_ADMIN',
      status: 'ACTIVE',
      isActive: true,
      permissions: [],
    });
    await db.collection('admin_users').doc(marketing).set({
      email: `${marketing}@admin.test`,
      role: 'MARKETING_ADMIN',
      status: 'ACTIVE',
      isActive: true,
      permissions: [],
    });
    await db.collection('users').doc(driverUid).set({
      uid: driverUid,
      role: 'DRIVER',
      fullName: `M11 Driver ${run}`,
      email: `${driverUid}@elitego.test`,
      verificationStatus: 'APPROVED',
      status: 'ACTIVE',
      createdAt: Date.now(),
    });
    await db.collection('users').doc(passengerUid).set({
      uid: passengerUid,
      role: 'PASSENGER',
      fullName: `M11 Passenger ${run}`,
      email: `${passengerUid}@elitego.test`,
      status: 'ACTIVE',
      createdAt: Date.now(),
    });
    await db.collection('elite_send_deliveries').doc(deliveryId).set({
      bookingReference: `EG-SEND-${run}`,
      status: 'IN_TRANSIT',
      updatedAt: Date.now(),
      trackingTokenHash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      collection: { address: 'Sandton City (area only)' },
      delivery: { address: 'Rosebank Mall (area only)' },
      passengerUid,
      driverUid,
    });
  });

  afterAll(async () => {
    await db.collection('elite_send_deliveries').doc(deliveryId).delete().catch(() => undefined);
    await db.collection('users').doc(driverUid).collection('settings').doc('pickupHours').delete().catch(() => undefined);
    await db.collection('users').doc(driverUid).delete().catch(() => undefined);
    await db.collection('users').doc(passengerUid).delete().catch(() => undefined);
    for (const uid of cleanupAdmin) {
      await db.collection('admin_users').doc(uid).delete().catch(() => undefined);
    }
    const phRef = db.collection('platformConfig').doc('pickupHours');
    if (priorPickupHoursConfig) {
      await phRef.set(priorPickupHoursConfig).catch(() => undefined);
    } else {
      await phRef.delete().catch(() => undefined);
    }
  });

  it('GET /admin/overview requires auth and returns BOUNDED_SAMPLE honesty for ops', async () => {
    const anon = await request(app).get('/api/v1/admin/overview');
    expect(anon.status).toBe(401);

    const pax = await request(app).get('/api/v1/admin/overview').set(auth(passengerUid));
    expect(pax.status).toBe(403);

    const ok = await request(app).get('/api/v1/admin/overview').set(auth(ops));
    expect(ok.status).toBe(200);
    expect(ok.body.source).toBe('API');
    expect(ok.body.sampleMeta).toBeDefined();
    expect(String(ok.body.metricsLabel || '')).toMatch(/BOUNDED_SAMPLE|COMPLETE_WITHIN_BOUNDS/);
  });

  it('GET /admin/trips is role-gated; marketing cannot list trips', async () => {
    const denied = await request(app).get('/api/v1/admin/trips').set(auth(marketing));
    expect(denied.status).toBe(403);

    const ok = await request(app).get('/api/v1/admin/trips?limit=5').set(auth(ops));
    expect(ok.status).toBe(200);
    expect(ok.body.source).toBe('API');
    expect(Array.isArray(ok.body.trips)).toBe(true);
  });

  it('GET /admin/drivers is forbidden to passengers and available to ops', async () => {
    const pax = await request(app).get('/api/v1/admin/drivers').set(auth(passengerUid));
    expect(pax.status).toBe(403);

    const ok = await request(app).get('/api/v1/admin/drivers?limit=5').set(auth(ops));
    expect(ok.status).toBe(200);
    expect(ok.body.source).toBe('API');
    expect(Array.isArray(ok.body.drivers)).toBe(true);
    expect(ok.body.page).toBeDefined();
  });

  it('GET/PUT /admin/platform/pickup-hours/config is ops/super scoped; marketing denied', async () => {
    // Platform router contentAdmin = SUPER_ADMIN | OPERATIONS_ADMIN only.
    const denied = await request(app)
      .get('/api/v1/admin/platform/pickup-hours/config')
      .set(auth(marketing));
    expect(denied.status).toBe(403);

    const get = await request(app)
      .get('/api/v1/admin/platform/pickup-hours/config')
      .set(auth(ops));
    expect(get.status).toBe(200);
    expect(typeof get.body.globallyEnabled).toBe('boolean');
    expect(get.body.periodsEnabled).toBeDefined();

    const put = await request(app)
      .put('/api/v1/admin/platform/pickup-hours/config')
      .set(auth(ops))
      .send({ globallyEnabled: true, periodsEnabled: { MORNING: true, AFTERNOON: true, EVENING: true } });
    expect(put.status).toBe(200);
    expect(put.body.globallyEnabled).toBe(true);
    expect(put.body.periodsEnabled.MORNING).toBe(true);
  });

  it('GET /admin/platform/vehicle-policy returns floor config to ops; marketing denied', async () => {
    const denied = await request(app)
      .get('/api/v1/admin/platform/vehicle-policy')
      .set(auth(marketing));
    expect(denied.status).toBe(403);

    const get = await request(app).get('/api/v1/admin/platform/vehicle-policy').set(auth(ops));
    expect(get.status).toBe(200);
    // API contract: minVehicleYear (driver floor). Do not accept alternate field names as PASS.
    expect(typeof get.body.minVehicleYear).toBe('number');
    expect(get.body.minVehicleYear).toBeGreaterThanOrEqual(2006);
  });

  it('driver pickup-hours: passenger forbidden; driver can GET defaults and PUT persist', async () => {
    const pax = await request(app).get('/api/v1/driver/pickup-hours').set(auth(passengerUid));
    expect(pax.status).toBe(403);

    const get = await request(app).get('/api/v1/driver/pickup-hours').set(auth(driverUid));
    expect(get.status).toBe(200);
    expect(get.body.timeZone).toBe('Africa/Johannesburg');
    expect(Array.isArray(get.body.periods)).toBe(true);
    expect(get.body.preferences).toBeDefined();

    const put = await request(app)
      .put('/api/v1/driver/pickup-hours')
      .set(auth(driverUid))
      .send({
        enabled: true,
        periods: { MORNING: true, AFTERNOON: false, EVENING: true },
        workingDays: [1, 2, 3, 4, 5],
        preferredTimes: {},
        timeZone: 'Africa/Johannesburg',
      });
    expect(put.status).toBe(200);
    expect(put.body.saved).toBe(true);
    expect(put.body.preferences.enabled).toBe(true);
    expect(put.body.preferences.periods.AFTERNOON).toBe(false);

    const again = await request(app).get('/api/v1/driver/pickup-hours').set(auth(driverUid));
    expect(again.status).toBe(200);
    expect(again.body.preferences.enabled).toBe(true);
    expect(again.body.preferences.periods.AFTERNOON).toBe(false);
  });

  it('schedule-centre: passenger and driver role isolation', async () => {
    const paxOk = await request(app).get('/api/v1/passenger/schedule-centre').set(auth(passengerUid));
    expect(paxOk.status).toBe(200);

    const drvAsPax = await request(app).get('/api/v1/passenger/schedule-centre').set(auth(driverUid));
    expect(drvAsPax.status).toBe(403);

    const drvOk = await request(app).get('/api/v1/driver/schedule-centre').set(auth(driverUid));
    expect(drvOk.status).toBe(200);

    const paxAsDrv = await request(app).get('/api/v1/driver/schedule-centre').set(auth(passengerUid));
    expect(paxAsDrv.status).toBe(403);
  });

  it('GET /elite-courier/track/:token rejects bad tokens and never returns phones', async () => {
    const bad = await request(app).get('/api/v1/elite-courier/track/not-a-token');
    expect(bad.status).toBe(404);

    const missing = await request(app).get(`/api/v1/elite-courier/track/${'a'.repeat(48)}`);
    expect(missing.status).toBe(404);

    const ok = await request(app).get(`/api/v1/elite-courier/track/${rawToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.bookingReference).toBe(`EG-SEND-${run}`);
    expect(ok.body.status).toBe('IN_TRANSIT');
    expect(ok.body.phonesIncluded).toBe(false);
    expect(ok.body.emergencyServicesContacted).toBe(false);
    expect(ok.body).not.toHaveProperty('passengerPhone');
    expect(ok.body).not.toHaveProperty('driverPhone');
    expect(ok.body).not.toHaveProperty('phone');
    expect(JSON.stringify(ok.body)).not.toMatch(/07\d{8}/);
  });
});
