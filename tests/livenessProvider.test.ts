import crypto from 'crypto';
import {
  __resetLivenessReplayCacheForTests,
  claimLivenessCallbackId,
  livenessLiveAuthorized,
  mapProviderDecision,
  toIdentityChallengeStatus,
  verifyLivenessWebhookSignature,
  compareLivenessWithProvider,
} from '../src/services/livenessProvider';
import { otpDeliveryReadiness, liveSendAuthorized } from '../src/taxi/deliveryProviders';

describe('M38 livenessProvider', () => {
  const prev = { ...process.env };
  beforeEach(() => {
    process.env = { ...prev };
    __resetLivenessReplayCacheForTests();
    delete process.env.LIVE_LIVENESS;
    delete process.env.LIVE_LIVENESS_FORCE;
    delete process.env.IDENTITY_LIVENESS_PROVIDER_KEY;
    delete process.env.FACE_MATCH_PROVIDER_KEY;
    delete process.env.LIVENESS_API_KEY;
    delete process.env.LIVENESS_WEBHOOK_URL;
    delete process.env.IDENTITY_LIVENESS_URL;
    delete process.env.LIVENESS_WEBHOOK_SECRET;
  });
  afterEach(() => {
    process.env = { ...prev };
  });

  it('maps provider decisions distinctly',
    () => {
      expect(mapProviderDecision('VERIFIED')).toBe('VERIFIED');
      expect(mapProviderDecision('REJECTED')).toBe('REJECTED');
      expect(mapProviderDecision('PENDING')).toBe('PENDING');
      expect(mapProviderDecision('EXPIRED')).toBe('EXPIRED');
      expect(mapProviderDecision('PROVIDER_UNAVAILABLE')).toBe('PROVIDER_UNAVAILABLE');
      expect(mapProviderDecision('REVIEW')).toBe('REVIEW_REQUIRED');
      expect(mapProviderDecision('weird')).toBe('REVIEW_REQUIRED');
    });

  it('never maps unavailable/expired to VERIFIED challenge status',
    () => {
      expect(toIdentityChallengeStatus('PROVIDER_UNAVAILABLE')).toBe('REVIEW_REQUIRED');
      expect(toIdentityChallengeStatus('EXPIRED')).toBe('RETRY_REQUIRED');
      expect(toIdentityChallengeStatus('PENDING')).toBe('PENDING');
      expect(toIdentityChallengeStatus('REJECTED')).toBe('FAILED');
      expect(toIdentityChallengeStatus('VERIFIED')).toBe('VERIFIED');
    });

  it('denies live liveness when only credentials exist',
    () => {
      process.env.IDENTITY_LIVENESS_PROVIDER_KEY = 'key-present';
      process.env.LIVENESS_WEBHOOK_URL = 'https://example.com/hook';
      delete process.env.LIVE_LIVENESS;
      expect(livenessLiveAuthorized()).toBe(false);
    });

  it('requires LIVE_LIVENESS=1 plus key plus https webhook',
    () => {
      process.env.LIVE_LIVENESS = '1';
      process.env.IDENTITY_LIVENESS_PROVIDER_KEY = 'key';
      process.env.LIVENESS_WEBHOOK_URL = 'https://example.com/hook';
      process.env.ELITE_ENV = 'STAGING';
      expect(livenessLiveAuthorized()).toBe(true);
    });

  it('rejects http (non-https) webhook URL',
    () => {
      process.env.LIVE_LIVENESS = '1';
      process.env.IDENTITY_LIVENESS_PROVIDER_KEY = 'key';
      process.env.LIVENESS_WEBHOOK_URL = 'http://insecure.example/hook';
      expect(livenessLiveAuthorized()).toBe(false);
    });

  it('compare without live auth returns PROVIDER_UNAVAILABLE or REVIEW_REQUIRED',
    async () => {
      const r = await compareLivenessWithProvider({
        registrationSelfiePath: 'reg/a.jpg',
        submittedSelfiePath: 'sub/b.jpg',
        driverUid: 'd1',
        challengeId: 'c1',
      });
      expect(['PROVIDER_UNAVAILABLE', 'REVIEW_REQUIRED']).toContain(r.decision);
      expect(r.decision).not.toBe('VERIFIED');
    });

  it('verifies HMAC signature and rejects mismatch/skew',
    () => {
      process.env.LIVENESS_WEBHOOK_SECRET = 'test-secret';
      const ts = Date.now();
      const raw = JSON.stringify({ decision: 'VERIFIED', challengeId: 'c1', callbackId: 'cb1' });
      const sig = crypto.createHmac('sha256', 'test-secret').update(`${ts}.${raw}`).digest('hex');
      expect(
        verifyLivenessWebhookSignature({
          rawBody: raw,
          signatureHeader: sig,
          timestampHeader: String(ts),
          nowMs: ts,
        }).ok
      ).toBe(true);
      expect(
        verifyLivenessWebhookSignature({
          rawBody: raw,
          signatureHeader: 'deadbeef',
          timestampHeader: String(ts),
          nowMs: ts,
        }).ok
      ).toBe(false);
      expect(
        verifyLivenessWebhookSignature({
          rawBody: raw,
          signatureHeader: sig,
          timestampHeader: String(ts - 60 * 60 * 1000),
          nowMs: ts,
        }).reason
      ).toBe('TIMESTAMP_SKEW');
    });

  it('replay-protects callback ids',
    () => {
      expect(claimLivenessCallbackId('cb-1')).toBe(true);
      expect(claimLivenessCallbackId('cb-1')).toBe(false);
      expect(claimLivenessCallbackId('cb-2')).toBe(true);
    });
});

describe('M38 OTP delivery readiness',
  () => {
    const prev = { ...process.env };
    afterEach(() => {
      process.env = { ...prev };
    });

    it('credentials alone do not authorize live OTP',
      () => {
        process.env.TWILIO_ACCOUNT_SID = 'ACxxxx';
        process.env.TWILIO_AUTH_TOKEN = 'token';
        process.env.TWILIO_FROM_NUMBER = '+27000000000';
        delete process.env.LIVE_SEND;
        delete process.env.OTP_LIVE_SEND;
        expect(liveSendAuthorized('OTP')).toBe(false);
        const r = otpDeliveryReadiness();
        expect(r.liveSendAuthorizedForOtp).toBe(false);
        expect(r.sms.credentialsPresent).toBe(true);
        expect(r.security.otpValuesLogged).toBe(false);
      });
  });
