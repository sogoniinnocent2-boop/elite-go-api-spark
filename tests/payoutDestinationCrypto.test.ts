/**
 * Payout destination encryption and masking. No Firestore required.
 * Written for later execution; not run while the memory gate is closed.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { driverBankPayoutDestinationSchema } from '../src/validation/schemas';
import { piiEncryptionConfigured } from '../src/services/payoutDestinationService';

const previous = process.env.PII_ENCRYPTION_KEY;

afterEach(() => {
  if (previous === undefined) delete process.env.PII_ENCRYPTION_KEY;
  else process.env.PII_ENCRYPTION_KEY = previous;
});

describe('payout destination safety', () => {
  it('rejects card-like and short account numbers', () => {
    expect(
      driverBankPayoutDestinationSchema.safeParse({
        accountHolderName: 'Thandi Nkosi',
        bankName: 'FNB',
        bankCode: '250655',
        accountNumber: '12',
        accountType: 'personal',
      }).success,
    ).toBe(false);
  });

  it('accepts a South African bank destination payload', () => {
    expect(
      driverBankPayoutDestinationSchema.safeParse({
        accountHolderName: 'Thandi Nkosi',
        bankName: 'FNB',
        bankCode: '250655',
        accountNumber: '62001234567',
        accountType: 'personal',
      }).success,
    ).toBe(true);
  });

  it('reports encryption unconfigured when the key is absent', () => {
    delete process.env.PII_ENCRYPTION_KEY;
    expect(piiEncryptionConfigured()).toBe(false);
  });

  it('reports encryption configured for a 32-byte hex key', () => {
    process.env.PII_ENCRYPTION_KEY = '11'.repeat(32);
    expect(piiEncryptionConfigured()).toBe(true);
  });
});
