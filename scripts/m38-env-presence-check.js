/* Presence-only env audit — never prints secret values. */
const fs = require('fs');
const path = require('path');

const keys = [
  'ELITE_ENV',
  'FIREBASE_PROJECT_ID',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'LIVE_SEND',
  'OTP_LIVE_SEND',
  'OTP_LIVE_SEND_FORCE',
  'EMAIL_LIVE_SEND',
  'LIVE_LIVENESS',
  'LIVE_LIVENESS_FORCE',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_NUMBER',
  'TWILIO_MESSAGING_SERVICE_SID',
  'TWILIO_TIMEOUT_MS',
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'RESEND_API_KEY',
  'SENDGRID_API_KEY',
  'EMAIL_API_KEY',
  'EMAIL_SMTP_HOST',
  'SMTP_HOST',
  'EMAIL_SMTP_USER',
  'SMTP_USER',
  'EMAIL_SMTP_PASS',
  'SMTP_PASS',
  'EMAIL_WEBHOOK_URL',
  'EMAIL_WEBHOOK_TOKEN',
  'IDENTITY_LIVENESS_PROVIDER_KEY',
  'FACE_MATCH_PROVIDER_KEY',
  'LIVENESS_API_KEY',
  'LIVENESS_WEBHOOK_URL',
  'IDENTITY_LIVENESS_URL',
  'LIVENESS_WEBHOOK_SECRET',
  'LIVENESS_TIMEOUT_MS',
  'OTP_DEV_EXPOSE',
];

function parseDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v.trim().length > 0;
  }
  return out;
}

const root = path.resolve(__dirname, '..');
const dotenv = parseDotEnv(path.join(root, '.env'));
const dotenvLocal = parseDotEnv(path.join(root, '.env.local'));

const report = {};
for (const k of keys) {
  const pe = process.env[k] != null && String(process.env[k]).trim() !== '';
  const de = !!dotenv[k];
  const dl = !!dotenvLocal[k];
  report[k] = {
    processEnv: pe ? 'SET' : 'unset',
    dotenv: de ? 'SET' : 'unset',
    dotenvLocal: dl ? 'SET' : 'unset',
    effective: pe || de || dl ? 'SET' : 'unset',
  };
}

// Non-secret values that help confirm staging (safe to print if short/non-credential)
const safePrint = ['ELITE_ENV', 'FIREBASE_PROJECT_ID', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'EMAIL_PROVIDER', 'LIVE_SEND', 'OTP_LIVE_SEND', 'LIVE_LIVENESS'];
const safeValues = {};
for (const k of safePrint) {
  const v = process.env[k] || (dotenv[k] ? '(set-in-.env)' : dotenvLocal[k] ? '(set-in-.env.local)' : '');
  if (k === 'EMAIL_PROVIDER' || k === 'ELITE_ENV' || k === 'FIREBASE_PROJECT_ID' || k === 'GCLOUD_PROJECT' || k === 'GOOGLE_CLOUD_PROJECT' || k === 'LIVE_SEND' || k === 'OTP_LIVE_SEND' || k === 'LIVE_LIVENESS') {
    // Read actual non-secret gate/env names from files without printing secrets
    let actual = process.env[k];
    if (!actual) {
      // parse raw for these specific keys only
      for (const file of ['.env', '.env.local']) {
        const p = path.join(root, file);
        if (!fs.existsSync(p)) continue;
        const raw = fs.readFileSync(p, 'utf8');
        const m = raw.match(new RegExp('^\\s*' + k + '\\s*=\\s*(.*)$', 'm'));
        if (m) {
          actual = m[1].trim().replace(/^['"]|['"]$/g, '');
          break;
        }
      }
    }
    safeValues[k] = actual || null;
  }
}

console.log(
  JSON.stringify(
    {
      root,
      dotenvKeyNames: Object.keys(dotenv),
      dotenvLocalKeyNames: Object.keys(dotenvLocal),
      presence: report,
      safeValues,
    },
    null,
    2
  )
);
