/**
 * GET /api/v1/admin/session — server-side admin identity for the Admin console.
 * Requires the Firestore emulator. Uses NODE_ENV=test mock tokens for Auth.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import supertest from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';

const request = supertest(app);
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const uid = (name: string) => `admin-session-${name}-${suffix}`;

describe('Admin session endpoint', () => {
  beforeAll(async () => {
    await db.collection('admin_users').doc(uid('active')).set({
      email: 'ops@session-test.elitego',
      role: 'OPERATIONS_ADMIN',
      status: 'ACTIVE',
      isActive: true,
      permissions: ['drivers.read'],
    });
    await db.collection('admin_users').doc(uid('suspended')).set({
      email: 'sus@session-test.elitego',
      role: 'SUPPORT_AGENT',
      status: 'SUSPENDED',
      isActive: false,
    });
    await db.collection('admin_users').doc(uid('inactive')).set({
      email: 'inv@session-test.elitego',
      role: 'SUPPORT_AGENT',
      status: 'INVITED',
      isActive: false,
    });
    await db.collection('admin_users').doc(uid('norole')).set({
      email: 'norole@session-test.elitego',
      status: 'ACTIVE',
      isActive: true,
    });
  });

  it('rejects requests without a token', async () => {
    const res = await request.get('/api/v1/admin/session');
    expect(res.status).toBe(401);
  });

  it('returns the profile for an active administrator', async () => {
    const res = await request
      .get('/api/v1/admin/session')
      .set('Authorization', `Bearer mock-token-${uid('active')}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      uid: uid('active'),
      email: 'ops@session-test.elitego',
      role: 'OPERATIONS_ADMIN',
      status: 'ACTIVE',
      permissions: ['drivers.read'],
    });
  });

  it('rejects a signed-in user with no admin_users record', async () => {
    const res = await request
      .get('/api/v1/admin/session')
      .set('Authorization', `Bearer mock-token-${uid('passenger')}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_PROFILE_MISSING');
  });

  it('rejects suspended, inactive and role-less administrators', async () => {
    const suspended = await request
      .get('/api/v1/admin/session')
      .set('Authorization', `Bearer mock-token-${uid('suspended')}`);
    expect(suspended.status).toBe(403);
    expect(suspended.body.code).toBe('ADMIN_SUSPENDED');

    const inactive = await request
      .get('/api/v1/admin/session')
      .set('Authorization', `Bearer mock-token-${uid('inactive')}`);
    expect(inactive.status).toBe(403);
    expect(inactive.body.code).toBe('ADMIN_INACTIVE');

    const noRole = await request
      .get('/api/v1/admin/session')
      .set('Authorization', `Bearer mock-token-${uid('norole')}`);
    expect(noRole.status).toBe(403);
    expect(noRole.body.code).toBe('ADMIN_ROLE_INVALID');
  });
});
