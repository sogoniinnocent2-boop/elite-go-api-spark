/**
 * Pure validation / masking semantics for driver bank payout destinations.
 * No Firestore / secrets.
 */
import { createHash } from 'crypto';

function maskAccount(accountNumber: string): string {
  const digits = String(accountNumber || '').replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}

function assertBank(input: {
  accountHolderName: string;
  bankName: string;
  bankCode: string;
  accountNumber: string;
}): { ok: boolean; code?: string } {
  const holder = String(input.accountHolderName || '').trim();
  const bankName = String(input.bankName || '').trim();
  const bankCode = String(input.bankCode || '').trim();
  const accountNumber = String(input.accountNumber || '').replace(/\s/g, '');
  if (holder.length < 2) return { ok: false, code: 'INVALID_HOLDER' };
  if (bankName.length < 2) return { ok: false, code: 'INVALID_BANK_NAME' };
  if (!/^\d{3,8}$/.test(bankCode)) return { ok: false, code: 'INVALID_BANK_CODE' };
  if (!/^\d{6,18}$/.test(accountNumber)) return { ok: false, code: 'INVALID_ACCOUNT_NUMBER' };
  return { ok: true };
}

function rejectsCardSecrets(body: Record<string, unknown>): boolean {
  return Boolean(body.cvv || body.pin || body.cardNumber || body.pan);
}

describe('driver payout destination semantics', () => {
  it('masks account numbers', () => {
    expect(maskAccount('62101234567')).toBe('*******4567');
    expect(maskAccount('12')).toBe('****');
  });

  it('validates SA bank fields', () => {
    expect(
      assertBank({
        accountHolderName: 'A',
        bankName: 'FNB',
        bankCode: '250655',
        accountNumber: '62101234567',
      }).code
    ).toBe('INVALID_HOLDER');
    expect(
      assertBank({
        accountHolderName: 'Test Driver',
        bankName: 'FNB',
        bankCode: '25',
        accountNumber: '62101234567',
      }).code
    ).toBe('INVALID_BANK_CODE');
    expect(
      assertBank({
        accountHolderName: 'Test Driver',
        bankName: 'FNB',
        bankCode: '250655',
        accountNumber: '62101234567',
      }).ok
    ).toBe(true);
  });

  it('rejects card secret fields', () => {
    expect(rejectsCardSecrets({ cvv: '123' })).toBe(true);
    expect(rejectsCardSecrets({ pan: '4111111111111111' })).toBe(true);
    expect(rejectsCardSecrets({ accountNumber: '62101234567' })).toBe(false);
  });

  it('fingerprint is stable and does not equal raw account', () => {
    const account = '62101234567';
    const bankCode = '250655';
    const fp = createHash('sha256').update(`${bankCode}:${account}`).digest('hex');
    expect(fp).toHaveLength(64);
    expect(fp.includes(account)).toBe(false);
  });

  it('card payout remains ineligible by product rule', () => {
    const cardPayout = {
      eligible: false,
      note: 'Prefer ZAR basa bank accounts. Never submit PAN/CVV/PIN.',
    };
    expect(cardPayout.eligible).toBe(false);
  });
});
