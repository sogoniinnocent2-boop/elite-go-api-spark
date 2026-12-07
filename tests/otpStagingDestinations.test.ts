import {
  assertStagingOtpDestinationAllowed,
  normalizeSaMobileToE164,
  stagingOtpAllowlistEnforced,
  STAGING_OTP_SMS_E164,
} from '../src/services/otpStagingDestinations';

describe('otpStagingDestinations', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it('normalizes SA mobiles to E.164 +27663778578',
    () => {
      expect(normalizeSaMobileToE164('0663778578')).toBe(STAGING_OTP_SMS_E164);
      expect(normalizeSaMobileToE164('+27663778578')).toBe(STAGING_OTP_SMS_E164);
      expect(normalizeSaMobileToE164('27663778578')).toBe(STAGING_OTP_SMS_E164);
    });

  it('does not enforce allowlist when live OTP is off',
    () => {
      delete process.env.LIVE_SEND;
      delete process.env.OTP_LIVE_SEND;
      process.env.ELITE_ENV = 'STAGING';
      expect(stagingOtpAllowlistEnforced()).toBe(false);
      const r = assertStagingOtpDestinationAllowed({
        channel: 'EMAIL',
        destination: 'anyone@example.com',
      });
      expect(r.ok).toBe(true);
    });

  it('enforces owner allowlist when live OTP is on in STAGING',
    () => {
      process.env.ELITE_ENV = 'STAGING';
      process.env.OTP_LIVE_SEND = '1';
      delete process.env.OTP_STAGING_ALLOW_ANY;
      expect(stagingOtpAllowlistEnforced()).toBe(true);

      expect(
        assertStagingOtpDestinationAllowed({
          channel: 'EMAIL',
          destination: 'theelitecrew911@gmail.com',
        }).ok
      ).toBe(true);
      expect(
        assertStagingOtpDestinationAllowed({
          channel: 'EMAIL',
          destination: 'other@example.com',
        }).ok
      ).toBe(false);
      expect(
        assertStagingOtpDestinationAllowed({
          channel: 'SMS',
          destination: '0663778578',
        }).ok
      ).toBe(true);
      expect(
        assertStagingOtpDestinationAllowed({
          channel: 'SMS',
          destination: '+27821234567',
        }).ok
      ).toBe(false);
    });
});
