import path from 'node:path';
import dotenv from 'dotenv';
import { EXPECTED_LOCAL_EMULATOR_PROJECT_ID } from './config/projectIds';

// Load local env before Firebase Admin init / project ID validation.
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });
dotenv.config(); // optional .env fallback

// An explicit live run must not keep emulator hosts that .env.local always sets.
// Firebase Admin treats any FIRESTORE_EMULATOR_HOST as the emulator, even when
// USE_EMULATOR=false.
if (process.env.USE_EMULATOR === 'false') {
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
}

const PORT = process.env.PORT || 3001;
const HOST = '0.0.0.0';

// Explicit USE_EMULATOR=false wins so LAN/cloud founder runs are not forced onto the pilot emulator suite.
const usingEmulator =
  process.env.USE_EMULATOR === 'false'
    ? false
    : process.env.USE_EMULATOR === 'true' || process.env.NODE_ENV === 'development';

if (usingEmulator && process.env.NODE_ENV === 'production') {
  console.error('[ERROR] NODE_ENV=production with emulator mode enabled. Refusing to start.');
  process.exit(1);
}

if (usingEmulator) {
  process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST =
    process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
  process.env.FIREBASE_PROJECT_ID =
    process.env.FIREBASE_PROJECT_ID || EXPECTED_LOCAL_EMULATOR_PROJECT_ID;

  if (process.env.FIREBASE_PROJECT_ID !== EXPECTED_LOCAL_EMULATOR_PROJECT_ID) {
    console.error(
      `[ERROR] FIREBASE_PROJECT_ID=${process.env.FIREBASE_PROJECT_ID} does not match ` +
        `LOCAL_EMULATOR_PROJECT_ID=${EXPECTED_LOCAL_EMULATOR_PROJECT_ID}. Refusing to start.`
    );
    process.exit(1);
  }

  console.log(
    `Connected to Firebase Emulators for project ${process.env.FIREBASE_PROJECT_ID} ` +
      `(Auth: ${process.env.FIREBASE_AUTH_EMULATOR_HOST}, ` +
      `Firestore: ${process.env.FIRESTORE_EMULATOR_HOST}, ` +
      `Storage: ${process.env.FIREBASE_STORAGE_EMULATOR_HOST})`
  );
}

// Initialize Firebase Admin only after emulator env / project ID are set.
import('./config/firebase')
  .then(() => import('./app'))
  .then(async ({ default: app }) => {
    // Wave 9: fail closed on environment mismatches before accepting traffic.
    const { assertEliteEnvironmentOrThrow } = await import('./platform/eliteEnvironment');
    assertEliteEnvironmentOrThrow();

    app.listen(Number(PORT), HOST, () => {
      console.log(`Elite Go Backend API running on http://${HOST}:${PORT}`);

      // Elite Rides maintenance: release expired seat holds + mark T-2 AT_RISK journeys.
      // PILOT interval — not a production cron scheduler.
      const maintenanceMs = Number(process.env.ELITE_RIDES_MAINTENANCE_MS || 60_000);
      if (maintenanceMs > 0) {
        const tick = async () => {
          try {
            const { runEliteRidesMaintenance } = await import('./services/driverJourneyService');
            const result = await runEliteRidesMaintenance();
            if (result.releasedHolds || result.journeysMarked || result.bookingsMarked) {
              console.log('[Elite Rides maintenance]', result);
            }
          } catch (err: any) {
            console.warn('[Elite Rides maintenance] skipped:', err?.message || err);
          }
        };
        setInterval(() => {
          void tick();
        }, maintenanceMs);
        console.log(`[Elite Rides] maintenance interval ${maintenanceMs}ms (PILOT)`);
      }
    });
  })
  .catch((err) => {
    console.error('[ERROR] Failed to start Elite Go API:', err);
    process.exit(1);
  });
