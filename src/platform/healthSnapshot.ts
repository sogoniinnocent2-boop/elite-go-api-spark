import { LIVE_CHARGING_ENABLED } from './liveGates';
import { taxiNotificationProviders } from '../taxi/notify';

function usingEmulator(): boolean {
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST
  );
}

/** Public /health body. No secrets. Does not claim FCM, SMS, email, or payment delivery. */
export function buildHealthPayload(now = new Date()) {
  const emulator = usingEmulator();
  const providers = taxiNotificationProviders();
  return {
    status: 'healthy' as const,
    timestamp: now.toISOString(),
    environment: emulator ? ('EMULATOR_PILOT' as const) : ('NON_EMULATOR' as const),
    projectId: process.env.FIREBASE_PROJECT_ID || null,
    emulators: emulator
      ? {
          auth: process.env.FIREBASE_AUTH_EMULATOR_HOST || null,
          firestore: process.env.FIRESTORE_EMULATOR_HOST || null,
          storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST || null,
        }
      : null,
    payments: 'SANDBOX_ONLY' as const,
    liveChargingEnabled: LIVE_CHARGING_ENABLED,
    notifications: {
      sms: providers.sms,
      push: providers.push,
      email: providers.email,
      deliveryClaimed: providers.deliveryClaimed,
      note: providers.note,
    },
  };
}
