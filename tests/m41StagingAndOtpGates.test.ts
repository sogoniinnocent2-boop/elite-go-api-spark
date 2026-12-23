import {
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  EXPECTED_STAGING_ANDROID_APP_ID,
  EXPECTED_STAGING_FIREBASE_PROJECT_ID,
  EXPECTED_STAGING_PROJECT_NUMBER,
} from '../src/config/projectIds';
import { resolveEliteEnv, validateEliteEnvironment } from '../src/platform/eliteEnvironment';
import { otpDeliveryReadiness } from '../src/taxi/deliveryProviders';

describe('M41 staging configuration gates', () => {
  test('owner-intended staging identity constants', () => {
    expect(EXPECTED_STAGING_FIREBASE_PROJECT_ID).toBe('elitego-staging');
    expect(EXPECTED_STAGING_PROJECT_NUMBER).toBe('340087671999');
    expect(EXPECTED_STAGING_ANDROID_APP_ID).toBe('1:340087671999:android:cd173e5a606be813d34a0a');
    expect(EXPECTED_LOCAL_EMULATOR_PROJECT_ID).toBe('szengo-3c533');
    expect(EXPECTED_STAGING_FIREBASE_PROJECT_ID).not.toBe(EXPECTED_LOCAL_EMULATOR_PROJECT_ID);
  });

  test('STAGING rejects szengo as staging project id', () => {
    const result = validateEliteEnvironment({
      ELITE_ENV: 'STAGING',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      STAGING_FIREBASE_PROJECT_ID: 'szengo-3c533',
    } as NodeJS.ProcessEnv);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/elitego-staging|szengo/i);
  });

  test('emulator pilot requires szengo project id string', () => {
    const result = validateEliteEnvironment({
      ELITE_ENV: 'EMULATOR_PILOT',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    } as NodeJS.ProcessEnv);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/szengo-3c533/);
  });

  test('STAGING accepts elitego-staging identity', () => {
    const result = validateEliteEnvironment({
      ELITE_ENV: 'STAGING',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
      CORS_ALLOWED_ORIGINS: 'https://admin-staging.example.com',
    } as NodeJS.ProcessEnv);
    expect(result.ok).toBe(true);
    expect(result.env).toBe('STAGING');
  });

  test('STAGING requires CORS_ALLOWED_ORIGINS', () => {
    const result = validateEliteEnvironment({
      ELITE_ENV: 'STAGING',
      FIREBASE_PROJECT_ID: 'elitego-staging',
      STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
    } as NodeJS.ProcessEnv);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/CORS_ALLOWED_ORIGINS/);
  });
});

describe('M41 OTP live send remains disabled by default', () => {
  const keys = ['OTP_LIVE_SEND', 'OTP_LIVE_SEND_FORCE', 'LIVE_SEND', 'ELITE_ENV'] as const;
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of keys) prev[k] = process.env[k];
    delete process.env.OTP_LIVE_SEND;
    delete process.env.OTP_LIVE_SEND_FORCE;
    delete process.env.LIVE_SEND;
    process.env.ELITE_ENV = 'EMULATOR_PILOT';
  });

  afterEach(() => {
    for (const k of keys) {
      const v = prev[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('otpDeliveryReadiness does not authorize live send without explicit flags', () => {
    const r = otpDeliveryReadiness();
    expect(r.liveSendAuthorizedForOtp).toBe(false);
    expect(r.gates.OTP_LIVE_SEND).toBe(false);
    expect(r.gates.LIVE_SEND).toBe(false);
    expect(r.security.otpValuesLogged).toBe(false);
    expect(resolveEliteEnv()).toBeTruthy();
  });
});
