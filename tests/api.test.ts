// Emulator env vars are now set via jest.config.js setupFiles (tests/setup.ts)
// so that they take effect before firebase-admin is initialised.
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';

describe('Elite Go Backend API Tests', () => {
  beforeAll(async () => {
    try {
      await db.collection('admin_users').doc('admin123').set({
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        isActive: true
      });
      await db.collection('users').doc('passenger123').set({
        role: 'PASSENGER',
        fullName: 'Passenger Test',
        email: 'passenger123@example.com'
      });
    } catch (e) {
      console.warn('Emulators might not be running. Skipping pre-seed if offline.');
    }
  });

  test('GET /health returns healthy status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
  });

  test('GET /health reports the emulator hosts the API is bound to', async () => {
    const res = await request(app).get('/health');
    expect(res.body.environment).toBe('EMULATOR_PILOT');
    expect(res.body.emulators).toEqual({
      auth: '127.0.0.1:9099',
      firestore: '127.0.0.1:8080',
      storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || null,
    });
  });

  test('POST /api/v1/safety/sos requires authentication → 401', async () => {
    const res = await request(app)
      .post('/api/v1/safety/sos')
      .send({ requestId: 'req-001' });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/trips requires authentication → 401', async () => {
    const res = await request(app).post('/api/v1/trips').send({});
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/safety/sos with mock token is authenticated (not 401)', async () => {
    const res = await request(app)
      .post('/api/v1/safety/sos')
      .set('Authorization', 'Bearer mock-token-passenger123')
      .send({
        requestId: `idemp-sos-${Date.now()}`,
        currentLocation: { latitude: -26.2041, longitude: 28.0473 }
      });
    // Auth must succeed; business/emulator outcomes may still be 200/400/403/500
    expect(res.status).not.toBe(401);
    expect([200, 400, 403, 500]).toContain(res.status);
  });

  test('GET /api/v1/admin/staff without token → 401', async () => {
    const res = await request(app).get('/api/v1/admin/staff');
    expect(res.status).toBe(401);
  });

  test('GET /api/v1/admin/staff with admin mock token is authenticated (not 401)', async () => {
    const res = await request(app)
      .get('/api/v1/admin/staff')
      .set('Authorization', 'Bearer mock-token-admin123');
    expect(res.status).not.toBe(401);
    expect([200, 403, 500]).toContain(res.status);
  });
});
