import { LIVE_CHARGING_ENABLED } from './liveGates';
import { paymentProviderReadiness } from './paymentProviderReadiness';
import { taxiNotificationProviders } from '../taxi/notify';
import { buildMapProvidersDocument, mapsUpstreamMode } from '../services/maps/mapProviderConfig';
import { resolveEliteEnv, usingEmulatorHosts } from './eliteEnvironment';
import { resolveCorsAllowlist } from './corsPolicy';

/** Public /health body. No secrets. Does not claim FCM, SMS, email, or payment delivery. */
export function buildHealthPayload(now = new Date()) {
  const emulator = usingEmulatorHosts();
  const eliteEnv = resolveEliteEnv();
  const providers = taxiNotificationProviders();
  return {
    status: 'healthy' as const,
    timestamp: now.toISOString(),
    environment: eliteEnv,
    legacyEnvironmentLabel: emulator ? ('EMULATOR_PILOT' as const) : ('NON_EMULATOR' as const),
    projectId: process.env.FIREBASE_PROJECT_ID || null,
    stagingProjectIdConfigured: !!process.env.STAGING_FIREBASE_PROJECT_ID,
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
    notifications: {
      sms: providers.sms,
      push: providers.push,
      email: providers.email,
      whatsapp: providers.whatsapp,
      deliveryClaimed: providers.deliveryClaimed,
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
