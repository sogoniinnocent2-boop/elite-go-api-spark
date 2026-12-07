/**
 * Paystack verification ledger: amount, currency and replay protection.
 * Requires the Firestore emulator.
 */
import { describe, it, expect } from '@jest/globals';
import { db } from '../src/config/firebase';
import { applyPaystackVerification, createPaystackIntent } from '../src/services/paystackTransactions';

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function intent(name: string, amountCents = 22900) {
  const reference = `EG-TEST-${name}-${suffix}`;
  await createPaystackIntent({
    reference,
    uid: `uid-${name}-${suffix}`,
    email: `${name}@ledger-test.elitego`,
    amountCents,
    currency: 'ZAR',
    mode: 'TEST',
    purpose: 'TRIP_FARE',
    accessCode: 'test-access',
    authorizationUrl: 'https://checkout.paystack.com/test',
    idempotencyKey: `idem-${name}-${suffix}`,
  });
  return reference;
}

describe('Paystack verification ledger', () => {
  it('records a matching ZAR success without marking live collection', async () => {
    const reference = await intent('ok');
    const result = await applyPaystackVerification({
      reference,
      providerStatus: 'success',
      amountCents: 22900,
      paid: true,
      gatewayResponse: 'Approved',
      source: 'WEBHOOK',
      eventId: `evt-ok-${suffix}`,
      mode: 'TEST',
      currency: 'ZAR',
    });
    expect(result).toMatchObject({ applied: true, replayed: false, status: 'SUCCESS' });
    const doc = (await db.collection('paystack_transactions').doc(reference).get()).data()!;
    expect(doc.status).toBe('SUCCESS');
    expect(doc.collectedLive).toBe(false);
  });

  it('rejects a success reported in a different currency', async () => {
    const reference = await intent('fx');
    const result = await applyPaystackVerification({
      reference,
      providerStatus: 'success',
      amountCents: 22900,
      paid: true,
      gatewayResponse: 'Approved',
      source: 'WEBHOOK',
      eventId: `evt-fx-${suffix}`,
      mode: 'TEST',
      currency: 'NGN',
    });
    expect(result).toMatchObject({ status: 'FAILED', reason: 'CURRENCY_MISMATCH' });
  });

  it('rejects a success with the wrong amount', async () => {
    const reference = await intent('amount');
    const result = await applyPaystackVerification({
      reference,
      providerStatus: 'success',
      amountCents: 100,
      paid: true,
      gatewayResponse: 'Approved',
      source: 'VERIFY_API',
      mode: 'TEST',
      currency: 'ZAR',
    });
    expect(result).toMatchObject({ status: 'FAILED', reason: 'AMOUNT_MISMATCH' });
  });

  it('does not apply the same webhook event twice', async () => {
    const reference = await intent('replay');
    const input = {
      reference,
      providerStatus: 'success',
      amountCents: 22900,
      paid: true,
      gatewayResponse: 'Approved',
      source: 'WEBHOOK' as const,
      eventId: `evt-replay-${suffix}`,
      mode: 'TEST' as const,
      currency: 'ZAR',
    };
    const first = await applyPaystackVerification(input);
    const second = await applyPaystackVerification(input);
    expect(first.applied).toBe(true);
    expect(second).toMatchObject({ applied: false, replayed: true, status: 'SUCCESS' });
  });
});
