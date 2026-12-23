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

// Fail closed on environment mismatches before Firebase Admin initialises or traffic is accepted.
import('./platform/eliteEnvironment')
  .then(({ assertEliteEnvironmentOrThrow }) => {
    assertEliteEnvironmentOrThrow();
    return import('./config/firebase');
  })
  .then(() => import('./app'))
  .then(async ({ default: app }) => {
    app.listen(Number(PORT), HOST, () => {
      console.log(`Elite Go Backend API running on http://${HOST}:${PORT}`);

      // Spark-safe multi-instance scheduler wrapper using Firestore distributed leases + monitoring.
      const scheduleTick = (
        jobName: string,
        intervalMs: number,
        extractCount: (result: any) => number,
        run: () => Promise<any>,
        runAtBootCatchup = false
      ) => {
        if (!(intervalMs > 0)) return;
        let inFlight = false;
        const invoke = () => {
          if (inFlight) return;
          inFlight = true;
          import('./services/schedulerLeaseService')
            .then(({ runScheduledJobWithLease }) =>
              runScheduledJobWithLease({
                jobName,
                ttlMs: Math.max(30_000, Math.min(600_000, intervalMs * 2)),
                minIntervalMs: Math.max(1_000, Math.floor(intervalMs * 0.8)),
                maxRetries: 1,
                extractCount,
                run,
              })
            )
            .catch((err: any) => console.warn(`[${jobName}] tick skipped:`, err?.message || err))
            .finally(() => {
              inFlight = false;
            });
        };
        setInterval(invoke, intervalMs);
        if (runAtBootCatchup) {
          setTimeout(invoke, 5_000);
        }
        console.log(`[${jobName}] interval ${intervalMs}ms (distributed lease)`);
      };

      const maintenanceMs = Number(process.env.ELITE_RIDES_MAINTENANCE_MS || 60_000);
      scheduleTick(
        'elite-rides-maintenance',
        maintenanceMs,
        (r) => Number(r?.releasedHolds ?? 0) + Number(r?.journeysMarked ?? 0) + Number(r?.bookingsMarked ?? 0),
        async () => {
          const { runEliteRidesMaintenance } = await import('./services/driverJourneyService');
          return runEliteRidesMaintenance();
        },
        true
      );

      scheduleTick(
        'scheduled-trip-activation',
        Number(process.env.SCHEDULED_ACTIVATION_TICK_MS || 30_000),
        (r) => Number(r?.activated ?? 0),
        async () => {
          const { activateDueScheduledTrips } = await import('./services/tripLifecycle');
          return activateDueScheduledTrips();
        },
        true
      );

      scheduleTick(
        'pickup-hours-reminders',
        Number(process.env.PICKUP_HOURS_TICK_MS || 300_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { runPickupHoursTick } = await import('./services/pickupHoursService');
          return runPickupHoursTick();
        },
        true
      );

      scheduleTick(
        'scheduled-pickup-reminders',
        Number(process.env.PICKUP_REMINDER_TICK_MS || 60_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { runPickupReminderTick } = await import('./services/pickupReminderService');
          return runPickupReminderTick();
        },
        true
      );

      scheduleTick(
        'vehicle-compliance-monitoring',
        Number(process.env.VEHICLE_COMPLIANCE_TICK_MS || 3_600_000),
        (s) => Number(s?.reminders ?? 0) + Number(s?.blockedOffline ?? 0),
        async () => {
          const { runVehicleComplianceTick } = await import('./services/vehicleComplianceService');
          return runVehicleComplianceTick();
        },
        true
      );

      scheduleTick(
        'document-expiry-alerts',
        Number(process.env.DOCUMENT_EXPIRY_TICK_MS || 3_600_000),
        (s) => Number(s?.reminders ?? 0) + Number(s?.restrictions ?? 0),
        async () => {
          const { runDocumentExpiryTick } = await import('./services/documentExpiryService');
          return runDocumentExpiryTick();
        },
        true
      );

      scheduleTick(
        'elite-play-daily-challenge',
        Number(process.env.DAILY_CHALLENGE_TICK_MS || 900_000),
        (s) => Number(s?.sent ?? 0) + Number(s?.deferredDriving ?? 0) + Number(s?.deferredQuietHours ?? 0),
        async () => {
          const { runDailyChallengeNotificationsTick } = await import('./services/elitePlay/dailyChallengeNotificationService');
          return runDailyChallengeNotificationsTick();
        },
        true
      );

      scheduleTick(
        'deferred-notifications-flush',
        Number(process.env.DEFERRED_NOTIFS_TICK_MS || 300_000),
        (s) => Number(s?.delivered ?? 0),
        async () => {
          const { processDeferredNotificationsTick } = await import('./services/notificationService');
          return processDeferredNotificationsTick();
        }
      );

      scheduleTick(
        'email-outbox-retry',
        Number(process.env.EMAIL_OUTBOX_TICK_MS || 300_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { processEmailOutboxTick } = await import('./services/emailService');
          return processEmailOutboxTick();
        }
      );

      scheduleTick(
        'automated-driver-statements',
        Number(process.env.AUTOMATED_STATEMENTS_TICK_MS || 3_600_000),
        (s) => Number(s?.weeklyGenerated ?? 0) + Number(s?.monthlyGenerated ?? 0),
        async () => {
          const { runAutomatedStatementsTick } = await import('./services/statementService');
          return runAutomatedStatementsTick();
        }
      );
    });
  })
  .catch((err) => {
    console.error('[ERROR] Failed to start Elite Go API:', err);
    process.exit(1);
  });
