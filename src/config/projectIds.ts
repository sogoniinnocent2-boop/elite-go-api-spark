/**
 * Local emulator suite uses project ID szengo-3c533 (same ID string as the legacy cloud project).
 * Emulator vs cloud is selected by emulator host env vars, not by inventing a demo project ID.
 *
 * Intended cloud staging (owner-provisioned): elitego-staging.
 * Legacy cloud / historical release config: szengo-3c533 — treat as NON-staging.
 * Never use demo-elite-go for Elite Go local Admin/API/Android consistency.
 */
export const EXPECTED_LOCAL_EMULATOR_PROJECT_ID = 'szengo-3c533';
/**
 * Legacy cloud/emulator ID historically treated as production.
 * This is NOT a founder-confirmed production lock. PRODUCTION boot requires
 * FOUNDER_PRODUCTION_FIREBASE_PROJECT_ID named by the founder.
 */
export const PRODUCTION_FIREBASE_PROJECT_ID = 'szengo-3c533';
/** Owner-intended Firebase staging project. Do not invent alternate IDs. */
export const EXPECTED_STAGING_FIREBASE_PROJECT_ID = 'elitego-staging';
export const EXPECTED_STAGING_ANDROID_APP_ID = '1:340087671999:android:cd173e5a606be813d34a0a';
export const EXPECTED_STAGING_PROJECT_NUMBER = '340087671999';
