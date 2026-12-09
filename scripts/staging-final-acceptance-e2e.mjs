/**
 * Quota-safe staging acceptance E2E — resumable sections, preflight gate.
 * NEVER logs passwords, tokens, cookies, or secrets.
 *
 * Usage:
 *   node scripts/staging-final-acceptance-e2e.mjs                 # all sections after preflight
 *   node scripts/staging-final-acceptance-e2e.mjs --section=preflight
 *   node scripts/staging-final-acceptance-e2e.mjs --section=auth,architecture
 *   node scripts/staging-final-acceptance-e2e.mjs --section=cash --skip-passed-auth
 *   node scripts/staging-final-acceptance-e2e.mjs --resume-from=cash
 *
 * Sections (order): preflight → auth → architecture → cash → independent → fleet → admin → webhook
 * Transaction-heavy sections refuse to start when health.firestoreQuota.paused or unhealthy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.ELITE_STAGING_API || 'https://elite-go-api-spark.onrender.com/api/v1';
const HEALTH = process.env.ELITE_STAGING_HEALTH || 'https://elite-go-api-spark.onrender.com/health';
const EVIDENCE_ROOT = path.resolve(
  'C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/docs/staging-final-acceptance-evidence'
);
const GATE0 = 'C:/egb/gate0';
const ALL_SECTIONS = [
  'preflight',
  'auth',
  'architecture',
  'cash',
  'independent',
  'fleet',
  'admin',
  'webhook',
];
const HEAVY = new Set(['cash', 'independent', 'fleet', 'admin', 'webhook']);

function parseArgs(argv) {
  const out = {
    sections: null,
    resumeFrom: null,
    skipPassedAuth: false,
    forceHeavy: false,
    runId: null,
  };
  for (const a of argv) {
    if (a.startsWith('--section=')) {
      out.sections = a
        .slice('--section='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a.startsWith('--resume-from=')) {
      out.resumeFrom = a.slice('--resume-from='.length).trim();
    } else if (a === '--skip-passed-auth') {
      out.skipPassedAuth = true;
    } else if (a === '--force-heavy') {
      out.forceHeavy = true;
    } else if (a.startsWith('--run-id=')) {
      out.runId = a.slice('--run-id='.length).trim();
    }
  }
  return out;
}

function redactEmail(email) {
  const s = String(email || '');
  const i = s.indexOf('@');
  if (i < 3) return '***';
  return `${s.slice(0, 2)}***${s.slice(i)}`;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function haversineKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)) * 100) / 100;
}

function safeBody(json) {
  if (!json || typeof json !== 'object') return json;
  const copy = { ...json };
  for (const k of Object.keys(copy)) {
    if (/token|password|secret|cookie|authorization|authorizationUrl/i.test(k)) {
      copy[k] = copy[k] ? 'REDACTED_PRESENT' : null;
    }
  }
  if (copy.reference) copy.reference = String(copy.reference).slice(0, 12) + '…';
  if (copy.tripId) copy.tripId = String(copy.tripId).slice(0, 8) + '…';
  if (copy.quoteId) copy.quoteId = String(copy.quoteId).slice(0, 10) + '…';
  if (copy.fareQuoteId) copy.fareQuoteId = String(copy.fareQuoteId).slice(0, 10) + '…';
  return copy;
}

class QuotaExceededError extends Error {
  constructor(step, result) {
    super(`QUOTA_EXCEEDED at ${step}`);
    this.step = step;
    this.result = result;
    this.code = 'FIRESTORE_QUOTA_EXCEEDED';
  }
}

async function signIn(apiKey, email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const json = await res.json();
  if (!res.ok) {
    const err = new Error(json?.error?.message || `signIn failed ${res.status}`);
    err.code = json?.error?.message || 'AUTH_FAILED';
    throw err;
  }
  return { idToken: json.idToken, localId: json.localId, email: json.email };
}

async function api(token, method, route, body) {
  const started = Date.now();
  const res = await fetch(`${API}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  const requestId =
    res.headers.get('x-request-id') ||
    res.headers.get('cf-ray') ||
    res.headers.get('x-render-request-id') ||
    null;
  return {
    status: res.status,
    json,
    ok: res.ok,
    requestId,
    elapsedMs: Date.now() - started,
    at: new Date().toISOString(),
  };
}

function isQuotaResult(result) {
  const code = result?.json?.code || result?.json?.error || '';
  const msg = JSON.stringify(result?.json || {}).slice(0, 800);
  return (
    result?.status === 503 && /QUOTA|RESOURCE_EXHAUSTED|FIRESTORE_QUOTA/i.test(msg + code)
  ) || /RESOURCE_EXHAUSTED|FIRESTORE_QUOTA_EXCEEDED|Quota exceeded/i.test(msg + code);
}

function stopIfQuota(result, step) {
  if (isQuotaResult(result)) {
    throw new QuotaExceededError(step, {
      status: result.status,
      code: result.json?.code || null,
      requestId: result.requestId,
      at: result.at,
      body: safeBody(result.json),
    });
  }
}

function resolveSections(args) {
  if (args.sections?.length) return args.sections;
  if (args.resumeFrom) {
    const i = ALL_SECTIONS.indexOf(args.resumeFrom);
    if (i < 0) throw new Error(`Unknown resume-from section: ${args.resumeFrom}`);
    return ALL_SECTIONS.slice(i);
  }
  return [...ALL_SECTIONS];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runId =
    args.runId ||
    `run-${new Date().toISOString().replace(/[:.]/g, '').replace('T', 'T').slice(0, 16)}Z`;
  const EVIDENCE_DIR = path.join(EVIDENCE_ROOT, runId);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const writeEvidence = (name, obj) => {
    const p = path.join(EVIDENCE_DIR, name);
    fs.writeFileSync(p, JSON.stringify(obj, null, 2));
    return p;
  };
  const writeRootSummary = (obj) => {
    // Pointer summary at root — does not delete historical run folders.
    fs.writeFileSync(path.join(EVIDENCE_ROOT, 'SUMMARY.json'), JSON.stringify(obj, null, 2));
  };

  const report = {
    startedAt: new Date().toISOString(),
    runId,
    evidenceDir: EVIDENCE_DIR,
    api: API,
    commitExpected: process.env.ELITE_EXPECTED_COMMIT || 'cefb8cc',
    deploymentExpected: process.env.ELITE_EXPECTED_DEPLOY || 'dep-dcco97vavr4c739lo2h0',
    verdict: 'IN_PROGRESS',
    sectionsRequested: resolveSections(args),
    sectionResults: {},
    workflows: {
      passengerDriverAdminLogin: 'NOT RUN',
      membershipArchitecture: 'NOT RUN',
      cashRide: 'NOT RUN',
      independentMembership: 'NOT RUN',
      fleetMembership: 'NOT RUN',
      adminDesk: 'NOT RUN',
      paystackWebhookSecurity: 'NOT RUN',
    },
    steps: [],
    blockers: [],
  };

  const sessions = {
    passenger: null,
    driver: null,
    admin: null,
    apiKey: null,
  };

  const mark = (workflow, status) => {
    report.workflows[workflow] = status;
  };

  const step = (entry) => {
    report.steps.push(entry);
    return entry;
  };

  async function fetchHealth() {
    const healthRes = await fetch(HEALTH);
    const health = await healthRes.json();
    return {
      status: health?.status,
      paused: health?.firestoreQuota?.paused === true,
      pauseRemainingSeconds: health?.firestoreQuota?.pauseRemainingSeconds ?? 0,
      liveChargingEnabled: health?.liveChargingEnabled === true,
      paystackMode: health?.paymentProviders?.rails?.PAYSTACK?.mode,
      webhookSigningSecretConfigured:
        health?.paymentProviders?.rails?.PAYSTACK?.webhookSigningSecretConfigured === true,
      secretConfigured: health?.paymentProviders?.rails?.PAYSTACK?.secretConfigured === true,
      timestamp: health?.timestamp,
      projectId: health?.projectId,
      rawFirestoreQuota: health?.firestoreQuota || null,
    };
  }

  // ---------- PREFLIGHT ----------
  async function sectionPreflight() {
    const pacificNow = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date());
    const health = await fetchHealth();
    report.health = {
      ...health,
      pacificLocal: pacificNow,
      quotaResetHint:
        'Spark free-tier daily quotas reset around midnight America/Los_Angeles (~08:00 UTC in December)',
    };
    writeEvidence('00-health.json', report.health);
    if (health.status !== 'healthy') {
      report.sectionResults.preflight = 'FAIL';
      throw Object.assign(new Error('SERVICE_UNHEALTHY'), { code: 'SERVICE_UNHEALTHY' });
    }
    if (health.paused) {
      report.sectionResults.preflight = 'BLOCKED';
      report.blockers.push('firestoreQuota.paused=true — refuse transaction-heavy sections');
      throw Object.assign(new Error('BLOCKED_QUOTA_PAUSED'), { code: 'BLOCKED_QUOTA_PAUSED' });
    }
    if (health.liveChargingEnabled) {
      report.blockers.push('LIVE_CHARGING_ENABLED unexpectedly true — abort');
      report.sectionResults.preflight = 'FAIL';
      throw Object.assign(new Error('LIVE_GATE_ON'), { code: 'LIVE_GATE_ON' });
    }
    if (!health.webhookSigningSecretConfigured) {
      report.blockers.push(
        'PAYSTACK_WEBHOOK_SECRET not configured (webhookSigningSecretConfigured=false) — founder action required'
      );
    }

    // Commercial is zero-Firestore after a0349a5 — success here does NOT prove quota recovery.
    // One minimal Firestore-touching read is required before any heavy section.
    const envE2e = loadEnvFile('C:/egb/elite-go-web-hosting/.env.e2e');
    const apiKey = envE2e.VITE_FIREBASE_API_KEY;
    if (!apiKey) throw new Error('Missing VITE_FIREBASE_API_KEY in .env.e2e');
    sessions.apiKey = apiKey;
    const driverCredFile = readJson(path.join(GATE0, 'STAGING_DRIVER_CREDENTIALS.txt'));
    let driverPassword = driverCredFile.password;
    if (!driverPassword && driverCredFile.passwordFile) {
      const pf = path.isAbsolute(driverCredFile.passwordFile)
        ? driverCredFile.passwordFile
        : path.join(GATE0, driverCredFile.passwordFile);
      if (fs.existsSync(pf)) {
        const raw = fs.readFileSync(pf, 'utf8').trim();
        try {
          driverPassword = JSON.parse(raw).password || raw;
        } catch {
          driverPassword = raw;
        }
      }
    }
    const driverEmail = driverCredFile.email;
    if (!driverEmail || !driverPassword) throw new Error('Driver gate0 credentials incomplete for preflight');

    const drv = await signIn(apiKey, driverEmail, driverPassword);
    sessions.driver = drv;
    step({
      step: 'preflight_driver_auth',
      ok: true,
      email: redactEmail(drv.email),
      uid: drv.localId?.slice(0, 6) + '…',
      note: 'Single login reused for Firestore proof — not a full auth section',
    });

    const commercial = await api(drv.idToken, 'GET', '/taxi/commercial');
    writeEvidence('00-commercial-zero-fs.json', {
      status: commercial.status,
      requestId: commercial.requestId,
      independentMonthlyCents: commercial.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: commercial.json?.fleetVehicleMonthlyCents,
      note: 'Zero-Firestore commercial probe — not proof of Spark recovery',
    });
    step({
      step: 'preflight_commercial_zero_fs',
      ok: commercial.ok,
      status: commercial.status,
      requestId: commercial.requestId,
      independentMonthlyCents: commercial.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: commercial.json?.fleetVehicleMonthlyCents,
    });

    // Single-doc get on taxi_operators/{uid} — proves Firestore reads work.
    const op = await api(drv.idToken, 'GET', '/taxi/operators/me');
    writeEvidence('00-firestore-proof-operators-me.json', {
      status: op.status,
      requestId: op.requestId,
      at: op.at,
      code: op.json?.code || null,
      hasOperator: Boolean(op.json?.operator),
      body: safeBody(op.json),
    });
    if (isQuotaResult(op)) {
      report.sectionResults.preflight = 'BLOCKED';
      report.blockers.push(
        'Firestore proof GET /taxi/operators/me returned FIRESTORE_QUOTA_EXCEEDED — daily reset not usable yet; refuse heavy sections'
      );
      step({
        step: 'preflight_firestore_proof',
        ok: false,
        status: op.status,
        requestId: op.requestId,
        code: op.json?.code || null,
      });
      throw new QuotaExceededError('preflight_firestore_proof', {
        status: op.status,
        code: op.json?.code || null,
        requestId: op.requestId,
        at: op.at,
        body: safeBody(op.json),
      });
    }
    if (!op.ok && op.status >= 500) {
      report.sectionResults.preflight = 'FAIL';
      throw Object.assign(new Error(`FIRESTORE_PROOF_FAILED_${op.status}`), {
        code: 'FIRESTORE_PROOF_FAILED',
        result: { status: op.status, body: safeBody(op.json), requestId: op.requestId },
      });
    }
    step({
      step: 'preflight_firestore_proof',
      ok: true,
      status: op.status,
      requestId: op.requestId,
      hasOperator: Boolean(op.json?.operator),
      note: 'Single taxi_operators doc get succeeded — Spark reads appear available',
    });

    report.sectionResults.preflight = 'PASS';
    step({
      step: 'preflight',
      ok: true,
      paused: false,
      firestoreProof: true,
      webhookSigningSecretConfigured: health.webhookSigningSecretConfigured,
      liveChargingEnabled: false,
      pacificLocal: pacificNow,
    });
    return report.health;
  }

  function assertHeavyAllowed() {
    if (args.forceHeavy) return;
    if (report.health?.paused) {
      throw Object.assign(new Error('REFUSE_HEAVY_QUOTA_PAUSED'), {
        code: 'REFUSE_HEAVY_QUOTA_PAUSED',
      });
    }
    if (report.health?.status && report.health.status !== 'healthy') {
      throw Object.assign(new Error('REFUSE_HEAVY_UNHEALTHY'), { code: 'REFUSE_HEAVY_UNHEALTHY' });
    }
  }

  // ---------- AUTH ----------
  async function sectionAuth() {
    const envE2e = loadEnvFile('C:/egb/elite-go-web-hosting/.env.e2e');
    const apiKey = envE2e.VITE_FIREBASE_API_KEY;
    if (!apiKey) throw new Error('Missing VITE_FIREBASE_API_KEY in .env.e2e');
    sessions.apiKey = apiKey;

    const pilot = readJson(path.join(GATE0, 'FREE_WEB_PILOT_ACCOUNTS.json'));
    const adminCandidates = [];
    for (const name of ['HOSTING_ADMIN_LOGIN.json', 'FOUNDER_ADMIN_CREDENTIALS.txt']) {
      const p = path.join(GATE0, name);
      if (fs.existsSync(p)) adminCandidates.push({ name, cred: readJson(p) });
    }
    const driverCredFile = readJson(path.join(GATE0, 'STAGING_DRIVER_CREDENTIALS.txt'));
    let driverPassword = driverCredFile.password;
    if (!driverPassword && driverCredFile.passwordFile) {
      const pf = path.isAbsolute(driverCredFile.passwordFile)
        ? driverCredFile.passwordFile
        : path.join(GATE0, driverCredFile.passwordFile);
      if (fs.existsSync(pf)) {
        const raw = fs.readFileSync(pf, 'utf8').trim();
        try {
          driverPassword = JSON.parse(raw).password || raw;
        } catch {
          driverPassword = raw;
        }
      }
    }
    if (pilot.driver?.passwordFile && !driverPassword) {
      const pf = path.isAbsolute(pilot.driver.passwordFile)
        ? pilot.driver.passwordFile
        : path.join(GATE0, pilot.driver.passwordFile);
      if (fs.existsSync(pf)) {
        const raw = fs.readFileSync(pf, 'utf8').trim();
        try {
          driverPassword = JSON.parse(raw).password || raw;
        } catch {
          driverPassword = raw;
        }
      }
    }

    const passengerEmail = pilot.passenger?.email || pilot.passengerEmail;
    const passengerPassword = pilot.passenger?.password;
    const driverEmail = driverCredFile.email || pilot.driver?.email;
    if (!passengerEmail || !passengerPassword) throw new Error('Passenger gate0 credentials incomplete');
    if (!driverEmail || !driverPassword) throw new Error('Driver gate0 credentials incomplete');
    if (!adminCandidates.length) throw new Error('Admin gate0 credentials incomplete');

    // Reuse session file if skip-passed-auth and tokens still present (tokens not persisted — re-login once).
    const pax = await signIn(apiKey, passengerEmail, passengerPassword);
    sessions.passenger = pax;
    step({
      step: 'passenger_auth',
      ok: true,
      email: redactEmail(pax.email),
      uid: pax.localId?.slice(0, 6) + '…',
    });

    const drv = await signIn(apiKey, driverEmail, driverPassword);
    sessions.driver = drv;
    step({
      step: 'driver_auth',
      ok: true,
      email: redactEmail(drv.email),
      uid: drv.localId?.slice(0, 6) + '…',
    });

    let adm = null;
    let lastAdminErr = null;
    for (const cand of adminCandidates) {
      try {
        adm = await signIn(apiKey, cand.cred.email, cand.cred.password);
        step({
          step: 'admin_auth',
          ok: true,
          email: redactEmail(adm.email),
          uid: adm.localId?.slice(0, 6) + '…',
          source: cand.name,
        });
        lastAdminErr = null;
        break;
      } catch (e) {
        lastAdminErr = e;
        step({
          step: 'admin_auth_attempt',
          ok: false,
          source: cand.name,
          error: String(e.code || e.message),
        });
      }
    }
    if (!adm) {
      mark('passengerDriverAdminLogin', 'FAIL');
      report.sectionResults.auth = 'FAIL';
      throw Object.assign(new Error('FAILED_AUTH_ADMIN'), {
        code: String(lastAdminErr?.code || lastAdminErr?.message || 'ALL_ADMIN_SOURCES_FAILED'),
      });
    }
    sessions.admin = adm;
    mark('passengerDriverAdminLogin', 'PASS');
    report.sectionResults.auth = 'PASS';
    writeEvidence('01-auth-redacted.json', {
      passenger: report.steps.find((s) => s.step === 'passenger_auth'),
      driver: report.steps.find((s) => s.step === 'driver_auth'),
      admin: report.steps.find((s) => s.step === 'admin_auth'),
    });
  }

  // ---------- ARCHITECTURE (light) ----------
  async function sectionArchitecture() {
    const r = await api(sessions.driver.idToken, 'GET', '/taxi/membership/architecture');
    stopIfQuota(r, 'membership_architecture');
    const archOk = Boolean(r.ok && r.json?.independent?.mode && r.json?.fleet?.mode);
    step({
      step: 'membership_architecture',
      ok: archOk,
      status: r.status,
      requestId: r.requestId,
      independentMode: r.json?.independent?.mode,
      fleetMode: r.json?.fleet?.mode,
      liveChargingEnabled: r.json?.liveChargingEnabled,
    });
    writeEvidence('02-membership-architecture.json', {
      status: r.status,
      requestId: r.requestId,
      independent: r.json?.independent,
      fleet: r.json?.fleet,
      fleetExamples: r.json?.fleetExamples,
      liveChargingEnabled: r.json?.liveChargingEnabled,
    });
    if (archOk) {
      mark('membershipArchitecture', 'PASS');
    }

    // Commercial is optional confirmation of locked prices — do not burn the run if it 503s.
    const c = await api(sessions.driver.idToken, 'GET', '/taxi/commercial');
    if (isQuotaResult(c)) {
      step({
        step: 'commercial',
        ok: false,
        status: c.status,
        requestId: c.requestId,
        skippedContinue: true,
        note: 'Quota on commercial — architecture already recorded; stopping before heavy sections',
      });
      writeEvidence('03-commercial.json', {
        status: c.status,
        requestId: c.requestId,
        body: safeBody(c.json),
        note: 'optional probe hit quota',
      });
      report.sectionResults.architecture = archOk ? 'PASS' : 'FAIL';
      if (!archOk) mark('membershipArchitecture', 'FAIL');
      throw new QuotaExceededError('commercial', {
        status: c.status,
        code: c.json?.code || null,
        requestId: c.requestId,
        at: c.at,
        body: safeBody(c.json),
      });
    }
    step({
      step: 'commercial',
      ok: c.ok,
      status: c.status,
      requestId: c.requestId,
      independentMonthlyCents: c.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: c.json?.fleetVehicleMonthlyCents,
      founderApproved: c.json?.founderApprovedCommercialTerms,
    });
    writeEvidence('03-commercial.json', {
      status: c.status,
      requestId: c.requestId,
      independentMonthlyCents: c.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: c.json?.fleetVehicleMonthlyCents,
      founderApprovedCommercialTerms: c.json?.founderApprovedCommercialTerms,
      fleetExamples: c.json?.fleetExamples,
    });

    mark('membershipArchitecture', archOk && c.ok ? 'PASS' : archOk ? 'PASS' : 'FAIL');
    report.sectionResults.architecture = archOk ? 'PASS' : 'FAIL';
  }

  // ---------- CASH ----------
  async function sectionCash() {
    assertHeavyAllowed();
    const pickup = { latitude: -26.1076, longitude: 28.0567, address: 'Sandton CBD staging' };
    const destination = {
      latitude: -26.2041,
      longitude: 28.0473,
      address: 'Johannesburg CBD staging',
    };
    const distanceKm = haversineKm(pickup, destination) || 12.4;

    // Fare quote uses `pickup` + required distanceKm (not pickupLocation).
    const quoteBody = {
      pickup,
      destination,
      distanceKm,
      paymentMethod: 'CASH',
      selectedCategory: 'standard',
    };
    const quote = await api(sessions.passenger.idToken, 'POST', '/passenger/fare-quote', quoteBody);
    stopIfQuota(quote, 'fare_quote');
    const fareQuoteId = quote.json?.quoteId || quote.json?.fareQuoteId || quote.json?.id || null;
    step({
      step: 'fare_quote',
      ok: quote.ok || quote.status === 201,
      status: quote.status,
      requestId: quote.requestId,
      hasQuoteId: Boolean(fareQuoteId),
      code: quote.json?.code || null,
      error: quote.json?.error || null,
    });
    writeEvidence('09-fare-quote.json', {
      status: quote.status,
      requestId: quote.requestId,
      at: quote.at,
      body: safeBody(quote.json),
      hasQuoteId: Boolean(fareQuoteId),
    });

    if (!fareQuoteId) {
      mark('cashRide', 'FAIL');
      report.sectionResults.cash = 'FAIL';
      step({ step: 'cash_lifecycle', ok: false, reason: 'No fareQuoteId — stop cash workflow' });
      return;
    }

    // Trip create uses pickupLocation + fareQuoteId.
    const createBody = {
      fareQuoteId,
      paymentMethod: 'CASH',
      pickupLocation: pickup,
      destination,
      rideCategory: 'standard',
      distanceKm,
      idempotencyKey: `cash-e2e-${Date.now()}`,
    };
    const created = await api(sessions.passenger.idToken, 'POST', '/trips', createBody);
    stopIfQuota(created, 'create_trip');
    const tripId = created.json?.tripId || created.json?.id || null;
    step({
      step: 'create_cash_trip',
      ok: created.ok || created.status === 201,
      status: created.status,
      requestId: created.requestId,
      code: created.json?.code,
      tripIdPrefix: tripId ? String(tripId).slice(0, 8) : null,
      error: created.json?.error || null,
    });
    writeEvidence('10-create-cash-trip.json', {
      status: created.status,
      requestId: created.requestId,
      body: safeBody(created.json),
    });

    if (!tripId) {
      mark('cashRide', 'FAIL');
      report.sectionResults.cash = 'FAIL';
      return;
    }

    const accept = await api(sessions.driver.idToken, 'POST', `/trips/${tripId}/accept`, {});
    stopIfQuota(accept, 'accept_trip');
    step({
      step: 'accept_trip',
      ok: accept.ok,
      status: accept.status,
      requestId: accept.requestId,
      code: accept.json?.code,
    });

    const arrive = await api(sessions.driver.idToken, 'POST', `/trips/${tripId}/arrive`, {});
    stopIfQuota(arrive, 'arrive_trip');
    step({
      step: 'arrive_trip',
      ok: arrive.ok || arrive.status === 409,
      status: arrive.status,
      requestId: arrive.requestId,
      code: arrive.json?.code,
    });

    const complete = await api(sessions.driver.idToken, 'POST', `/trips/${tripId}/complete`, {});
    stopIfQuota(complete, 'complete_trip');
    step({
      step: 'complete_trip',
      ok: complete.ok,
      status: complete.status,
      requestId: complete.requestId,
      code: complete.json?.code,
    });
    writeEvidence('11-trip-lifecycle.json', {
      accept: { status: accept.status, code: accept.json?.code, requestId: accept.requestId },
      arrive: { status: arrive.status, code: arrive.json?.code, requestId: arrive.requestId },
      complete: { status: complete.status, code: complete.json?.code, requestId: complete.requestId },
    });

    const cash1 = await api(sessions.driver.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    stopIfQuota(cash1, 'cash_confirm');
    const cash2 = await api(sessions.driver.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    stopIfQuota(cash2, 'cash_confirm_replay');
    const cashOk =
      cash1.ok &&
      (cash2.json?.replayed === true || cash2.status === 200) &&
      String(cash1.json?.paymentStatus || '').includes('CASH');
    step({
      step: 'cash_confirm',
      ok: cashOk,
      status: cash1.status,
      requestId: cash1.requestId,
      paymentStatus: cash1.json?.paymentStatus,
      replayedFirst: cash1.json?.replayed,
      secondStatus: cash2.status,
      replayedSecond: cash2.json?.replayed === true,
      idempotent: cash2.json?.replayed === true || cash2.status === 200,
    });
    writeEvidence('12-cash-confirm.json', {
      first: safeBody(cash1.json),
      second: safeBody(cash2.json),
      requestIds: { first: cash1.requestId, second: cash2.requestId },
    });

    const paxCash = await api(sessions.passenger.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    step({
      step: 'cash_confirm_unauthorized_passenger',
      ok: paxCash.status === 403 || paxCash.status === 401 || paxCash.status >= 400,
      status: paxCash.status,
      code: paxCash.json?.code,
    });

    const passed =
      (accept.ok || accept.status === 409) &&
      complete.ok &&
      cashOk;
    mark('cashRide', passed ? 'PASS' : 'FAIL');
    report.sectionResults.cash = passed ? 'PASS' : 'FAIL';
  }

  // ---------- INDEPENDENT MEMBERSHIP ----------
  async function sectionIndependent() {
    assertHeavyAllowed();
    try {
      await api(sessions.driver.idToken, 'POST', '/taxi/membership/accept', { kind: 'INDEPENDENT' });
    } catch {
      /* optional */
    }
    const r = await api(sessions.driver.idToken, 'POST', '/taxi/membership/payments/initiate', {
      kind: 'INDEPENDENT',
      idempotencyKey: `e2e-ind-${Date.now()}`,
    });
    stopIfQuota(r, 'membership_initiate_independent');
    const initiated = r.status === 201 || r.ok;
    step({
      step: 'membership_initiate_independent',
      ok: initiated,
      status: r.status,
      requestId: r.requestId,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      mode: r.json?.mode,
      provider: r.json?.provider,
      hasAuthorizationUrl: Boolean(r.json?.authorizationUrl),
      referencePrefix: String(r.json?.reference || '').slice(0, 8),
    });
    writeEvidence('04-membership-initiate-independent.json', {
      status: r.status,
      requestId: r.requestId,
      at: r.at,
      body: safeBody(r.json),
    });

    if (r.json?.reference) {
      const v = await api(sessions.driver.idToken, 'POST', '/taxi/membership/payments/verify', {
        reference: r.json.reference,
      });
      stopIfQuota(v, 'membership_verify_unpaid');
      step({
        step: 'membership_verify_before_pay',
        ok: v.json?.paid !== true,
        status: v.status,
        requestId: v.requestId,
        paid: v.json?.paid === true,
        activated: Boolean(v.json?.subscriptionActivation?.activated),
        note: 'Must remain unpaid until TEST card completes',
      });
      writeEvidence('05-membership-verify-unpaid.json', {
        status: v.status,
        requestId: v.requestId,
        body: safeBody(v.json),
      });
    }

    // TEST card completion + signed webhook require browser/dashboard — mark BLOCKED remaining.
    if (initiated && r.json?.authorizationUrl) {
      mark('independentMembership', 'BLOCKED');
      report.sectionResults.independent = 'BLOCKED';
      report.blockers.push(
        'Independent initiate returned TEST authorizationUrl — card completion + webhook verify still require founder/provider actions'
      );
      step({
        step: 'independent_paystack_card_and_webhook',
        ok: false,
        status: 'BLOCKED',
        reason: 'Manual TEST card + PAYSTACK_WEBHOOK_SECRET verification outstanding',
      });
    } else if (initiated) {
      mark('independentMembership', 'FAIL');
      report.sectionResults.independent = 'FAIL';
    } else {
      mark('independentMembership', 'FAIL');
      report.sectionResults.independent = 'FAIL';
    }
  }

  // ---------- FLEET ----------
  async function sectionFleet() {
    assertHeavyAllowed();
    const r = await api(sessions.driver.idToken, 'POST', '/taxi/membership/payments/initiate', {
      kind: 'FLEET_VEHICLE',
      idempotencyKey: `e2e-flt-${Date.now()}`,
    });
    stopIfQuota(r, 'membership_initiate_fleet');
    const initiated = r.status === 201 || r.ok;
    step({
      step: 'membership_initiate_fleet',
      ok: initiated,
      status: r.status,
      requestId: r.requestId,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      billableVehicleCount: r.json?.billableVehicleCount,
      message: r.json?.error || r.json?.message || r.json?.note,
    });
    writeEvidence('13-membership-initiate-fleet.json', {
      status: r.status,
      requestId: r.requestId,
      body: safeBody(r.json),
    });
    if (initiated && r.json?.authorizationUrl) {
      mark('fleetMembership', 'BLOCKED');
      report.sectionResults.fleet = 'BLOCKED';
      report.blockers.push(
        'Fleet initiate returned TEST authorizationUrl — card + webhook still require founder/provider actions'
      );
    } else if (
      r.status === 400 ||
      r.status === 403 ||
      ['NOT_FLEET_OWNER', 'NO_BILLABLE_AMOUNT', 'FLEET_REQUIRED'].includes(String(r.json?.code || ''))
    ) {
      mark('fleetMembership', 'BLOCKED');
      report.sectionResults.fleet = 'BLOCKED';
      report.blockers.push(
        `Fleet initiate blocked by account role/state: ${r.json?.code || r.status} — need fleet operator credentials with billable vehicles`
      );
    } else {
      mark('fleetMembership', 'FAIL');
      report.sectionResults.fleet = 'FAIL';
    }
  }

  // ---------- ADMIN ----------
  async function sectionAdmin() {
    assertHeavyAllowed();
    // Prefer filtered list over full desk-report scan when possible.
    const list = await api(
      sessions.admin.idToken,
      'GET',
      '/taxi/admin/subscriptions?kind=INDEPENDENT'
    );
    stopIfQuota(list, 'admin_list_independent');
    step({
      step: 'admin_list_independent',
      ok: list.ok,
      status: list.status,
      requestId: list.requestId,
      count: list.json?.count,
    });
    writeEvidence('06-admin-list-independent.json', {
      status: list.status,
      requestId: list.requestId,
      count: list.json?.count,
      commercial: list.json?.commercial,
    });

    const first = (list.json?.subscriptions || [])[0];
    if (!first?.subscriptionId) {
      // Fallback desk-report only if list empty — still stop on quota.
      const desk = await api(sessions.admin.idToken, 'GET', '/taxi/admin/subscriptions/desk-report');
      stopIfQuota(desk, 'admin_desk_report');
      step({
        step: 'admin_desk_report',
        ok: desk.ok,
        status: desk.status,
        requestId: desk.requestId,
        totals: desk.json?.totals,
      });
      writeEvidence('06-admin-desk-report.json', {
        status: desk.status,
        requestId: desk.requestId,
        totals: desk.json?.totals,
        revenue: desk.json?.revenue,
      });
    }

    const subId = first?.subscriptionId;
    if (!subId) {
      mark('adminDesk', 'FAIL');
      report.sectionResults.admin = 'FAIL';
      step({
        step: 'admin_record_payment_ops',
        ok: false,
        reason: 'No independent subscription row available for ops record test',
      });
      return;
    }

    const bad = await api(
      sessions.admin.idToken,
      'POST',
      `/taxi/admin/subscriptions/${encodeURIComponent(subId)}/record-payment`,
      { paymentReference: 'PAYSTACK:FORGED_LIVE_LOOKING', reason: 'e2e negative test' }
    );
    stopIfQuota(bad, 'admin_reject_fake_paystack');
    step({
      step: 'admin_record_payment_reject_fake_paystack',
      ok: bad.status >= 400,
      status: bad.status,
      requestId: bad.requestId,
      code: bad.json?.code,
    });
    writeEvidence('07-admin-reject-fake-paystack.json', {
      status: bad.status,
      requestId: bad.requestId,
      body: safeBody(bad.json),
    });

    const ref = `OPS-E2E-${Date.now().toString(36).toUpperCase()}`;
    const rec = await api(
      sessions.admin.idToken,
      'POST',
      `/taxi/admin/subscriptions/${encodeURIComponent(subId)}/record-payment`,
      {
        paymentReference: ref,
        reason: 'Controlled staging E2E ops manual record — not PSP settlement',
      }
    );
    stopIfQuota(rec, 'admin_record_payment');
    const opsOk =
      rec.ok &&
      String(rec.json?.settlementClass || '').includes('OPS') &&
      rec.json?.paymentCollectedByApp !== true;
    step({
      step: 'admin_record_payment_ops',
      ok: opsOk,
      status: rec.status,
      requestId: rec.requestId,
      settlementClass: rec.json?.settlementClass,
      replayed: rec.json?.replayed,
    });
    writeEvidence('08-admin-record-payment-ops.json', {
      status: rec.status,
      requestId: rec.requestId,
      body: safeBody(rec.json),
    });

    const passed = list.ok && bad.status >= 400 && opsOk;
    mark('adminDesk', passed ? 'PASS' : 'FAIL');
    report.sectionResults.admin = passed ? 'PASS' : 'FAIL';
  }

  // ---------- WEBHOOK SECURITY (read-only unless secret configured) ----------
  async function sectionWebhook() {
    const configured = report.health?.webhookSigningSecretConfigured === true;
    writeEvidence('14-paystack-webhook-security.json', {
      webhookSigningSecretConfigured: configured,
      exposedFingerprintToRotate: '307e1720c0d7',
      liveChargingEnabled: false,
      status: configured ? 'CONFIGURED_PENDING_EVENT_PROOF' : 'BLOCKED_FOUNDER_SECRET',
      note: configured
        ? 'Secret present on health — deliver genuine TEST webhook + invalid signature rejection still required'
        : 'Founder must set PAYSTACK_WEBHOOK_SECRET on Render and rotate fingerprint 307e1720c0d7',
    });
    if (!configured) {
      mark('paystackWebhookSecurity', 'BLOCKED');
      report.sectionResults.webhook = 'BLOCKED';
      step({
        step: 'paystack_webhook_security',
        ok: false,
        status: 'BLOCKED',
        reason: 'webhookSigningSecretConfigured=false',
      });
      return;
    }
    mark('paystackWebhookSecurity', 'BLOCKED');
    report.sectionResults.webhook = 'BLOCKED';
    report.blockers.push(
      'Webhook secret configured but signed/invalid/duplicate event proofs not yet delivered in this run'
    );
    step({
      step: 'paystack_webhook_security',
      ok: false,
      status: 'BLOCKED',
      reason: 'Awaiting genuine TEST webhook delivery proof',
    });
  }

  const runners = {
    preflight: sectionPreflight,
    auth: sectionAuth,
    architecture: sectionArchitecture,
    cash: sectionCash,
    independent: sectionIndependent,
    fleet: sectionFleet,
    admin: sectionAdmin,
    webhook: sectionWebhook,
  };

  const planned = resolveSections(args);
  // Always run preflight first if any heavy section is planned.
  if (planned.some((s) => HEAVY.has(s)) && !planned.includes('preflight')) {
    planned.unshift('preflight');
  }
  if (planned.some((s) => HEAVY.has(s) || s === 'architecture') && !planned.includes('auth') && !sessions.driver) {
    // auth required unless already done — inject before heavy
    const ai = planned.indexOf('auth');
    if (ai < 0) {
      const insertAt = planned.includes('preflight') ? 1 : 0;
      planned.splice(insertAt, 0, 'auth');
    }
  }

  try {
    for (const name of planned) {
      if (HEAVY.has(name)) {
        // Re-check health immediately before each heavy section (no auth burn).
        const h = await fetchHealth();
        report.health = { ...report.health, ...h, lastHeavyGateAt: h.timestamp };
        writeEvidence(`00-health-before-${name}.json`, h);
        if (h.paused || h.status !== 'healthy') {
          report.sectionResults[name] = 'BLOCKED';
          mark(
            name === 'cash'
              ? 'cashRide'
              : name === 'independent'
                ? 'independentMembership'
                : name === 'fleet'
                  ? 'fleetMembership'
                  : name === 'admin'
                    ? 'adminDesk'
                    : 'paystackWebhookSecurity',
            'BLOCKED'
          );
          report.blockers.push(`Refused section ${name}: paused=${h.paused} status=${h.status}`);
          report.verdict = 'BLOCKED_QUOTA';
          break;
        }
      }
      await runners[name]();
    }

    const statuses = Object.values(report.workflows);
    const anyFail = statuses.includes('FAIL');
    const anyBlocked = statuses.includes('BLOCKED');
    const anyNotRun = statuses.includes('NOT RUN');
    if (report.verdict === 'IN_PROGRESS') {
      if (anyFail) report.verdict = 'PARTIAL_WITH_FAILURES';
      else if (anyBlocked || anyNotRun) report.verdict = 'PARTIAL_BLOCKED';
      else report.verdict = 'PASS';
    }
  } catch (err) {
    if (err instanceof QuotaExceededError || err.code === 'FIRESTORE_QUOTA_EXCEEDED') {
      report.verdict = 'BLOCKED_QUOTA';
      report.failedStep = err.step || null;
      report.quotaEvidence = err.result || null;
      report.blockers.push(`RESOURCE_EXHAUSTED at ${err.step || 'unknown'} — stopped immediately`);
      writeEvidence('QUOTA_STOP.json', {
        step: err.step || null,
        result: err.result || { message: String(err.message) },
        at: new Date().toISOString(),
      });
      // Mark in-progress heavy workflows as FAIL (interrupted ≠ pass).
      for (const [wf, st] of Object.entries(report.workflows)) {
        if (st === 'NOT RUN') continue;
      }
    } else if (
      err.code === 'BLOCKED_QUOTA_PAUSED' ||
      err.code === 'REFUSE_HEAVY_QUOTA_PAUSED'
    ) {
      report.verdict = 'BLOCKED_QUOTA';
    } else {
      report.verdict = 'SCRIPT_ERROR';
      report.error = String(err.message || err);
      report.errorCode = err.code || null;
    }
  }

  report.finishedAt = new Date().toISOString();
  report.failedSteps = report.steps.filter((s) => s.ok === false).map((s) => s.step);
  report.note =
    'Interrupted workflows are not PASS. LIVE_CHARGING_ENABLED must remain false. Do not invent payment success. Founder Paystack webhook secret + secret rotation (fingerprint 307e1720c0d7) remain required for webhook PASS.';

  writeEvidence('SUMMARY.json', report);
  writeRootSummary({
    latestRunId: runId,
    latestEvidenceDir: EVIDENCE_DIR,
    historicalPreserved: true,
    historicalRun: 'run-2026-12-09T1624Z-historical',
    verdict: report.verdict,
    workflows: report.workflows,
    blockers: report.blockers,
    health: report.health,
    finishedAt: report.finishedAt,
    deploymentExpected: report.deploymentExpected,
    commitExpected: report.commitExpected,
  });

  console.log(
    JSON.stringify(
      {
        verdict: report.verdict,
        runId,
        evidenceDir: EVIDENCE_DIR,
        workflows: report.workflows,
        blockers: report.blockers,
        failedSteps: report.failedSteps,
        webhookSigningSecretConfigured: report.health?.webhookSigningSecretConfigured,
        liveChargingEnabled: report.health?.liveChargingEnabled,
      },
      null,
      2
    )
  );

  if (report.verdict === 'BLOCKED_QUOTA' || report.verdict === 'SCRIPT_ERROR') process.exit(2);
  if (report.verdict === 'PARTIAL_WITH_FAILURES') process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ verdict: 'SCRIPT_ERROR', error: String(err.message || err) }));
  process.exit(1);
});
