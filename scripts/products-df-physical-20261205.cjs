/**
 * Products D–F physical/API verification — staging 2026-12-05
 * Does NOT patch Firestore statuses.
 */
const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

const API =
  process.env.API || 'http://127.0.0.1:3001/api/v1';
const KEY = requireWebApiKeyFromEnv();
const PASSENGER_EMAIL = 'theelitecrew911@gmail.com.test';
const PASSENGER_PASS = 'Innocent@12';
const DRIVER_EMAIL = 'sogoniinnocent2@gmail.com';
const DRIVER_PASS = 'Innocent@12';
const PASSENGER_UID = 'e1sGppSDSjdqWbTB9RvRVWJkELH3';
const DRIVER_UID = 'drqYky0cN1SpJb8Kj9YWVtDxMQX2';

const EXISTING_D = '9A9Qm9I7cKl8YsEyaL2J';
const EXISTING_E1 = '6y46FIW8mG09Mf8FG8D1';
const EXISTING_E2 = 'P3arPatP8B0cAPVCmUc8';

const SANDTON = { latitude: -26.1076, longitude: 28.0567, address: 'Sandton City, Johannesburg' };
const ROSEBANK = { latitude: -26.1466, longitude: 28.0436, address: 'Rosebank Mall, Johannesburg' };
const JHB = { latitude: -26.2041, longitude: 28.0473, address: 'Johannesburg CBD' };
const PTA = { latitude: -25.7461, longitude: 28.1881, address: 'Pretoria CBD' };
const RUSTENBURG = { latitude: -25.6717, longitude: 27.242 };
const MATCHING_SANDTON = { latitude: -26.1076, longitude: 28.0567 };

const OUT_JSON =
  process.env.OUT_JSON ||
  path.join(__dirname, 'products-df-physical-20261205-result.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

async function signInPassword(email, password) {
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const j = await r.json();
  if (!j.idToken) throw new Error(`signIn ${email}: ${JSON.stringify(j)}`);
  return { idToken: j.idToken, localId: j.localId };
}

async function signInCustom(uid) {
  const custom = await admin.auth().createCustomToken(uid);
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: custom, returnSecureToken: true }),
    }
  );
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
  try {
    json = await r.json();
  } catch {
    json = { _raw: await r.text() };
  }
  return { status: r.status, json };
}

async function fareQuote(token, pickup, destination, passengerCount = 1) {
  const distanceKm = Math.round(haversineKm(pickup, destination) * 100) / 100;
  const q = await api('POST', '/passenger/fare-quote', token, {
    pickup,
    destination,
    distanceKm,
    routeIsEstimated: false,
    selectedCategory: 'standard',
    passengerCount,
  });
  const fareQuoteId = q.json?.quoteId || q.json?.fareQuoteId || q.json?.id;
  return { ...q, fareQuoteId, distanceKm };
}

async function createScheduledTrip(token, opts) {
  const fq = await fareQuote(token, opts.pickup, opts.destination, opts.passengerCount || 1);
  if (fq.status !== 200 && fq.status !== 201) {
    return { create: { status: 0, json: { error: 'fare-quote failed', fareQuote: fq } }, fareQuote: fq };
  }
  const body = {
    pickupLocation: opts.pickup,
    destination: opts.destination,
    bookingType: 'SCHEDULED',
    scheduledFor: opts.scheduledFor,
    rideProduct: opts.rideProduct || 'STANDARD',
    paymentMethod: 'CASH',
    passengerCount: opts.passengerCount || 1,
    fareQuoteId: fq.fareQuoteId,
    distanceKm: opts.distanceKm ?? fq.distanceKm,
    routeIsEstimated: false,
    rideCategory: 'standard',
    idempotencyKey: opts.idempotencyKey,
  };
  if (opts.seatsRequested) body.seatsRequested = opts.seatsRequested;
  if (opts.departureCity) body.departureCity = opts.departureCity;
  if (opts.destinationCity) body.destinationCity = opts.destinationCity;
  const create = await api('POST', '/trips', token, body);
  return { create, fareQuote: fq };
}

async function driverHeartbeat(dToken) {
  return api('POST', '/driver/heartbeat', dToken, {
    latitude: RUSTENBURG.latitude,
    longitude: RUSTENBURG.longitude,
    locationUpdatedAt: Date.now(),
    isOnline: true,
    accuracyMeters: 8,
    matchingLatitude: MATCHING_SANDTON.latitude,
    matchingLongitude: MATCHING_SANDTON.longitude,
  });
}

async function tripFirestore(tripId) {
  const snap = await admin.firestore().collection('trips').doc(tripId).get();
  if (!snap.exists) return null;
  const d = snap.data();
  return {
    status: d.status,
    assignmentStatus: d.assignmentStatus,
    bookingType: d.bookingType,
    rideProduct: d.rideProduct,
    shareStatus: d.shareStatus,
    scheduledFor: d.scheduledFor,
    driverUid: d.driverUid || null,
  };
}

async function deliveryFirestore(deliveryId) {
  const snap = await admin.firestore().collection('elite_send_deliveries').doc(deliveryId).get();
  if (!snap.exists) return null;
  const d = snap.data();
  return {
    status: d.status,
    serviceLine: d.serviceLine,
    paymentStatus: d.paymentStatus,
    driverUid: d.driverUid || null,
    hasCollectionPinPlain: !!d.collectionPinPlain,
    hasDeliveryPinPlain: !!d.deliveryPinPlain,
  };
}

async function fetchNotificationLogsForBooking(bookingId) {
  const byTrip = await admin
    .firestore()
    .collection('notificationLogs')
    .where('tripId', '==', bookingId)
    .get();
  let docs = byTrip.docs;
  if (!docs.length) {
    const bySubject = await admin
      .firestore()
      .collection('notificationLogs')
      .where('subjectId', '==', bookingId)
      .get();
    docs = bySubject.docs;
  }
  return docs
    .map((doc) => {
      const x = doc.data();
      const messageIds = x.messageIds || x.fcmMessageIds || [];
      return {
        logId: doc.id,
        eventType: x.eventType || x.type || null,
        status: x.status || null,
        hasMessageIds: Array.isArray(messageIds) && messageIds.length > 0,
        recipientUid: x.userId || x.uid || x.recipientUid || null,
      };
    })
    .sort((a, b) => String(a.eventType).localeCompare(String(b.eventType)));
}

function summarizeNotifLogs(rows) {
  const eventTypes = [...new Set(rows.map((r) => r.eventType).filter(Boolean))];
  const sentWithIds = rows.filter((r) => r.status === 'SENT' && r.hasMessageIds);
  const sentNoIds = rows.filter((r) => r.status === 'SENT' && !r.hasMessageIds);
  return { eventTypes, sentWithIds: sentWithIds.length, sentNoIds: sentNoIds.length, rows };
}

async function tryAcceptTrip(dToken, tripId, label) {
  await driverHeartbeat(dToken);
  const offers = await api('GET', '/driver/offers', dToken);
  const listed = Array.isArray(offers.json?.offers)
    ? offers.json.offers.some((o) => o.tripId === tripId)
    : false;
  const accept = await api('POST', `/trips/${tripId}/accept`, dToken, {});
  const after = await api('GET', `/trips/${tripId}`, dToken);
  return {
    label,
    listedInOffers: listed,
    acceptHttp: accept.status,
    acceptOutcome: accept.json?.outcome || accept.json?.assignmentStatus || accept.json?.status,
    apiStatusAfter: after.json?.status,
    assignmentStatus: after.json?.assignmentStatus,
    acceptError: accept.status >= 400 ? accept.json : undefined,
  };
}

async function eliteSendPinFlow(dToken, pToken, deliveryId, routePrefix) {
  const pins = {};
  const steps = [];
  const createGet = await api('GET', `${routePrefix}/${deliveryId}`, pToken);
  pins.collection = createGet.json?.collectionPin || null;
  pins.delivery = createGet.json?.deliveryPin || null;
  steps.push({ step: 'passenger_get_pins', http: createGet.status, hasCollection: !!pins.collection, hasDelivery: !!pins.delivery });

  await driverHeartbeat(dToken);
  const accept = await api('POST', `/driver${routePrefix}/${deliveryId}/accept`, dToken, {});
  steps.push({ step: 'accept', http: accept.status, status: accept.json?.status });

  const vcol = await api('POST', `/driver${routePrefix}/${deliveryId}/verify-collection`, dToken, {
    pin: pins.collection,
  });
  steps.push({ step: 'verify-collection', http: vcol.status, ok: vcol.status < 400 });

  const collected = await api('POST', `/driver${routePrefix}/${deliveryId}/collected`, dToken, {});
  steps.push({ step: 'collected', http: collected.status, status: collected.json?.status });

  const inTransit = await api('POST', `/driver${routePrefix}/${deliveryId}/in-transit`, dToken, {});
  steps.push({ step: 'in-transit', http: inTransit.status, status: inTransit.json?.status });

  const arrived = await api('POST', `/driver${routePrefix}/${deliveryId}/arrived`, dToken, {});
  steps.push({ step: 'arrived', http: arrived.status, status: arrived.json?.status });

  const vdel = await api('POST', `/driver${routePrefix}/${deliveryId}/verify-delivery`, dToken, {
    pin: pins.delivery,
  });
  steps.push({ step: 'verify-delivery', http: vdel.status, ok: vdel.status < 400 });

  const complete = await api('POST', `/driver${routePrefix}/${deliveryId}/complete`, dToken, {});
  steps.push({ step: 'complete', http: complete.status, status: complete.json?.status });

  const endGet = await api('GET', `/passenger${routePrefix}/${deliveryId}`, pToken); return { steps, pinsRedacted: true, finalApiStatus: endGet.json?.status, completeOk: complete.status < 400 };
}

(async () => {
  if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });

  const runAt = new Date().toISOString();
  const health = await fetch(`${API.replace('/api/v1', '')}/health`)
    .then((r) => r.json())
    .catch((e) => ({ error: e.message }));

  let pToken;
  let dToken;
  const meta = { api: API, runAt, health };

  try {
    const p = await signInPassword(PASSENGER_EMAIL, PASSENGER_PASS);
    pToken = p.idToken;
    meta.passengerAuth = { method: 'password', localId: p.localId };
  } catch (e) {
    pToken = await signInCustom(PASSENGER_UID);
    meta.passengerAuth = { method: 'customToken', note: String(e.message).slice(0, 80) };
  }
  try {
    const d = await signInPassword(DRIVER_EMAIL, DRIVER_PASS);
    dToken = d.idToken;
    meta.driverAuth = { method: 'password', localId: d.localId };
  } catch (e) {
    dToken = await signInCustom(DRIVER_UID);
    meta.driverAuth = { method: 'customToken', note: String(e.message).slice(0, 80) };
  }

  const hb = await driverHeartbeat(dToken);
  meta.driverHeartbeat = { http: hb.status, json: hb.json };
  const driverProfile = await api('GET', '/driver/profile', dToken);
  meta.driverGps = {
    profileHttp: driverProfile.status,
    isOnline: driverProfile.json?.isOnline,
    lastKnownLocation: driverProfile.json?.lastKnownLocation,
    matchingLocation: driverProfile.json?.matchingLocation,
  };

  async function tripApi(token, tripId) {
    const g = await api('GET', `/trips/${tripId}`, token);
    const j = g.json || {};
    return {
      status: j.status,
      assignmentStatus: j.assignmentStatus,
      bookingType: j.bookingType,
      rideProduct: j.rideProduct,
      shareStatus: j.shareStatus,
      scheduledFor: j.scheduledFor,
      driverUid: j.driverUid || null,
    };
  }
  async function deliveryApi(token, deliveryId, prefix) {
    const g = await api('GET', `/passenger${prefix}/${deliveryId}`, token);
    const j = g.json || {};
    return { status: j.status, serviceLine: j.serviceLine, paymentStatus: j.paymentStatus, driverUid: j.driverUid || null };
  }

  const existing = {
    D: await tripApi(pToken, EXISTING_D),
    E1: await tripApi(pToken, EXISTING_E1),
    E2: await tripApi(pToken, EXISTING_E2),
    F1_cancelled: await deliveryApi(pToken, 'S5vsaS5U9sDRG4oaSc82', '/elite-send').catch(() => ({ status: 'MISSING' })),
    F2_cancelled: await deliveryApi(pToken, '4yUtWg2A4N8QTDoSFbw3', '/elite-courier').catch(() => ({ status: 'MISSING' })),
  };

  const results = { meta, existingBefore: existing, tests: {}, notificationLogs: {} };

  // D existing — accept if possible
  results.tests.D_existing = {
    tripId: EXISTING_D,
    before: existing.D,
    ...(await tryAcceptTrip(dToken, EXISTING_D, 'D existing SCHEDULED +3h')),
  };

  // D-activate test — now + 16 min
  const scheduledActivate = Date.now() + 16 * 60 * 1000;
  const dAct = await createScheduledTrip(pToken, {
    pickup: SANDTON,
    destination: ROSEBANK,
    scheduledFor: scheduledActivate,
    rideProduct: 'STANDARD',
    idempotencyKey: `prod-d-activate-${Date.now()}`,
  });
  const tripDAct = dAct.create.json?.tripId;
  results.tests.D_activate_create = {
    label: 'D-activate test STANDARD scheduledFor=now+16min',
    tripId: tripDAct,
    createHttp: dAct.create.status,
    scheduledFor: scheduledActivate,
    apiStatus: dAct.create.json?.status,
  };

  let dActivateLifecycle = { waitedMs: 0, note: '' };
  if (tripDAct) {
    results.tests.D_activate_accept = await tryAcceptTrip(dToken, tripDAct, 'D-activate accept (expect RESERVED)');
    // Wait until inside 15-min activation lead (16min pickup → ~60–90s)
    const leadMs = 16 * 60 * 1000 - 14 * 60 * 1000 + 5000;
    await sleep(leadMs);
    dActivateLifecycle.waitedMs = leadMs;
    await driverHeartbeat(dToken);
    await api('GET', '/driver/offers', dToken); // triggers activateDueScheduledTrips
    await sleep(2000);
    const fsMid = await tripApi(pToken, tripDAct);
    const getMid = await api('GET', `/trips/${tripDAct}`, pToken);
    results.tests.D_activate_after_lead = {
      apiSnapshot: fsMid,
      apiStatus: getMid.json?.status,
      assignmentStatus: getMid.json?.assignmentStatus,
    };

    const chain = [];
    if (getMid.json?.status === 'ACCEPTED' || fsMid?.status === 'ACCEPTED') {
      const arrive = await api('POST', `/trips/${tripDAct}/arrive`, dToken, {});
      chain.push({ step: 'arrive', http: arrive.status, status: arrive.json?.status });
      const pinRes = await api('GET', `/passenger/trips/${tripDAct}/pin`, pToken);
      const pin = pinRes.json?.pin || pinRes.json?.pickupPin;
      chain.push({ step: 'get_pin', http: pinRes.status, pinOk: /^\d{4}$/.test(String(pin || '')) });
      if (pin) {
        const verify = await api('POST', '/trips/verify-pin', dToken, { tripId: tripDAct, pin });
        chain.push({ step: 'verify_pin', http: verify.status, status: verify.json?.status });
        const complete = await api('POST', `/trips/${tripDAct}/complete`, dToken, {});
        chain.push({ step: 'complete', http: complete.status, status: complete.json?.status });
      }
    } else {
      chain.push({
        step: 'lifecycle_skipped',
        reason: `status=${getMid.json?.status} (activation may need more time or cron)`,
      });
    }
    results.tests.D_activate_lifecycle = chain;
    dActivateLifecycle.note = chain.some((c) => c.step === 'complete' && c.http < 400)
      ? 'activate→PIN→complete API path attempted'
      : 'full lifecycle not completed in window';
  }

  results.tests.E1 = {
    tripId: EXISTING_E1,
    beforeShareStatus: existing.E1?.shareStatus,
    ...(await tryAcceptTrip(dToken, EXISTING_E1, 'E1 SHARE')),
    afterShareStatus: (await tripApi(pToken, EXISTING_E1))?.shareStatus,
  };

  results.tests.E2 = {
    tripId: EXISTING_E2,
    before: existing.E2,
    ...(await tryAcceptTrip(dToken, EXISTING_E2, 'E2 CITY_TO_CITY')),
  };

  // F1 fresh Elite Send
  const f1Body = {
    serviceLine: 'ELITE_SEND',
    prohibitedItemsAccepted: true,
    sender: { name: 'Phys Test Sender', phone: '+27821234567', collectionInstructions: 'Lobby' },
    recipient: { name: 'Phys Test Recipient', phone: '+27831234567', deliveryInstructions: 'Call on arrival' },
    collection: { ...SANDTON, address: 'Sandton Send collection (phys)' },
    delivery: { ...ROSEBANK, address: 'Rosebank Send delivery (phys)' },
    parcel: { category: 'SMALL', description: 'D-F physical F1', weightKg: 1 },
    idempotencyKey: `prod-f1-phys-${Date.now()}`,
  };
  const f1Create = await api('POST', '/passenger/elite-send', pToken, f1Body);
  const f1Id = f1Create.json?.deliveryId;
  results.tests.F1 = {
    deliveryId: f1Id,
    createHttp: f1Create.status,
    status: f1Create.json?.status,
    pinFlow: f1Id
      ? await eliteSendPinFlow(dToken, pToken, f1Id, '/elite-send')
      : { error: f1Create.json },
  };

  // F2 fresh Elite Courier — CASH to avoid sandbox capture friction in physical pass
  const f2Body = {
    serviceLine: 'ELITE_COURIER',
    paymentMethod: 'CASH',
    prohibitedItemsAccepted: true,
    sender: { name: 'Courier Phys', phone: '+27821234567' },
    recipient: { name: 'Courier Dest', phone: '+27831234567' },
    collection: { ...SANDTON, address: 'Sandton Courier collection (phys)' },
    delivery: { ...ROSEBANK, address: 'Rosebank Courier delivery (phys)' },
    parcel: {
      category: 'SMALL',
      description: 'D-F physical F2',
      weightKg: 2,
      photoRefs: [`elite_courier_evidence/${PASSENGER_UID}/phys_f2_${Date.now()}.jpg`],
    },
    idempotencyKey: `prod-f2-phys-${Date.now()}`,
  };
  const f2Create = await api('POST', '/passenger/elite-courier', pToken, f2Body);
  const f2Id = f2Create.json?.deliveryId;
  results.tests.F2 = {
    deliveryId: f2Id,
    createHttp: f2Create.status,
    status: f2Create.json?.status,
    paymentStatus: f2Create.json?.paymentStatus,
    pinFlow: f2Id
      ? await eliteSendPinFlow(dToken, pToken, f2Id, '/elite-courier')
      : { error: f2Create.json },
  };

  const newBookingIds = [
    tripDAct,
    f1Id,
    f2Id,
  ].filter(Boolean);
  for (const id of newBookingIds) {
    const rows = await fetchNotificationLogsForBooking(id);
    results.notificationLogs[id] = summarizeNotifLogs(rows);
  }
  // Also log D-activate if we want existing creates - user asked each NEW booking id

  results.dActivateLifecycleMeta = dActivateLifecycle;

  fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  // stdout without PINs
  const safe = JSON.parse(JSON.stringify(results));
  if (safe.tests.F1?.pinFlow?.steps) safe.tests.F1.pinFlow = { ...safe.tests.F1.pinFlow, pinsRedacted: true };
  if (safe.tests.F2?.pinFlow?.steps) safe.tests.F2.pinFlow = { ...safe.tests.F2.pinFlow, pinsRedacted: true };
  console.log(JSON.stringify(safe, null, 2));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});