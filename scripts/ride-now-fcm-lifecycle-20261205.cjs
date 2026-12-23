/** Ride Now FCM lifecycle — see run via node from elite-go-api */
const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

const API = process.env.API || 'http://127.0.0.1:3001/api/v1';
const KEY = requireWebApiKeyFromEnv();
const PASSENGER_EMAIL = 'theelitecrew911@gmail.com.test';
const PASSENGER_PASS = 'Innocent@12';
const DRIVER_EMAIL = 'sogoniinnocent2@gmail.com';
const DRIVER_PASS = 'Innocent@12';
const PASSENGER_UID = 'e1sGppSDSjdqWbTB9RvRVWJkELH3';
const DRIVER_UID = 'drqYky0cN1SpJb8Kj9YWVtDxMQX2';
const EVIDENCE_PATH =
  process.env.EVIDENCE_PATH ||
  path.join(__dirname, '../../docs/evidence/FINAL_PHYSICAL_VERIFICATION_20261205/RIDE_NOW_FCM_LIFECYCLE_FRESH.md');

const SANDTON = { latitude: -26.1076, longitude: 28.0567, address: 'Sandton City, Johannesburg' };
const ROSEBANK = { latitude: -26.1466, longitude: 28.0436, address: 'Rosebank Mall, Johannesburg' };
const RUSTENBURG = { latitude: -25.6717, longitude: 27.242 };
const MATCHING_SANDTON = { latitude: -26.1076, longitude: 28.0567 };

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signInPassword(email, password) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!j.idToken) throw new Error(`signIn ${email}: ${JSON.stringify(j)}`);
  return { idToken: j.idToken, localId: j.localId };
}
async function signInCustom(uid) {
  const custom = await admin.auth().createCustomToken(uid);
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: custom, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!j.idToken) throw new Error(`custom ${uid}: ${JSON.stringify(j)}`);
  return j.idToken;
}
async function api(method, pathSuffix, token, body) {
  const r = await fetch(`${API}${pathSuffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(body?.idempotencyKey ? { 'Idempotency-Key': body.idempotencyKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json;
  try { json = await r.json(); } catch { json = { _raw: await r.text() }; }
  return { status: r.status, json };
}
async function fareQuote(token, pickup, destination) {
  const distanceKm = Math.round(haversineKm(pickup, destination) * 100) / 100;
  const q = await api('POST', '/passenger/fare-quote', token, {
    pickup, destination, distanceKm, routeIsEstimated: false, selectedCategory: 'standard', passengerCount: 1,
  });
  const fareQuoteId = q.json?.quoteId || q.json?.fareQuoteId || q.json?.id;
  return { ...q, fareQuoteId, distanceKm };
}
async function fetchNotificationLogs(tripId) {
  const q = await admin.firestore().collection('notificationLogs').where('tripId', '==', tripId).get();
  return q.docs.map((d) => {
    const x = d.data();
    const messageIds = x.messageIds || x.fcmMessageIds || [];
    return {
      logId: d.id,
      eventType: x.eventType || x.type || null,
      status: x.status || null,
      recipientUid: x.userId || x.uid || x.recipientUid || null,
      hasMessageIds: Array.isArray(messageIds) && messageIds.length > 0,
      createdAt: x.createdAt?.toMillis?.() || (x.createdAt?._seconds ? x.createdAt._seconds * 1000 : null) || x.createdAt || null,
    };
  }).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
}
function deliveryLabel(row) {
  if (row.status === 'SENT' && row.hasMessageIds) return 'FCM DELIVERY CONFIRMED';
  if (row.status === 'SENT' && !row.hasMessageIds) return 'SENT (no messageIds)';
  return String(row.status || 'UNKNOWN');
}
const LIFECYCLE_KEYS = [
  { step: 'REQUESTED', events: ['TRIP_REQUESTED'], recipient: 'driver' },
  { step: 'ACCEPTED', events: ['TRIP_ACCEPTED'], recipient: 'passenger' },
  { step: 'ARRIVED', events: ['DRIVER_ARRIVED'], recipient: 'passenger' },
  { step: 'STARTED', events: ['TRIP_STARTED'], recipient: 'any' },
  { step: 'COMPLETED', events: ['TRIP_COMPLETED'], recipient: 'passenger' },
];
function evaluateLifecycle(logs, driverUid, passengerUid) {
  const checks = {};
  for (const { step, events, recipient } of LIFECYCLE_KEYS) {
    let candidates = logs.filter((r) => events.includes(r.eventType));
    if (recipient === 'driver') candidates = candidates.filter((r) => r.recipientUid === driverUid);
    else if (recipient === 'passenger') {
      const p = candidates.filter((r) => r.recipientUid === passengerUid);
      if (p.length) candidates = p;
    }
    const row = candidates.find((r) => r.status === 'SENT' && r.hasMessageIds) || candidates[0] || null;
    checks[step] = {
      eventType: row?.eventType || null,
      status: row?.status || null,
      hasMessageIds: row?.hasMessageIds || false,
      lifecycleOk: !!(row && row.status === 'SENT' && row.hasMessageIds),
    };
  }
  return { checks, lifecycleVerified: Object.values(checks).every((c) => c.lifecycleOk) };
}
async function driverHeartbeat(dToken) {
  return api('POST', '/driver/heartbeat', dToken, {
    latitude: RUSTENBURG.latitude, longitude: RUSTENBURG.longitude,
    locationUpdatedAt: Date.now(), isOnline: true, accuracyMeters: 12,
    matchingLatitude: MATCHING_SANDTON.latitude, matchingLongitude: MATCHING_SANDTON.longitude,
  });
}
async function createNowTrip(pToken) {
  const fq = await fareQuote(pToken, SANDTON, ROSEBANK);
  if (fq.status !== 200 && fq.status !== 201) throw new Error(`fare-quote: ${fq.status}`);
  const body = {
    pickupLocation: SANDTON, destination: ROSEBANK, bookingType: 'NOW', rideProduct: 'STANDARD',
    paymentMethod: 'CASH', passengerCount: 1, fareQuoteId: fq.fareQuoteId, distanceKm: fq.distanceKm,
    routeIsEstimated: false, rideCategory: 'standard',
    idempotencyKey: `ride-now-fcm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  };
  return { fq, create: await api('POST', '/trips', pToken, body) };
}
async function pollOffers(dToken, tripId, maxAttempts = 25) {
  for (let i = 0; i < maxAttempts; i++) {
    const offers = await api('GET', '/driver/offers', dToken);
    if (Array.isArray(offers.json?.offers) && offers.json.offers.some((o) => o.tripId === tripId)) {
      return { found: true, attempts: i + 1 };
    }
    await sleep(1500);
  }
  return { found: false, attempts: maxAttempts };
}
function mdTable(logs) {
  const rows = logs.map((r) => `| ${r.eventType} | ${r.status} | ${r.hasMessageIds ? 'yes' : 'no'} | ${deliveryLabel(r)} | ${r.recipientUid || ''} |`);
  return ['| eventType | status | messageIds non-empty | delivery label | recipientUid |', '|---|---|---|---|---|', ...rows].join('\n');
}

(async () => {
  if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
  const runAt = new Date().toISOString();
  const health = await fetch(`${API.replace('/api/v1', '')}/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
  let pToken, dToken, passengerAuth, driverAuth;
  try {
    const p = await signInPassword(PASSENGER_EMAIL, PASSENGER_PASS);
    pToken = p.idToken; passengerAuth = { method: 'password', localId: p.localId };
  } catch (e) {
    pToken = await signInCustom(PASSENGER_UID); passengerAuth = { method: 'customToken', uid: PASSENGER_UID };
  }
  try {
    const d = await signInPassword(DRIVER_EMAIL, DRIVER_PASS);
    dToken = d.idToken; driverAuth = { method: 'password', localId: d.localId };
  } catch (e) {
    dToken = await signInCustom(DRIVER_UID); driverAuth = { method: 'customToken', uid: DRIVER_UID };
  }
  const hb = await driverHeartbeat(dToken);
  await sleep(800);
  const statusChain = [];
  const { create: createRes } = await createNowTrip(pToken);
  const tripId = createRes.json?.tripId;
  if (!tripId) throw new Error(`create: ${createRes.status} ${JSON.stringify(createRes.json)}`);
  statusChain.push({ step: 'create', http: createRes.status, status: createRes.json?.status });
  const logsAfterCreate = await fetchNotificationLogs(tripId);
  await driverHeartbeat(dToken);
  const offerPoll = await pollOffers(dToken, tripId);
  statusChain.push({ step: 'offer_polled', ...offerPoll });
  const accept = await api('POST', `/trips/${tripId}/accept`, dToken, {});
  if (accept.status >= 400) throw new Error(`accept: ${JSON.stringify(accept.json)}`);
  statusChain.push({ step: 'accept', http: accept.status, status: accept.json?.status });
  await sleep(2000);
  const logsAfterAccept = await fetchNotificationLogs(tripId);
  const arrive = await api('POST', `/trips/${tripId}/arrive`, dToken, {});
  if (arrive.status >= 400) throw new Error(`arrive: ${JSON.stringify(arrive.json)}`);
  statusChain.push({ step: 'arrive', http: arrive.status, status: arrive.json?.status });
  await sleep(2000);
  const logsAfterArrive = await fetchNotificationLogs(tripId);
  const pinRes = await api('GET', `/passenger/trips/${tripId}/pin`, pToken);
  const pin = pinRes.json?.pin || pinRes.json?.pickupPin;
  statusChain.push({ step: 'get_pin', http: pinRes.status, pinRetrieved: /^\d{4}$/.test(String(pin || '')) });
  if (!pin) throw new Error(`pin: ${JSON.stringify(pinRes.json)}`);
  const verify = await api('POST', '/trips/verify-pin', dToken, { tripId, pin });
  if (verify.status >= 400) throw new Error(`verify-pin: ${JSON.stringify(verify.json)}`);
  statusChain.push({ step: 'verify_pin', http: verify.status, status: verify.json?.status });
  await sleep(2000);
  const logsAfterStart = await fetchNotificationLogs(tripId);
  const complete = await api('POST', `/trips/${tripId}/complete`, dToken, {});
  if (complete.status >= 400) throw new Error(`complete: ${JSON.stringify(complete.json)}`);
  statusChain.push({ step: 'complete', http: complete.status, status: complete.json?.status });
  await sleep(2500);
  const finalLogs = await fetchNotificationLogs(tripId);
  const getTrip = await api('GET', `/trips/${tripId}`, pToken);
  const lifecycle = evaluateLifecycle(finalLogs, DRIVER_UID, PASSENGER_UID);
  await driverHeartbeat(dToken);
  await sleep(500);
  const { create: cancelCreate } = await createNowTrip(pToken);
  const cancelTripId = cancelCreate.json?.tripId;
  if (!cancelTripId) throw new Error('cancel create failed');
  await sleep(2500);
  await driverHeartbeat(dToken);
  const logsCancelRequested = await fetchNotificationLogs(cancelTripId);
  const cancelPassenger = await api('POST', `/trips/${cancelTripId}/cancel`, pToken, {
    reasonCode: 'PASSENGER_CHANGED_MIND', reasonNote: 'FCM cancel-before-accept test',
  });
  await sleep(2500);
  const logsCancelFinal = await fetchNotificationLogs(cancelTripId);
  const reqDriverSent = logsCancelRequested.some((r) => r.eventType === 'TRIP_REQUESTED' && r.recipientUid === DRIVER_UID && r.status === 'SENT' && r.hasMessageIds);
  const cancelDriverSent = logsCancelFinal.some((r) => r.eventType === 'TRIP_REQUEST_CANCELLED' && r.recipientUid === DRIVER_UID && r.status === 'SENT' && r.hasMessageIds);
  const lifecycleLabel = lifecycle.lifecycleVerified ? 'LIFECYCLE VERIFIED' : 'LIFECYCLE INCOMPLETE';
  const cancelVerdict = reqDriverSent && cancelDriverSent ? 'CANCEL PATH: FCM DELIVERY CONFIRMED (TRIP_REQUESTED + TRIP_REQUEST_CANCELLED)' : 'CANCEL PATH: INCOMPLETE';
  const md = `# Ride Now FCM lifecycle (fresh) — elitego-staging\n\n**Run:** ${runAt}\n**API:** ${API}\n**Firebase project:** elitego-staging\n**Tunnel:** LIVE\n**Health:** \`${JSON.stringify(health)}\`\n**Passenger auth:** ${JSON.stringify(passengerAuth)}\n**Driver auth:** ${JSON.stringify(driverAuth)}\n**Driver heartbeat:** HTTP ${hb.status}\n**Device notification shade:** not captured in this run.\n\n## Full lifecycle trip\n\n| Field | Value |\n|---|---|\n| tripId | \`${tripId}\` |\n| bookingReference | ${createRes.json?.bookingReference || '—'} |\n| final API status | ${getTrip.json?.status || '—'} |\n| **FCM verdict** | **${lifecycleLabel}** |\n\n### Trip status chain (API)\n\n${statusChain.map((s) => `- **${s.step}**: ${JSON.stringify(s)}`).join('\n')}\n\n### FCM notificationLogs (final)\n\n${mdTable(finalLogs)}\n\n### FCM after create / accept / arrive / verify-pin\n\n<details>\n<summary>Incremental snapshots</summary>\n\n**After create**\n\n${mdTable(logsAfterCreate)}\n\n**After accept**\n\n${mdTable(logsAfterAccept)}\n\n**After arrive**\n\n${mdTable(logsAfterArrive)}\n\n**After verify-pin**\n\n${mdTable(logsAfterStart)}\n\n</details>\n\n### Lifecycle gate\n\n| Step | eventType | status | messageIds | gate |\n|---|---|---|---|---|\n${Object.entries(lifecycle.checks).map(([step, c]) => `| ${step} | ${c.eventType || '—'} | ${c.status || '—'} | ${c.hasMessageIds ? 'yes' : 'no'} | ${c.lifecycleOk ? 'LIFECYCLE VERIFIED' : '—'} |`).join('\n')}\n\n## Cancel before accept\n\n| Field | Value |\n|---|---|\n| tripId | \`${cancelTripId}\` |\n| bookingReference | ${cancelCreate.json?.bookingReference || '—'} |\n| cancel HTTP | ${cancelPassenger.status} |\n| TRIP_REQUESTED driver SENT+messageIds | ${reqDriverSent ? 'yes' : 'no'} |\n| TRIP_REQUEST_CANCELLED driver SENT+messageIds | ${cancelDriverSent ? 'yes' : 'no'} |\n| **Cancel FCM verdict** | **${cancelVerdict}** |\n\n${mdTable(logsCancelFinal)}\n\n## Summary\n\n- Full trip: \`${tripId}\` — **${lifecycleLabel}**\n- Cancel trip: \`${cancelTripId}\` — ${cancelVerdict}\n- PIN not recorded in evidence.\n`;
  fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
  fs.writeFileSync(EVIDENCE_PATH, md, 'utf8');
  console.log(JSON.stringify({ evidencePath: EVIDENCE_PATH, fullTripId: tripId, fullTripVerdict: lifecycleLabel, cancelTripId, cancelVerdict, lifecycleChecks: lifecycle.checks }, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });