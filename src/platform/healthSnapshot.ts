import { LIVE_CHARGING_ENABLED } from './liveGates';
import { isPostgresBackend } from '../db/backendMode';
import { paymentProviderReadiness } from './paymentProviderReadiness';
import { taxiNotificationProviders } from '../taxi/notify';
import { buildMapProvidersDocument, mapsUpstreamMode } from '../services/maps/mapProviderConfig';
import { resolveEliteEnv, usingEmulatorHosts } from './eliteEnvironment';
import { resolveCorsAllowlist } from './corsPolicy';
import {
  EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
  EXPECTED_STAGING_ANDROID_APP_ID,
  EXPECTED_STAGING_FIREBASE_PROJECT_ID,
  EXPECTED_STAGING_PROJECT_NUMBER,
  PRODUCTION_FIREBASE_PROJECT_ID,
} from '../config/projectIds';
import { identityVerificationMode } from '../services/livenessProvider';
import { liveSendAuthorized } from '../taxi/deliveryProviders';
import { emailVerificationRequired } from '../services/emailVerificationPolicy';
import {
  firestoreQuotaPauseRemainingMs,
  isFirestoreQuotaPaused,
} from './firestoreQuotaGuard';

/** Public /health body. No secrets. Does not claim FCM, SMS, email, or payment delivery. */
export function buildHealthPayload(now = new Date()) {
  const emulator = usingEmulatorHosts();
  const eliteEnv = resolveEliteEnv();
  const providers = taxiNotificationProviders();
  const identityMode = identityVerificationMode();
  const postgres = isPostgresBackend();
  return {
    status: 'healthy' as const,
    dataBackend: postgres ? ('POSTGRESQL' as const) : ('FIREBASE' as const),
    timestamp: now.toISOString(),
    environment: eliteEnv,
    legacyEnvironmentLabel: emulator ? ('EMULATOR_PILOT' as const) : ('NON_EMULATOR' as const),
    projectId: postgres ? null : process.env.FIREBASE_PROJECT_ID || null,
    stagingProjectIdConfigured: !postgres && !!process.env.STAGING_FIREBASE_PROJECT_ID,
    projectExpectations: postgres ? null : {
      emulatorProjectId: EXPECTED_LOCAL_EMULATOR_PROJECT_ID,
      stagingProjectId: EXPECTED_STAGING_FIREBASE_PROJECT_ID,
      stagingProjectNumber: EXPECTED_STAGING_PROJECT_NUMBER,
      stagingAndroidAppId: EXPECTED_STAGING_ANDROID_APP_ID,
      legacyCloudProjectId: PRODUCTION_FIREBASE_PROJECT_ID,
      note: 'Emulator pilots use szengo-3c533 + emulator hosts. Staging cloud uses elitego-staging. Do not confuse Firebase Console "Production" Auth label with Elite Go production customers.',
    },
    authenticationArchitecture: {
      accountIdentity: postgres
        ? 'Elite Go API email/password with Argon2id and rotating refresh sessions in PostgreSQL.'
        : 'Firebase Auth email/password (Android + Admin). Google Sign-In may be enabled in Console but is not required for Driver OTP.',
      driverStepUpOtp: 'Custom Elite Go API OTP (hashed at rest). SMS via Twilio only when SMS_LIVE_SEND is authorized; email via EMAIL_PROVIDER when live email gate authorized.',
      firebasePhoneAuthInApp: false,
      firebasePhoneAuthConsoleMayBeEnabled: !postgres,
      note: postgres
        ? 'Sign-in and driver step-up codes are issued and verified by the Elite Go API.'
        : 'Firebase Phone Auth SMS quota (Spark 10/day) does not power Driver OTP. Do not run Firebase Phone OTP and Twilio Driver OTP as competing sign-in paths.',
      otpLiveSendAuthorized: liveSendAuthorized('OTP'),
    },
    identityVerification: identityMode,
    emulators: emulator
      ? {
          auth: process.env.FIREBASE_AUTH_EMULATOR_HOST || null,
          firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
          storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || null,
        }
      : null,
    cors: {
      allowlistCount: resolveCorsAllowlist().length,
      note: 'Origins are not listed in health to reduce reconnaissance surface.',
    },
    payments: 'SANDBOX_ONLY' as const,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    paymentProviders: paymentProviderReadiness(),
    firestoreQuota: postgres ? null : {
      paused: isFirestoreQuotaPaused(now.getTime()),
      pauseRemainingSeconds: Math.ceil(firestoreQuotaPauseRemainingMs(now.getTime()) / 1000),
      resetHint: 'Spark free-tier daily quotas typically reset around midnight America/Los_Angeles',
      note: 'When paused, authenticated finance routes may return 503 FIRESTORE_QUOTA_EXCEEDED with paid=false. Never treat as payment success.',
    },
    notifications: {
      sms: providers.sms,
      push: providers.push,
      email: providers.email,
      whatsapp: providers.whatsapp,
      deliveryClaimed: providers.deliveryClaimed,
      emailVerificationRequired: emailVerificationRequired(),
      note: providers.note,
    },
    maps: (() => {
      const doc = buildMapProvidersDocument();
      return {
        mode: mapsUpstreamMode(),
        phase: doc.phase,
        paidProvidersActivated: doc.paidProvidersActivated,
        mapLibreStatus: doc.renderer.mapLibreStatus,
        placesEnabled: !!doc.places?.enabled,
        note: doc.geocode.note,
      };
    })(),
  };
}
