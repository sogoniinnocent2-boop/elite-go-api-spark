import { buildHealthPayload } from '../src/platform/healthSnapshot';
import { LIVE_CHARGING_ENABLED } from '../src/platform/liveGates';
import { getProviderStatus } from '../src/services/passengerPortalService';
import {
  DryRunSmsProvider,
  resolveSmsProvider,
  UnavailableSmsProvider,
} from '../src/taxi/deliveryProviders';

describe('production readiness provider honesty', () => {
  const prevTwilio = {
    sid: process.env.TWILIO_ACCOUNT_SID,
    token: process.env.TWILIO_AUTH_TOKEN,
    from: process.env.TWILIO_FROM_NUMBER,
  };

  afterEach(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('TWILIO_ACCOUNT_SID', prevTwilio.sid);
    restore('TWILIO_AUTH_TOKEN', prevTwilio.token);
    restore('TWILIO_FROM_NUMBER', prevTwilio.from);
  });

  it('live charging constant stays off and is not an environment switch', () => {
    expect(LIVE_CHARGING_ENABLED).toBe(false);
    process.env.LIVE_CHARGING_ENABLED = 'true';
    process.env.PAYMENTS_MODE = 'LIVE';
    expect(LIVE_CHARGING_ENABLED).toBe(false);
    delete process.env.LIVE_CHARGING_ENABLED;
    delete process.env.PAYMENTS_MODE;
  });

  it('health reports sandbox payments and does not claim notification delivery', () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    const health = buildHealthPayload(new Date('2026-11-13T08:00:00.000Z'));
    expect(health.status).toBe('healthy');
    expect(health.payments).toBe('SANDBOX_ONLY');
    expect(health.liveChargingEnabled).toBe(false);
    expect(health.notifications.deliveryClaimed).toBe(false);
    expect(health.notifications.sms).toBe('UNAVAILABLE');
    expect(health.notifications.push).not.toBe('SENT');
    expect(health.notifications.email).not.toBe('SENT');
    expect(JSON.stringify(health)).not.toMatch(/DELIVERED/);
  });

  it('Twilio credentials still resolve to dry-run with no provider confirmation', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'ACtest';
    process.env.TWILIO_AUTH_TOKEN = 'tok';
    process.env.TWILIO_FROM_NUMBER = '+10000000000';
    const provider = resolveSmsProvider();
    expect(provider).toBeInstanceOf(DryRunSmsProvider);
    expect(provider).not.toBeInstanceOf(UnavailableSmsProvider);
    const result = await provider.send({
      to: '+27821234567',
      body: 'Elite Go code 000000',
      idempotencyKey: 'otp-should-not-send',
    });
    expect(result.status).toBe('QUEUED');
    expect(result.providerConfirmation).toBeNull();
    expect(result.evidence).toMatch(/DRY_RUN_NO_NETWORK/);
    expect(result.evidence).not.toContain('000000');
  });

  it('passenger OTP provider stays unavailable even if Twilio env is present', () => {
    process.env.TWILIO_ACCOUNT_SID = 'ACtest';
    process.env.TWILIO_AUTH_TOKEN = 'tok';
    process.env.TWILIO_FROM_NUMBER = '+10000000000';
    const status = getProviderStatus();
    expect(status.sms.available).toBe(false);
    expect(status.payments.available).toBe(false);
    expect(status.payments.mode).toBe('SANDBOX_ONLY');
    expect(status.payments.liveChargingEnabled).toBe(false);
  });
});
