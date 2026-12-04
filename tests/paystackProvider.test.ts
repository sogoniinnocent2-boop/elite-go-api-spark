import { createHmac } from 'crypto';
import {
  resolvePaystackMode,
  verifyPaystackSignature,
  newPaystackReference,
} from '../src/platform/paystackProvider';

describe('paystackProvider', () => {
  const prev = { ...process.env };

  afterEach(() => {
    process.env = { ...prev };
  });

  it('resolvePaystackMode is DISABLED without secret', () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    expect(resolvePaystackMode()).toBe('DISABLED');
  });

  it('resolvePaystackMode TEST for sk_test_', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_example_not_real';
    expect(resolvePaystackMode()).toBe('TEST');
  });

  it('resolvePaystackMode LIVE_BLOCKED for sk_live_ while gate false', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_example_not_real';
    expect(resolvePaystackMode()).toBe('LIVE_BLOCKED');
  });

  it('verifyPaystackSignature rejects missing secret', () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    const r = verifyPaystackSignature('{}', 'abc');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('PAYSTACK_SECRET_KEY_MISSING');
  });

  it('verifyPaystackSignature accepts valid HMAC SHA512', () => {
    const secret = 'sk_test_hmac_unit';
    process.env.PAYSTACK_SECRET_KEY = secret;
    const body = '{"event":"charge.success"}';
    const sig = createHmac('sha512', secret).update(body).digest('hex');
    const r = verifyPaystackSignature(body, sig);
    expect(r.ok).toBe(true);
  });

  it('verifyPaystackSignature rejects mismatch', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_hmac_unit';
    const r = verifyPaystackSignature('{"a":1}', 'deadbeef');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('SIGNATURE_MISMATCH');
  });

  it('newPaystackReference is unique-ish and prefixed', () => {
    const a = newPaystackReference('EG');
    const b = newPaystackReference('EG');
    expect(a.startsWith('EG_')).toBe(true);
    expect(a).not.toBe(b);
  });
});
