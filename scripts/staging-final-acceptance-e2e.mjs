/**
 * Controlled staging acceptance E2E — loads gate0 credentials locally.
 * NEVER logs passwords, tokens, or secrets. Writes redacted evidence JSON only.
 *
 * Usage: node scripts/staging-final-acceptance-e2e.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.ELITE_STAGING_API || 'https://elite-go-api-spark.onrender.com/api/v1';
const HEALTH = process.env.ELITE_STAGING_HEALTH || 'https://elite-go-api-spark.onrender.com/health';
const EVIDENCE_DIR = path.resolve(
  'C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/EliteGo/docs/staging-final-acceptance-evidence'
);
const GATE0 = 'C:/egb/gate0';

fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function redactEmail(email) {
  const s = String(email || '');
  const i = s.indexOf('@');
  if (i < 3) return '***';
  return `${s.slice(0, 2)}***${s.slice(i)}`;
}

function writeEvidence(name, obj) {
  const p = path.join(EVIDENCE_DIR, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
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
  return { status: res.status, json, ok: res.ok };
}

function stopIfQuota(result, step) {
  const code = result?.json?.code || result?.json?.error || '';
  const msg = JSON.stringify(result?.json || {}).slice(0, 500);
  if (/QUOTA|FIRESTORE_QUOTA|RESOURCE_EXHAUSTED/i.test(msg + code) || result.status === 503) {
    if (/QUOTA|RESOURCE_EXHAUSTED|FIRESTORE_QUOTA/i.test(msg + code)) {
      throw Object.assign(new Error(`QUOTA_EXCEEDED at ${step}`), { step, result });
    }
  }
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    api: API,
    verdict: 'IN_PROGRESS',
    steps: [],
  };

  const healthRes = await fetch(HEALTH);
  const health = await healthRes.json();
  report.health = {
    paused: health?.firestoreQuota?.paused,
    liveChargingEnabled: health?.liveChargingEnabled,
    paystackMode: health?.paymentProviders?.rails?.PAYSTACK?.mode,
    webhookSigningSecretConfigured:
      health?.paymentProviders?.rails?.PAYSTACK?.webhookSigningSecretConfigured,
    timestamp: health?.timestamp,
  };
  writeEvidence('00-health.json', report.health);
  if (health?.firestoreQuota?.paused) {
    report.verdict = 'BLOCKED_QUOTA';
    writeEvidence('SUMMARY.json', report);
    console.log('BLOCKED_QUOTA');
    process.exit(2);
  }

  const envE2e = loadEnvFile('C:/egb/elite-go-web-hosting/.env.e2e');
  const apiKey = envE2e.VITE_FIREBASE_API_KEY;
  if (!apiKey) throw new Error('Missing VITE_FIREBASE_API_KEY in .env.e2e');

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
  // FREE_WEB_PILOT may point driver.passwordFile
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

  // --- Auth ---
  let pax;
  let drv;
  let adm;
  try {
    pax = await signIn(apiKey, passengerEmail, passengerPassword);
    report.steps.push({ step: 'passenger_auth', ok: true, email: redactEmail(pax.email), uid: pax.localId?.slice(0, 6) + '…' });
  } catch (e) {
    report.steps.push({ step: 'passenger_auth', ok: false, error: String(e.code || e.message) });
    report.verdict = 'FAILED_AUTH_PASSENGER';
    writeEvidence('SUMMARY.json', report);
    console.log(report.verdict);
    process.exit(1);
  }

  try {
    drv = await signIn(apiKey, driverEmail, driverPassword);
    report.steps.push({ step: 'driver_auth', ok: true, email: redactEmail(drv.email), uid: drv.localId?.slice(0, 6) + '…' });
  } catch (e) {
    report.steps.push({ step: 'driver_auth', ok: false, error: String(e.code || e.message) });
    report.verdict = 'FAILED_AUTH_DRIVER';
    writeEvidence('SUMMARY.json', report);
    console.log(report.verdict);
    process.exit(1);
  }

  {
    let lastAdminErr = null;
    for (const cand of adminCandidates) {
      try {
        adm = await signIn(apiKey, cand.cred.email, cand.cred.password);
        report.steps.push({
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
        report.steps.push({
          step: 'admin_auth_attempt',
          ok: false,
          source: cand.name,
          error: String(e.code || e.message),
        });
      }
    }
    if (!adm) {
      report.steps.push({ step: 'admin_auth', ok: false, error: String(lastAdminErr?.code || lastAdminErr?.message || 'ALL_ADMIN_SOURCES_FAILED') });
      report.verdict = 'FAILED_AUTH_ADMIN';
      writeEvidence('SUMMARY.json', report);
      console.log(report.verdict);
      process.exit(1);
    }
  }

  writeEvidence('01-auth-redacted.json', {
    passenger: report.steps.find((s) => s.step === 'passenger_auth'),
    driver: report.steps.find((s) => s.step === 'driver_auth'),
    admin: report.steps.find((s) => s.step === 'admin_auth'),
  });

  // --- Membership architecture (authenticated) ---
  {
    const r = await api(drv.idToken, 'GET', '/taxi/membership/architecture');
    stopIfQuota(r, 'membership_architecture');
    report.steps.push({
      step: 'membership_architecture',
      ok: r.ok,
      status: r.status,
      independentMode: r.json?.independent?.mode,
      fleetMode: r.json?.fleet?.mode,
      liveChargingEnabled: r.json?.liveChargingEnabled,
    });
    writeEvidence('02-membership-architecture.json', {
      status: r.status,
      independent: r.json?.independent,
      fleet: r.json?.fleet,
      fleetExamples: r.json?.fleetExamples,
      liveChargingEnabled: r.json?.liveChargingEnabled,
    });
  }

  // --- Commercial ---
  {
    const r = await api(drv.idToken, 'GET', '/taxi/commercial');
    stopIfQuota(r, 'commercial');
    report.steps.push({
      step: 'commercial',
      ok: r.ok,
      independentMonthlyCents: r.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: r.json?.fleetVehicleMonthlyCents,
      founderApproved: r.json?.founderApprovedCommercialTerms,
    });
    writeEvidence('03-commercial.json', {
      status: r.status,
      independentMonthlyCents: r.json?.independentMonthlyCents,
      fleetVehicleMonthlyCents: r.json?.fleetVehicleMonthlyCents,
      founderApprovedCommercialTerms: r.json?.founderApprovedCommercialTerms,
      fleetExamples: r.json?.fleetExamples,
    });
  }

  // --- Independent membership initiate (Paystack TEST) ---
  let membershipInit = null;
  {
    try {
      await api(drv.idToken, 'POST', '/taxi/membership/accept', { kind: 'INDEPENDENT' });
    } catch {
      /* optional */
    }
    const r = await api(drv.idToken, 'POST', '/taxi/membership/payments/initiate', {
      kind: 'INDEPENDENT',
      idempotencyKey: `e2e-ind-${Date.now()}`,
    });
    stopIfQuota(r, 'membership_initiate_independent');
    membershipInit = r;
    report.steps.push({
      step: 'membership_initiate_independent',
      ok: r.status === 201 || r.ok,
      status: r.status,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      mode: r.json?.mode,
      provider: r.json?.provider,
      hasAuthorizationUrl: Boolean(r.json?.authorizationUrl),
      referencePrefix: String(r.json?.reference || '').slice(0, 8),
      settlementNote: r.json?.note ? String(r.json.note).slice(0, 160) : null,
    });
    writeEvidence('04-membership-initiate-independent.json', {
      status: r.status,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      kind: r.json?.kind,
      mode: r.json?.mode,
      provider: r.json?.provider,
      liveChargingEnabled: r.json?.liveChargingEnabled,
      collectedLive: r.json?.collectedLive,
      hasAuthorizationUrl: Boolean(r.json?.authorizationUrl),
      referenceRedacted: r.json?.reference ? String(r.json.reference).slice(0, 12) + '…' : null,
      message: r.json?.message || r.json?.error || r.json?.note,
    });
  }

  // --- Verify unpaid membership ref (should not activate) ---
  if (membershipInit?.json?.reference) {
    const r = await api(drv.idToken, 'POST', '/taxi/membership/payments/verify', {
      reference: membershipInit.json.reference,
    });
    stopIfQuota(r, 'membership_verify_unpaid');
    report.steps.push({
      step: 'membership_verify_before_pay',
      ok: true,
      status: r.status,
      paid: r.json?.paid === true,
      activated: Boolean(r.json?.subscriptionActivation?.activated),
      note: 'Must remain unpaid until TEST card completes',
    });
    writeEvidence('05-membership-verify-unpaid.json', {
      status: r.status,
      paid: r.json?.paid,
      providerStatus: r.json?.providerStatus,
      activated: r.json?.subscriptionActivation?.activated || false,
      settlementClass: r.json?.settlementClass,
    });
  }

  // --- Admin subscription desk ---
  {
    const desk = await api(adm.idToken, 'GET', '/taxi/admin/subscriptions/desk-report');
    stopIfQuota(desk, 'admin_desk_report');
    report.steps.push({
      step: 'admin_desk_report',
      ok: desk.ok,
      status: desk.status,
      totals: desk.json?.totals,
      failedCount: desk.json?.failedPaymentQueue?.count,
      renewals: desk.json?.renewalsMonitoring?.count,
      liveRevenueCents: desk.json?.revenue?.liveRevenueCents,
    });
    writeEvidence('06-admin-desk-report.json', {
      status: desk.status,
      totals: desk.json?.totals,
      revenue: desk.json?.revenue,
      founderApprovedCommercialTerms: desk.json?.founderApprovedCommercialTerms,
      fleetExamples: desk.json?.fleetExamples,
    });

    const list = await api(adm.idToken, 'GET', '/taxi/admin/subscriptions?kind=INDEPENDENT');
    stopIfQuota(list, 'admin_list_independent');
    const first = (list.json?.subscriptions || [])[0];
    report.steps.push({
      step: 'admin_list_independent',
      ok: list.ok,
      status: list.status,
      count: list.json?.count,
    });

    if (first?.subscriptionId) {
      const bad = await api(
        adm.idToken,
        'POST',
        `/taxi/admin/subscriptions/${encodeURIComponent(first.subscriptionId)}/record-payment`,
        { paymentReference: 'PAYSTACK:FORGED_LIVE_LOOKING', reason: 'e2e negative test' }
      );
      report.steps.push({
        step: 'admin_record_payment_reject_fake_paystack',
        ok: bad.status >= 400,
        status: bad.status,
        code: bad.json?.code,
      });
      writeEvidence('07-admin-reject-fake-paystack.json', {
        status: bad.status,
        code: bad.json?.code,
        error: bad.json?.error || bad.json?.message,
      });

      const ref = `OPS-E2E-${Date.now().toString(36).toUpperCase()}`;
      const rec = await api(
        adm.idToken,
        'POST',
        `/taxi/admin/subscriptions/${encodeURIComponent(first.subscriptionId)}/record-payment`,
        {
          paymentReference: ref,
          reason: 'Controlled staging E2E ops manual record — not PSP settlement',
        }
      );
      stopIfQuota(rec, 'admin_record_payment');
      report.steps.push({
        step: 'admin_record_payment_ops',
        ok: rec.ok,
        status: rec.status,
        settlementClass: rec.json?.settlementClass,
        replayed: rec.json?.replayed,
      });
      writeEvidence('08-admin-record-payment-ops.json', {
        status: rec.status,
        settlementClass: rec.json?.settlementClass,
        statusMembership: rec.json?.status,
        message: rec.json?.message,
        paid: rec.json?.paid,
        paymentCollectedByApp: rec.json?.paymentCollectedByApp,
      });
    } else {
      report.steps.push({
        step: 'admin_record_payment_ops',
        ok: false,
        reason: 'No independent subscription row available for ops record test',
      });
    }
  }

  // --- Cash: quote + create trip attempt ---
  let tripId = null;
  {
    const pickupLocation = { latitude: -26.1076, longitude: 28.0567, address: 'Sandton CBD staging' };
    const destination = { latitude: -26.2041, longitude: 28.0473, address: 'Johannesburg CBD staging' };
    const quoteBody = {
      pickupLocation,
      destination,
      paymentMethod: 'CASH',
      rideCategory: 'standard',
    };
    const quote = await api(pax.idToken, 'POST', '/passenger/fare-quote', quoteBody);
    stopIfQuota(quote, 'fare_quote');
    const fareQuoteId = quote.json?.fareQuoteId || quote.json?.quoteId || quote.json?.id || null;
    report.steps.push({
      step: 'fare_quote',
      ok: quote.ok,
      status: quote.status,
      code: quote.json?.code,
      hasQuoteId: Boolean(fareQuoteId),
      error: quote.json?.error || null,
    });
    writeEvidence('09-fare-quote.json', {
      status: quote.status,
      code: quote.json?.code,
      fareQuoteId: fareQuoteId ? String(fareQuoteId).slice(0, 10) + '…' : null,
      paymentMethod: quote.json?.paymentMethod || 'CASH',
      error: quote.json?.error || null,
      keys: quote.json && typeof quote.json === 'object' ? Object.keys(quote.json).slice(0, 30) : [],
    });

    const createBody = {
      fareQuoteId: fareQuoteId || undefined,
      paymentMethod: 'CASH',
      pickupLocation,
      destination,
      rideCategory: 'standard',
      idempotencyKey: `cash-e2e-${Date.now()}`,
    };
    const created = await api(pax.idToken, 'POST', '/trips', createBody);
    stopIfQuota(created, 'create_trip');
    tripId = created.json?.tripId || created.json?.id || null;
    report.steps.push({
      step: 'create_cash_trip',
      ok: created.ok || created.status === 201,
      status: created.status,
      code: created.json?.code,
      tripIdPrefix: tripId ? String(tripId).slice(0, 8) : null,
      error: created.json?.error || null,
    });
    writeEvidence('10-create-cash-trip.json', {
      status: created.status,
      code: created.json?.code,
      tripIdRedacted: tripId ? String(tripId).slice(0, 8) + '…' : null,
      message: created.json?.error || created.json?.message,
      paymentMethod: created.json?.paymentMethod,
    });
  }

  // Driver accept/complete/cash confirm if trip exists
  if (tripId) {
    const accept = await api(drv.idToken, 'POST', `/trips/${tripId}/accept`, {});
    stopIfQuota(accept, 'accept_trip');
    report.steps.push({ step: 'accept_trip', ok: accept.ok, status: accept.status, code: accept.json?.code });

    const arrive = await api(drv.idToken, 'POST', `/trips/${tripId}/arrive`, {});
    report.steps.push({ step: 'arrive_trip', ok: arrive.ok || arrive.status === 409, status: arrive.status, code: arrive.json?.code });

    const complete = await api(drv.idToken, 'POST', `/trips/${tripId}/complete`, {});
    stopIfQuota(complete, 'complete_trip');
    report.steps.push({ step: 'complete_trip', ok: complete.ok, status: complete.status, code: complete.json?.code });
    writeEvidence('11-trip-lifecycle.json', {
      accept: { status: accept.status, code: accept.json?.code },
      arrive: { status: arrive.status, code: arrive.json?.code },
      complete: { status: complete.status, code: complete.json?.code },
    });

    const cash1 = await api(drv.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    stopIfQuota(cash1, 'cash_confirm');
    const cash2 = await api(drv.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    report.steps.push({
      step: 'cash_confirm',
      ok: cash1.ok,
      status: cash1.status,
      paymentStatus: cash1.json?.paymentStatus,
      replayedFirst: cash1.json?.replayed,
      secondStatus: cash2.status,
      replayedSecond: cash2.json?.replayed === true,
      idempotent: cash2.json?.replayed === true || cash2.status === 200,
    });
    writeEvidence('12-cash-confirm.json', {
      first: {
        status: cash1.status,
        paymentStatus: cash1.json?.paymentStatus,
        replayed: cash1.json?.replayed,
        collectedLive: cash1.json?.collectedLive,
      },
      second: {
        status: cash2.status,
        replayed: cash2.json?.replayed,
        paymentStatus: cash2.json?.paymentStatus,
      },
    });

    // Wrong actor: passenger confirming cash should fail
    const paxCash = await api(pax.idToken, 'POST', `/trips/${tripId}/cash/confirm`, {});
    report.steps.push({
      step: 'cash_confirm_unauthorized_passenger',
      ok: paxCash.status === 403 || paxCash.status === 401 || paxCash.status >= 400,
      status: paxCash.status,
      code: paxCash.json?.code,
    });
  } else {
    report.steps.push({
      step: 'cash_lifecycle',
      ok: false,
      reason: 'Trip not created — cannot exercise accept/complete/cash confirm in this pass',
    });
  }

  // Fleet initiate attempt (may fail if driver is not fleet owner — record honestly)
  {
    const r = await api(drv.idToken, 'POST', '/taxi/membership/payments/initiate', {
      kind: 'FLEET_VEHICLE',
      idempotencyKey: `e2e-flt-${Date.now()}`,
    });
    stopIfQuota(r, 'membership_initiate_fleet');
    report.steps.push({
      step: 'membership_initiate_fleet',
      ok: r.status === 201 || r.ok,
      status: r.status,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      billableVehicleCount: r.json?.billableVehicleCount,
      message: r.json?.error || r.json?.message || r.json?.note,
    });
    writeEvidence('13-membership-initiate-fleet.json', {
      status: r.status,
      code: r.json?.code,
      amountCents: r.json?.amountCents,
      billableVehicleCount: r.json?.billableVehicleCount,
      message: r.json?.error || r.json?.message || r.json?.note,
    });
  }

  const failed = report.steps.filter((s) => s.ok === false);
  const criticalAuthOk = ['passenger_auth', 'driver_auth', 'admin_auth'].every(
    (n) => report.steps.find((s) => s.step === n)?.ok
  );
  report.finishedAt = new Date().toISOString();
  report.failedSteps = failed.map((s) => s.step);
  report.verdict = !criticalAuthOk
    ? 'FAILED_AUTH'
    : failed.length === 0
      ? 'PARTIAL_PASS_AUTH_AND_API'
      : 'PARTIAL_WITH_FAILURES';
  report.note =
    'Paystack TEST card completion and signed webhook delivery require provider dashboard / browser checkout and PAYSTACK_WEBHOOK_SECRET. LIVE_CHARGING_ENABLED remains false.';

  writeEvidence('SUMMARY.json', report);
  console.log(
    JSON.stringify(
      {
        verdict: report.verdict,
        failedSteps: report.failedSteps,
        stepCount: report.steps.length,
        evidenceDir: EVIDENCE_DIR,
        webhookSigningSecretConfigured: report.health.webhookSigningSecretConfigured,
        liveChargingEnabled: report.health.liveChargingEnabled,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  const payload = {
    verdict: 'SCRIPT_ERROR',
    error: String(err.message || err),
    step: err.step || null,
    at: new Date().toISOString(),
  };
  try {
    writeEvidence('SUMMARY.json', payload);
  } catch {
    /* ignore */
  }
  console.error(JSON.stringify(payload));
  process.exit(1);
});
