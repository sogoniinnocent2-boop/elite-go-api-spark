import {
  EXPECTED_STAGING_ANDROID_APP_ID,
  EXPECTED_STAGING_FIREBASE_PROJECT_ID,
  EXPECTED_STAGING_PROJECT_NUMBER,
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
} from '../src/config/projectIds';
import { validateEliteEnvironment } from '../src/platform/eliteEnvironment';
import { identityVerificationMode } from '../src/services/livenessProvider';
import { buildHealthPayload } from '../src/platform/healthSnapshot';
import { STAGING_OTP_SMS_E164 } from '../src/services/otpStagingDestinations';

describe('M39 staging project identity',
  () => {
    it('records owner-intended staging constants',
      () => {
        expect(EXPECTED_STAGING_FIREBASE_PROJECT_ID).toBe('elitego-staging');
        expect(EXPECTED_STAGING_PROJECT_NUMBER).toBe('340087671999');
        expect(EXPECTED_STAGING_ANDROID_APP_ID).toBe(
          '1:340087671999:android:cd173e5a606be813d34a0a'
        );
        expect(EXPECTED_LOCAL_EMULATOR_PROJECT_ID).toBe('szengo-3c533');
        expect(PRODUCTION_FIREBASE_PROJECT_ID).toBe('szengo-3c533');
        expect(EXPECTED_STAGING_FIREBASE_PROJECT_ID).not.toBe(PRODUCTION_FIREBASE_PROJECT_ID);
      });

    it('preserves M38 owner-approved SMS E.164 without alteration',
      () => {
        expect(STAGING_OTP_SMS_E164).toBe('+27663778578');
      });

    it('defaults identity mode to ADMIN_REVIEW_ONLY when live liveness off',
      () => {
        delete process.env.LIVE_LIVENESS;
        const m = identityVerificationMode();
        expect(m.mode).toBe('ADMIN_REVIEW_ONLY');
        expect(m.liveAuthorized).toBe(false);
      });

    it('health payload exposes project expectations without secrets',
      () => {
        const h = buildHealthPayload();
        expect(h.projectExpectations.stagingProjectId).toBe('elitego-staging');
        expect(h.authenticationArchitecture.firebasePhoneAuthInApp).toBe(false);
        expect(h.identityVerification.mode).toBe('ADMIN_REVIEW_ONLY');
        const json = JSON.stringify(h);
        expect(json).not.toMatch(/TWILIO_AUTH_TOKEN|BEGIN PRIVATE|sk_live/);
      });

    it('refuses STAGING boot when project is szengo-3c533',
      () => {
        const r = validateEliteEnvironment({
          ELITE_ENV: 'STAGING',
          FIREBASE_PROJECT_ID: 'szengo-3c533',
          STAGING_FIREBASE_PROJECT_ID: 'szengo-3c533',
          CORS_ALLOWED_ORIGINS: 'https://elitego-staging.web.app',
        } as any);
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toMatch(/elitego-staging|szengo-3c533/i);
      });

    it('accepts STAGING when pointed at elitego-staging without emulators',
      () => {
        const r = validateEliteEnvironment({
          ELITE_ENV: 'STAGING',
          FIREBASE_PROJECT_ID: 'elitego-staging',
          STAGING_FIREBASE_PROJECT_ID: 'elitego-staging',
          CORS_ALLOWED_ORIGINS: 'https://elitego-staging.web.app',
        } as any);
        expect(r.ok).toBe(true);
      });
  });
