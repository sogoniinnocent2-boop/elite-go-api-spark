/**
 * Security hardening — DRIVER role, pickup-intel ACL, withdraw idempotency, admin_users assert.
 */
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app';
import { db } from '../src/config/firebase';
import { getPickupIntelligence } from '../src/services/driverExperienceService';
import { requestWithdrawal } from '../src/services/cashOutService';
import { recordTransaction } from '../src/services/ledgerService';
import { assertActiveAdmin } from '../src/middleware/roles';

function uid(prefix: string) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

async function seedUser(id: string, role: string, extra: Record<string, unknown> = {}) {
  const doc: Record<string, unknown> = {
    uid: id,
    role,
    email: `${id}@test.elitego`,
    fullName: id,
    ...extra,
  };
  if (role === 'DRIVER' && doc.verificationStatus === undefined) {
    doc.verificationStatus = 'APPROVED';
  }
  await db.collection('users').doc(id).set(doc);
}

describe('DRIVER role enforcement on /api/v1/driver',
  () => {
    const passenger = uid('sec-pass');
    const driver = uid('sec-drv');

    beforeAll(async () => {
      await seedUser(passenger, 'PASSENGER');
      await seedUser(driver, 'DRIVER', { isOnline: true, accountStatus: 'ACTIVE' });
    });

    it('rejects authenticated passenger on preferences with 403',
      async () => {
        const res = await request(app)
          .get('/api/v1/driver/preferences')
          .set('Authorization', `Bearer mock-token-${passenger}`);
        expect(res.status).toBe(403);
        expect(String(res.body.error)).toMatch(/DRIVER/i);
      });

    it('allows authenticated driver on preferences',
      async () => {
        const res = await request(app)
          .get('/api/v1/driver/preferences')
          .set('Authorization', `Bearer mock-token-${driver}`);
        expect([200, 400]).toContain(res.status);
        if (res.status === 200) {
          expect(res.body.preferences).toBeDefined();
        }
      });
  });

describe('Pickup intelligence ACL',
  () => {
    it('forbids unassigned drivers from reading pickup intel',
      async () => {
        const tripId = uid('trip');
        const assigned = uid('drv-a');
        const other = uid('drv-b');
        await db.collection('trips').doc(tripId).set({
          tripId,
          status: 'REQUESTED',
          driverUid: null,
          passengerInstructions: 'secret gate code 9911',
          pickupLocation: { address: '1 Main Rd', pickupNotes: 'blue door' },
        });
        await expect(getPickupIntelligence(tripId, other)).rejects.toThrow(/Forbidden/);

        await db.collection('trips').doc(tripId).update({
          status: 'ACCEPTED',
          driverUid: assigned,
        });
        await expect(getPickupIntelligence(tripId, other)).rejects.toThrow(/Forbidden/);
        const ok = await getPickupIntelligence(tripId, assigned);
        expect(ok.passengerInstructions).toBe('secret gate code 9911');
      });
  });

describe('Withdrawal concurrency / idempotency',
  () => {
    it('requires idempotencyKey on HTTP withdraw',
      async () => {
        const driver = uid('wd-drv');
        await seedUser(driver, 'DRIVER');
        const res = await request(app)
          .post('/api/v1/financial/withdraw')
          .set('Authorization', `Bearer mock-token-${driver}`)
          .send({ amountCents: 1000 });
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toMatch(/idempotencyKey/i);
      });

    it('replays same idempotency key without double debit',
      async () => {
        const driver = uid('wd-idem');
        await seedUser(driver, 'DRIVER');
        await recordTransaction(driver, 'ADJUSTMENT', 50000, 'seed available', {
          idempotencyKey: `SEED-${driver}`,
        });
        const key = `idem-${driver}`;
        const first = await requestWithdrawal(driver, 2000, key);
        const second = await requestWithdrawal(driver, 2000, key);
        expect(second.withdrawalId).toBe(first.withdrawalId);

        const wallet = (await db.collection('driverWallets').doc(driver).get()).data();
        // 50000 - 2000 = 48000 (single debit)
        expect(wallet?.availableBalanceCents).toBe(48000);
      });
  });

describe('assertActiveAdmin uses admin_users',
  () => {
    it('rejects users.role ADMIN without admin_users record',
      async () => {
        const fake = uid('fake-admin');
        await seedUser(fake, 'ADMIN', { adminRole: 'SUPER_ADMIN' });
        expect(await assertActiveAdmin(fake)).toBe(false);
      });

    it('accepts active admin_users SUPER_ADMIN',
      async () => {
        const real = uid('real-admin');
        await db.collection('admin_users').doc(real).set({
          uid: real,
          role: 'SUPER_ADMIN',
          isActive: true,
          status: 'ACTIVE',
        });
        expect(await assertActiveAdmin(real)).toBe(true);
      });
  });
