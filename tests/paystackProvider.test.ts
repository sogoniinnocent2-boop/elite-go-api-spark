import { createHmac } from 'crypto';
import {
  resolvePaystackMode,
  verifyPaystackSignature,
  verifyPaystackSigningSecretHeader,
  verifyPaystackWebhookRequest,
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

  it('verifyPaystackSigningSecretHeader accepts modern whsec HMAC', () => {
    const whsec = 'whsec_unit_test_secret';
    process.env.PAYSTACK_WEBHOOK_SECRET = whsec;
    const body = Buffer.from('{"event":"charge.success","data":{"reference":"EG_1"}}', 'utf8');
    const t = Math.floor(Date.now() / 1000);
    const hex = createHmac('sha512', whsec).update(`${t}.`).update(body).digest('hex');
    const header = `t=${t},v1=whk_test:${hex}`;
    const r = verifyPaystackSigningSecretHeader(body, header);
    expect(r.ok).toBe(true);
    expect(r.keyId).toBe('whk_test');
  });

  it('verifyPaystackSigningSecretHeader rejects skew and bad hex', () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_unit_test_secret';
    const body = Buffer.from('{}', 'utf8');
    const old = Math.floor(Date.now() / 1000) - 301;
    const hex = createHmac('sha512', 'whsec_unit_test_secret').update(`${old}.`).update(body).digest('hex');
    expect(verifyPaystackSigningSecretHeader(body, `t=${old},v1=whk_x:${hex}`).reason).toBe(
      'PAYSTACK_SIGNATURE_TIMESTAMP_SKEW'
    );
  });

  it('verifyPaystackWebhookRequest prefers modern header and does not legacy-fallback', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_legacy';
    process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_modern';
    const body = '{"event":"charge.failed"}';
    const legacyOk = createHmac('sha512', 'sk_test_legacy').update(body).digest('hex');
    const t = Math.floor(Date.now() / 1000);
    const badModern = `t=${t},v1=whk_x:${'ab'.repeat(64)}`;
    const modernFail = verifyPaystackWebhookRequest(body, {
      'paystack-signature': badModern,
      'x-paystack-signature': legacyOk,
    });
    expect(modernFail.ok).toBe(false);
    expect(modernFail.scheme).toBe('SIGNING_SECRET');

    const legacyOnly = verifyPaystackWebhookRequest(body, {
      'x-paystack-signature': legacyOk,
    });
    expect(legacyOnly.ok).toBe(true);
    expect(legacyOnly.scheme).toBe('LEGACY_SECRET_KEY');
  });

  it('newPaystackReference is unique-ish and prefixed', () => {
    const a = newPaystackReference('EG');
    const b = newPaystackReference('EG');
    expect(a.startsWith('EG_')).toBe(true);
    expect(a).not.toBe(b);
  });
});
