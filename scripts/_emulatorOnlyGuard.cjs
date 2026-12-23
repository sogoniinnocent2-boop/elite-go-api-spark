/**
 * Mission 9: probe scripts must not silently hit production/staging.
 * Require an explicit local/emulator target. Public Firebase web API keys are
 * client identifiers (not private secrets) but must still come from env for probes.
 */
function assertEmulatorOnlyProbe(opts = {}) {
  const api = String(opts.api || process.env.API || '').trim();
  const allow = String(process.env.EG_ALLOW_NON_EMULATOR_PROBE || '').toLowerCase() === 'true';
  if (allow) {
    console.warn('[probe-guard] EG_ALLOW_NON_EMULATOR_PROBE=true — non-emulator target allowed by explicit override');
    return;
  }
  const localApi =
    !api ||
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(api) ||
    api.includes('127.0.0.1') ||
    api.includes('localhost');
  const fsHost = process.env.FIRESTORE_EMULATOR_HOST || '';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
  if (!localApi) {
    console.error(
      '[probe-guard] Refusing to run: API is not a local emulator URL.\n' +
        `  API=${api || '(empty)'}\n` +
        '  Set API=http://127.0.0.1:3001/api/v1 and FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST,\n' +
        '  or set EG_ALLOW_NON_EMULATOR_PROBE=true only with owner approval.'
    );
    process.exit(2);
  }
  if (!fsHost && !authHost && opts.requireEmulatorEnv !== false) {
    console.error(
      '[probe-guard] Refusing to run: FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST are unset.\n' +
        '  Point them at the local emulators (e.g. 127.0.0.1:8080 and 127.0.0.1:9099).'
    );
    process.exit(2);
  }
}

function requireWebApiKeyFromEnv() {
  const key = process.env.FIREBASE_WEB_API_KEY || process.env.VITE_FIREBASE_API_KEY || '';
  if (!key) {
    console.error(
      '[probe-guard] Set FIREBASE_WEB_API_KEY (public Firebase web client key for the LOCAL project). Hard-coded defaults were removed in Mission 9.'
    );
    process.exit(2);
  }
  return key;
}

function emulatorAuthSignInUrl(key) {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  return `http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(key)}`;
}

module.exports = { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv, emulatorAuthSignInUrl };
