/**
 * Jest setupFiles entry — runs before any module is imported/required.
 * Sets Firebase emulator environment variables so that firebase-admin
 * connects to the local emulators instead of production.
 *
 * This file is intentionally plain JS (no imports) so there is no
 * risk of module-load ordering issues.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'szengo-3c533';
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'szengo-3c533';
process.env.USE_EMULATOR = 'true';

function assertLoopback(name: string, value: string | undefined) {
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(String(value || ''))) {
    throw new Error(
      `[jest setup] ${name}='${value || ''}' is not a loopback emulator host. Refusing to run tests against a live Firebase project.`
    );
  }
}
assertLoopback('FIRESTORE_EMULATOR_HOST', process.env.FIRESTORE_EMULATOR_HOST);
assertLoopback('FIREBASE_AUTH_EMULATOR_HOST', process.env.FIREBASE_AUTH_EMULATOR_HOST);
assertLoopback('FIREBASE_STORAGE_EMULATOR_HOST', process.env.FIREBASE_STORAGE_EMULATOR_HOST);
process.env.NODE_ENV = 'test';
// Emulator-only financial shortcuts for unit/integration tests — never set in production.
process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = 'true';
// Background welcome emails would outlive individual tests; tests/welcomeEmail.test.ts covers them directly.
process.env.WELCOME_EMAIL_ON_IDENTITY = 'false';
// Fare quotes must not depend on the live public router in automated tests.
process.env.PRICING_SERVER_ROUTING = 'false';
