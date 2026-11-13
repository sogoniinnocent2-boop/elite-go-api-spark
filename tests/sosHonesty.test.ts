import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { SOS_INCIDENT_CONFIRMATION } from '../src/safety/sosHonesty';

const passenger = 'sos-honesty-passenger';
const driver = 'sos-honesty-driver';
const marketing = 'sos-honesty-marketing';
const safety = 'sos-honesty-safety';
const support = 'sos-honesty-support';

const auth = (uid: string) => ({ Authorization: `Bearer mock-token-${uid}` });

function expectRecorded(body: Record<string, unknown>) {
  expect(body.emergencyServicesContacted).toBe(false);
  expect(body.emergencyDispatch).toBe('UNAVAILABLE');
  expect(body.recorded).toBe(true);
  expect(body.message).toBe(SOS_INCIDENT_CONFIRMATION);
  expect(body.note).toBe(SOS_INCIDENT_CONFIRMATION);
  expect(String(body.message)).toMatch(/Incident recorded/);
  expect(String(body.message)).toMatch(/10111/);
  expect(String(body.message)).toMatch(/112/);
  expect(JSON.stringify(body).toLowerCase()).not.toContain('emergency services contacted');
}

describe('SOS honesty', () => {
  beforeAll(async () => {
    await db.collection('users').doc(passenger).set({
      role: 'PASSENGER',
      fullName: 'SOS Passenger',
      email: 'sos-honesty-passenger@example.com',
    });
    await db.collection('users').doc(driver).set({
      role: 'DRIVER',
      fullName: 'SOS Driver',
      email: 'sos-honesty-driver@example.com',
    });
    const admins: Array<[string, string]> = [
      [marketing, 'MARKETING_ADMIN'],
      [safety, 'SAFETY_OFFICER'],
      [support, 'SUPPORT_AGENT'],
    ];
    for (const [uid, role] of admins) {
      await db.collection('admin_users').doc(uid).set({
        role,
        status: 'ACTIVE',
        isActive: true,
      });
    }
  });

  test('POST /api/v1/safety/sos without a token is denied', async () => {
    const res = await request(app).post('/api/v1/safety/sos').send({ requestId: 'sos-no-auth' });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/safety/sos denies a non-passenger', async () => {
    const res = await request(app)
      .post('/api/v1/safety/sos')
      .set(auth(driver))
      .send({ requestId: `sos-driver-${Date.now()}` });
    expect(res.status).toBe(403);
  });

  test('POST /api/v1/safety/sos records an incident and tells the passenger to call 10111 or 112', async () => {
    const requestId = `sos-create-${Date.now()}`;
    const res = await request(app)
      .post('/api/v1/safety/sos')
      .set(auth(passenger))
      .send({
        requestId,
        currentLocation: { latitude: -25.75, longitude: 28.19 },
      });
    expect(res.status).toBe(200);
    expectRecorded(res.body);
    expect(res.body.status).toBe('SUBMITTED');
    expect(typeof res.body.incidentId).toBe('string');
    expect(res.body.incidentId.length).toBeGreaterThan(4);

    const stored = await db.collection('safety_incidents').doc(res.body.incidentId).get();
    expect(stored.exists).toBe(true);
    expect(stored.data()?.passengerUid).toBe(passenger);
    expect(stored.data()?.incidentType).toBe('SOS_ALERT');
    expect(stored.data()?.emergencyServicesContacted).toBe(false);
    expect(stored.data()?.note).toBe(SOS_INCIDENT_CONFIRMATION);

    const again = await request(app)
      .post('/api/v1/safety/sos')
      .set(auth(passenger))
      .send({ requestId });
    expect(again.status).toBe(200);
    expect(again.body.incidentId).toBe(res.body.incidentId);
    expectRecorded(again.body);
  });

  test('POST /api/v1/taxi/incidents without a token is denied', async () => {
    const res = await request(app).post('/api/v1/taxi/incidents').send({ category: 'SOS', description: 'help' });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/taxi/incidents records an SOS without claiming emergency services were contacted', async () => {
    const res = await request(app)
      .post('/api/v1/taxi/incidents')
      .set(auth(passenger))
      .send({ category: 'SOS', description: 'Need help at the rank' });
    expect(res.status).toBe(201);
    expectRecorded(res.body);
    expect(res.body.status).toBe('SUBMITTED');
    expect(res.body.escalation).toBe('NOT_ESCALATED');
  });

  test('GET /api/v1/taxi/admin/incidents denies missing, passenger, and support roles', async () => {
    const missing = await request(app).get('/api/v1/taxi/admin/incidents');
    expect(missing.status).toBe(401);

    const passengerList = await request(app).get('/api/v1/taxi/admin/incidents').set(auth(passenger));
    expect(passengerList.status).toBe(403);

    const supportList = await request(app).get('/api/v1/taxi/admin/incidents').set(auth(support));
    expect(supportList.status).toBe(403);
  });

  test('GET /api/v1/taxi/admin/incidents lets safety staff read records that stay non-dispatch', async () => {
    const created = await request(app)
      .post('/api/v1/taxi/incidents')
      .set(auth(passenger))
      .send({ category: 'SOS', description: 'Safety desk should see this record' });
    expect(created.status).toBe(201);

    const res = await request(app).get('/api/v1/taxi/admin/incidents').set(auth(safety));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.incidents)).toBe(true);
    expect(res.body.incidents.length).toBeGreaterThan(0);
    for (const row of res.body.incidents) {
      expect(row.emergencyServicesContacted).toBe(false);
      expect(row.note).toBe(SOS_INCIDENT_CONFIRMATION);
    }
  });

  test('GET /api/v1/admin/passenger-sos-incidents denies marketing and allows safety', async () => {
    const missing = await request(app).get('/api/v1/admin/passenger-sos-incidents');
    expect(missing.status).toBe(401);

    const marketingList = await request(app).get('/api/v1/admin/passenger-sos-incidents').set(auth(marketing));
    expect(marketingList.status).toBe(403);

    const passengerList = await request(app).get('/api/v1/admin/passenger-sos-incidents').set(auth(passenger));
    expect(passengerList.status).toBe(403);

    const created = await request(app)
      .post('/api/v1/safety/sos')
      .set(auth(passenger))
      .send({ requestId: `sos-list-${Date.now()}` });
    expect(created.status).toBe(200);

    const safetyList = await request(app).get('/api/v1/admin/passenger-sos-incidents').set(auth(safety));
    expect(safetyList.status).toBe(200);
    const mine = (safetyList.body.incidents || []).filter((row: { passengerUid?: string }) => row.passengerUid === passenger);
    expect(mine.length).toBeGreaterThan(0);
    for (const row of mine) {
      expect(row.emergencyServicesContacted).toBe(false);
      expect(row.note).toBe(SOS_INCIDENT_CONFIRMATION);
      expect(String(row.note)).toMatch(/10111/);
      expect(String(row.note)).toMatch(/112/);
    }
  });
});
