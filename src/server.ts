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
const postgresMode = String(process.env.ELITE_DATA_BACKEND || '').trim().toLowerCase() === 'postgres';
const usingEmulator =
  postgresMode || process.env.USE_EMULATOR === 'false'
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
  .then(async ({ assertEliteEnvironmentOrThrow }) => {
    assertEliteEnvironmentOrThrow();
    if (postgresMode) {
      const { runMigrations } = await import('./db/migrate');
      const applied = await runMigrations();
      console.log(`[postgres] schema ready${applied.length ? ` (applied ${applied.join(', ')})` : ''}`);
    }
    return import('./config/firebase');
  })
  .then(() => import('./app'))
  .then(async ({ default: app }) => {
    app.listen(Number(PORT), HOST, () => {
      console.log(`Elite Go Backend API running on http://${HOST}:${PORT}`);

      // Spark-safe multi-instance scheduler wrapper using Firestore distributed leases + monitoring.
      // Staging defaults OFF: lease polls alone can exhaust Spark free-tier daily reads/writes and
      // take down Identity/registration. Opt in with STAGING_SCHEDULERS_ENABLED=true.
      const eliteEnv = String(process.env.ELITE_ENV || process.env.EG_ENV || '').trim().toUpperCase();
      const schedulerFlag = String(process.env.STAGING_SCHEDULERS_ENABLED || '').toLowerCase();
      const stagingSchedulersEnabled =
        eliteEnv !== 'STAGING' || schedulerFlag === 'true' || (postgresMode && schedulerFlag !== 'false');
      if (eliteEnv === 'STAGING' && !stagingSchedulersEnabled) {
        console.warn(
          '[schedulers] Disabled on STAGING (set STAGING_SCHEDULERS_ENABLED=true to opt in). Protects Spark Firestore quota for Identity.'
        );
      }

      const scheduleTick = (
        jobName: string,
        intervalMs: number,
        extractCount: (result: any) => number,
        run: () => Promise<any>,
        runAtBootCatchup = false,
        allowOnStaging = false
      ) => {
        if (!(intervalMs > 0)) return;
        if (!stagingSchedulersEnabled && !allowOnStaging) {
          console.log(`[${jobName}] skipped (staging schedulers disabled)`);
          return;
        }
        let inFlight = false;
        const invoke = () => {
          if (inFlight) return;
          inFlight = true;
          import('./platform/firestoreQuotaGuard')
            .then(async ({ isFirestoreQuotaPaused, isFirestoreQuotaError, noteFirestoreQuotaExhausted }) => {
              if (isFirestoreQuotaPaused()) {
                console.warn(`[${jobName}] tick skipped: firestore quota circuit open`);
                return;
              }
              const { runScheduledJobWithLease } = await import('./services/schedulerLeaseService');
              try {
                const result = await runScheduledJobWithLease({
                  jobName,
                  ttlMs: Math.max(30_000, Math.min(600_000, intervalMs * 2)),
                  minIntervalMs: Math.max(1_000, Math.floor(intervalMs * 0.8)),
                  maxRetries: 1,
                  extractCount,
                  run,
                });
                if (result.status === 'FAILED' && isFirestoreQuotaError(result.errorMessage)) {
                  noteFirestoreQuotaExhausted(new Error(String(result.errorMessage)));
                }
              } catch (err: any) {
                if (isFirestoreQuotaError(err)) noteFirestoreQuotaExhausted(err);
                console.warn(`[${jobName}] tick skipped:`, err?.message || err);
              }
            })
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

      const envMs = (name: string, fallback: number): number => {
        const raw = process.env[name];
        if (raw === undefined || raw === '') return fallback;
        const n = Number(raw);
        return Number.isFinite(n) ? n : fallback;
      };

      const maintenanceMs = envMs('ELITE_RIDES_MAINTENANCE_MS', 60_000);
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
        envMs('SCHEDULED_ACTIVATION_TICK_MS', 30_000),
        (r) => Number(r?.activated ?? 0),
        async () => {
          const { activateDueScheduledTrips } = await import('./services/tripLifecycle');
          return activateDueScheduledTrips();
        },
        true
      );

      scheduleTick(
        'pickup-hours-reminders',
        envMs('PICKUP_HOURS_TICK_MS', 300_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { runPickupHoursTick } = await import('./services/pickupHoursService');
          return runPickupHoursTick();
        },
        true
      );

      scheduleTick(
        'scheduled-pickup-reminders',
        envMs('PICKUP_REMINDER_TICK_MS', 60_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { runPickupReminderTick } = await import('./services/pickupReminderService');
          return runPickupReminderTick();
        },
        true
      );

      scheduleTick(
        'vehicle-compliance-monitoring',
        envMs('VEHICLE_COMPLIANCE_TICK_MS', 3_600_000),
        (s) => Number(s?.reminders ?? 0) + Number(s?.blockedOffline ?? 0),
        async () => {
          const { runVehicleComplianceTick } = await import('./services/vehicleComplianceService');
          return runVehicleComplianceTick();
        },
        true
      );

      scheduleTick(
        'document-expiry-alerts',
        envMs('DOCUMENT_EXPIRY_TICK_MS', 3_600_000),
        (s) => Number(s?.reminders ?? 0) + Number(s?.restrictions ?? 0),
        async () => {
          const { runDocumentExpiryTick } = await import('./services/documentExpiryService');
          return runDocumentExpiryTick();
        },
        true
      );

      scheduleTick(
        'elite-play-daily-challenge',
        envMs('DAILY_CHALLENGE_TICK_MS', 900_000),
        (s) => Number(s?.sent ?? 0) + Number(s?.deferredDriving ?? 0) + Number(s?.deferredQuietHours ?? 0),
        async () => {
          const { runDailyChallengeNotificationsTick } = await import('./services/elitePlay/dailyChallengeNotificationService');
          return runDailyChallengeNotificationsTick();
        },
        true
      );

      scheduleTick(
        'deferred-notifications-flush',
        envMs('DEFERRED_NOTIFS_TICK_MS', 300_000),
        (s) => Number(s?.delivered ?? 0),
        async () => {
          const { processDeferredNotificationsTick } = await import('./services/notificationService');
          return processDeferredNotificationsTick();
        }
      );

      scheduleTick(
        'email-outbox-retry',
        envMs('EMAIL_OUTBOX_TICK_MS', 300_000),
        (s) => Number(s?.sent ?? 0),
        async () => {
          const { processEmailOutboxTick } = await import('./services/emailService');
          return processEmailOutboxTick();
        }
      );

      scheduleTick(
        'automated-driver-statements',
        envMs('AUTOMATED_STATEMENTS_TICK_MS', 3_600_000),
        (s) => Number(s?.weeklyGenerated ?? 0) + Number(s?.monthlyGenerated ?? 0),
        async () => {
          const { runAutomatedStatementsTick } = await import('./services/statementService');
          return runAutomatedStatementsTick();
        }
      );

      if (postgresMode) {
        scheduleTick(
          'postgres-retention',
          envMs('POSTGRES_RETENTION_TICK_MS', 6 * 3_600_000),
          (n) => Number(n ?? 0),
          async () => (await import('./db/retention')).runRetentionCleanup(),
          true,
          true
        );
      }

      // Privacy recovery stays on even when other staging schedulers are off.
      // It is hourly and only resumes already-requested account deletions.
      scheduleTick(
        'account-deletion-recovery',
        envMs('ACCOUNT_DELETION_RECOVERY_MS', 3_600_000),
        (s) => Number(s?.recoveredCount ?? 0),
        async () => {
          const { runOrphanedAccountDeletionsRecovery } = await import('./services/accountDeletionRecovery');
          return runOrphanedAccountDeletionsRecovery();
        },
        true,
        true
      );
    });
  })
  .catch((err) => {
    console.error('[ERROR] Failed to start Elite Go API:', err);
    process.exit(1);
  });
