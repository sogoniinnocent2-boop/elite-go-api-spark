/**
 * Company finance routes. Requires the Auth and Firestore emulators.
 * Unauthenticated calls are 401. Staff roles are 403. Founder and super admin are not 403.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import supertest from 'supertest';
import app from '../src/app';
import { db, admin } from '../src/config/firebase';

const request = supertest(app);
const AUTH = 'http://127.0.0.1:9099';
const PROJECT = 'szengo-3c533';

const STAFF = [
  'OPERATIONS_ADMIN',
  'SAFETY_OFFICER',
  'SUPPORT_AGENT',
  'MARKETING_ADMIN',
  'FINANCE_ADMIN',
  'FOUNDER_DELEGATE',
];

const PATHS = [
  '/api/v1/financial/admin/summary',
  '/api/v1/financial/admin/commission-rules',
  '/api/v1/financial/admin/reconciliation',
  '/api/v1/financial/admin/withdrawals',
];

async function signIn(email: string): Promise<string> {
  const password = 'TestPass123!';
  const signUp = await fetch(
    `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const created = (await signUp.json()) as { localId?: string; idToken?: string; error?: { message?: string } };
  if (!created.localId || !created.idToken) {
    throw new Error(created.error?.message || 'Auth emulator sign-up failed');
  }
  await admin.auth().setCustomUserClaims(created.localId, { admin: true, role: email.split('@')[0] });
  const signInRes = await fetch(
    `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const signed = (await signInRes.json()) as { idToken: string; localId: string };
  return signed.idToken;
}

describe('Company finance API authorisation', () => {
  const tokens = new Map<string, string>();

  // Auth emulator sign-up for 8 roles can exceed the default 30s under parallel pilot load.
  beforeAll(async () => {
    const roles = ['FOUNDER', 'SUPER_ADMIN', ...STAFF];
    for (const role of roles) {
      const email = `${role.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@finance-test.elitego`;
      const token = await signIn(email);
      const decoded = await admin.auth().verifyIdToken(token);
      await db.collection('admin_users').doc(decoded.uid).set({
        uid: decoded.uid,
        email,
        role,
        isActive: true,
        status: 'ACTIVE',
      });
      await db.collection('company_trip_financials').doc('sample').set({
        tripId: 'sample',
        phase: 'FINAL',
        commissionAmountCents: 1000,
        reconciledRevenueCents: 0,
        grossFareCents: 10000,
        completedAt: Date.now(),
        paymentMethod: 'CASH',
        driverUid: 'driver-sample',
      });
      tokens.set(role, token);
    }
  }, 120000);

  it('returns 401 when the caller is unauthenticated', async () => {
    for (const path of PATHS) {
      const res = await request.get(path);
      expect(res.status).toBe(401);
    }
  });

  it.each(STAFF)('returns 403 for %s on every company finance route', async (role) => {
    const token = tokens.get(role)!;
    for (const path of PATHS) {
      const res = await request.get(path).set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
      const body = JSON.stringify(res.body);
      expect(body).not.toMatch(/commissionEarnedCents|reconciledRevenueCents|1000/);
    }
  });

  it('lets FOUNDER and SUPER_ADMIN read the summary without calling commission profit', async () => {
    for (const role of ['FOUNDER', 'SUPER_ADMIN']) {
      const res = await request
        .get('/api/v1/financial/admin/summary')
        .set('Authorization', `Bearer ${tokens.get(role)}`);
      expect(res.status).toBe(200);
      expect(typeof res.body.commissionEarnedCents).toBe('number');
      expect(typeof res.body.reconciledRevenueCents).toBe('number');
      expect(res.body.companyProfitCents).toBeNull();
    }
  });

  it('lets operations read seat bookings without company commission fields', async () => {
    await db.collection('journey_bookings').doc('booking-leak').set({
      bookingReference: 'EG-1',
      journeyId: 'journey-1',
      passengerUid: 'passenger-1',
      driverUid: 'driver-1',
      seatsRequested: 1,
      agreedPriceZar: 100,
      status: 'COMPLETED',
      paymentMethod: 'CASH',
      platformCommissionZar: 15,
      driverNetZar: 85,
      createdAt: Date.now(),
    });
    const res = await request
      .get('/api/v1/admin/elite-rides/bookings')
      .set('Authorization', `Bearer ${tokens.get('OPERATIONS_ADMIN')}`);
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/platformCommissionZar|driverNetZar/);
  });
});
