/**
 * Jest setupFiles entry — runs before any module is imported/required.
 * Sets Firebase emulator environment variables so that firebase-admin
 * connects to the local emulators instead of production.
 *
 * This file is intentionally plain JS (no imports) so there is no
 * risk of module-load ordering issues.
 */
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.GCLOUD_PROJECT = 'szengo-3c533';
process.env.USE_EMULATOR = 'true';
process.env.NODE_ENV = 'test';
// Emulator-only financial shortcuts for unit/integration tests — never set in production.
process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = 'true';
