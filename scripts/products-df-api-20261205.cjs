/**
 * Staging product tests D–F (honest API) — 2026-12-05
 */
const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const admin = require('firebase-admin');
const fs = require('fs');

const API = process.env.API || 'http://127.0.0.1:3001/api/v1';
const KEY = requireWebApiKeyFromEnv();
const PASSENGER_EMAIL = 'theelitecrew911@gmail.com.test';
const PASSENGER_PASS = 'Innocent@12';
const DRIVER_EMAIL = 'sogoniinnocent2@gmail.com';
const DRIVER_PASS = 'Innocent@12';
const PASSENGER_UID = 'e1sGppSDSjdqWbTB9RvRVWJkELH3';
const DRIVER_UID = 'drqYky0cN1SpJb8Kj9YWVtDxMQX2';

const SANDTON = { latitude: -26.1076, longitude: 28.0567, address: 'Sandton City, Johannesburg' };
const ROSEBANK = { latitude: -26.1466, longitude: 28.0436, address: 'Rosebank Mall, Johannesburg' };
const JHB = { latitude: -26.2041, longitude: 28.0473, address: 'Johannesburg CBD' };
const PTA = { latitude: -25.7461, longitude: 28.1881, address: 'Pretoria CBD' };
const RUSTENBURG = { latitude: -25.6717, longitude: 27.242 };
const MATCHING_SANDTON = { latitude: -26.1076, longitude: 28.0567 };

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

async function api(method, path, token, body) {
  const r = await fetch(`${API}${path}`, {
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
    json = { raw: await r.text() };
  }
  return { status: r.status, json };
}

async function fareQuote(token, pickup, destination, extras = {}) {
  const distanceKm = Math.round(haversineKm(pickup, destination) * 100) / 100;
  const q = await api('POST', '/passenger/fare-quote', token, {
    pickup,
    destination,
    distanceKm,
    routeIsEstimated: false,
    selectedCategory: 'standard',
    passengerCount: extras.passengerCount || 1,
  });
  const fareQuoteId = q.json?.quoteId || q.json?.fareQuoteId || q.json?.id;
  return { ...q, fareQuoteId, distanceKm };
}

async function createScheduledTrip(token, opts) {
  const { pickup, destination, scheduledFor, rideProduct, seatsRequested, departureCity, destinationCity, distanceKm } =
    opts;
  const fq = await fareQuote(token, pickup, destination, { passengerCount: opts.passengerCount || 1 });
  if (fq.status !== 200 && fq.status !== 201) {
    return { create: { status: 0, json: { error: 'fare-quote failed', fareQuote: fq } }, fareQuote: fq };
  }
  const body = {
    pickupLocation: pickup,
    destination,
    bookingType: 'SCHEDULED',
    scheduledFor,
    rideProduct: rideProduct || 'STANDARD',
    paymentMethod: 'CASH',
    passengerCount: opts.passengerCount || 1,
    fareQuoteId: fq.fareQuoteId,
    distanceKm: distanceKm ?? fq.distanceKm,
    routeIsEstimated: false,
    rideCategory: 'standard',
    idempotencyKey: opts.idempotencyKey,
  };
  if (seatsRequested) body.seatsRequested = seatsRequested;
  if (departureCity) body.departureCity = departureCity;
  if (destinationCity) body.destinationCity = destinationCity;
  const create = await api('POST', '/trips', token, body);
  return { create, fareQuote: fq, body };
}

async function getTrip(token, tripId) {
  return api('GET', `/trips/${tripId}`, token);
}

async function driverHeartbeat(dToken) {
  return api('POST', '/driver/heartbeat', dToken, {
    latitude: RUSTENBURG.latitude,
    longitude: RUSTENBURG.longitude,
    locationUpdatedAt: Date.now(),
    isOnline: true,
    matchingLatitude: MATCHING_SANDTON.latitude,
    matchingLongitude: MATCHING_SANDTON.longitude,
  });
}

const evidence = {
  meta: {
    api: API,
    project: 'elitego-staging',
    runAt: new Date().toISOString(),
  },
  tests: {},
};

(async () => {
  if (!admin.apps.length) {
    try {
      admin.initializeApp({ projectId: 'elitego-staging' });
    } catch (e) {
      console.error('Firebase admin init failed', e.message);
      process.exit(1);
    }
  }

  let pToken;
  let dToken;
  try {
    const p = await signInPassword(PASSENGER_EMAIL, PASSENGER_PASS);
    pToken = p.idToken;
    evidence.meta.passengerAuth = { method: 'password', localId: p.localId };
  } catch (e) {
    pToken = await signInCustom(PASSENGER_UID);
    evidence.meta.passengerAuth = { method: 'customToken', uid: PASSENGER_UID, note: String(e.message).slice(0, 120) };
  }
  try {
    const d = await signInPassword(DRIVER_EMAIL, DRIVER_PASS);
    dToken = d.idToken;
    evidence.meta.driverAuth = { method: 'password', localId: d.localId };
  } catch (e) {
    dToken = await signInCustom(DRIVER_UID);
    evidence.meta.driverAuth = { method: 'customToken', uid: DRIVER_UID, note: String(e.message).slice(0, 120) };
  }

  const health = await fetch(`${API.replace('/api/v1', '')}/health`).then((r) => r.json()).catch(() => null);
  evidence.meta.health = health;

  const hb = await driverHeartbeat(dToken);
  evidence.driverHeartbeat = hb;

  const scheduledFor3h = Date.now() + 3 * 60 * 60 * 1000;

  // D — Scheduled STANDARD
  const dResult = await createScheduledTrip(pToken, {
    pickup: SANDTON,
    destination: ROSEBANK,
    scheduledFor: scheduledFor3h,
    rideProduct: 'STANDARD',
    idempotencyKey: `prod-d-${Date.now()}`,
  });
  const tripD = dResult.create.json?.tripId;
  let tripDVerify = null;
  let firestoreD = null;
  if (tripD) {
    tripDVerify = await getTrip(pToken, tripD);
    const snap = await admin.firestore().collection('trips').doc(tripD).get();
    firestoreD = snap.exists ? { status: snap.data().status, bookingType: snap.data().bookingType, scheduledFor: snap.data().scheduledFor } : null;
  }
  const offers1 = await api('GET', '/driver/offers', dToken);
  const offerHasD =
    tripD && Array.isArray(offers1.json?.offers)
      ? offers1.json.offers.some((o) => o.tripId === tripD)
      : false;
  const nearby = await api('GET', `/passenger/nearby-drivers?lat=${SANDTON.latitude}&lng=${SANDTON.longitude}`, pToken);
  const driverDoc = (await admin.firestore().collection('users').doc(DRIVER_UID).get()).data() || {};
  evidence.tests.D = {
    label: 'Scheduled STANDARD Sandton→Rosebank ~+3h',
    fareQuoteStatus: dResult.fareQuote?.status,
    createStatus: dResult.create.status,
    tripId: tripD || null,
    bookingReference: dResult.create.json?.bookingReference || null,
    apiStatusOnCreate: dResult.create.json?.status,
    getTripStatus: tripDVerify?.json?.status,
    firestoreStatus: firestoreD?.status,
    driverOfferListed: offerHasD,
    driverOffersCount: offers1.json?.offers?.length,
    matchingNote: offers1.json?.matchingNote,
    nearbyStatus: nearby.status,
    nearbyDriverCount: Array.isArray(nearby.json?.drivers) ? nearby.json.drivers.length : nearby.json?.count,
    driverGps: {
      lastKnownLocation: driverDoc.lastKnownLocation,
      matchingLocation: driverDoc.matchingLocation,
      isOnline: driverDoc.isOnline,
    },
    rawCreate: dResult.create.status >= 400 ? dResult.create.json : undefined,
  };

  // E1 — SHARE scheduled
  const e1Result = await createScheduledTrip(pToken, {
    pickup: SANDTON,
    destination: ROSEBANK,
    scheduledFor: scheduledFor3h + 15 * 60 * 1000,
    rideProduct: 'SHARE',
    seatsRequested: 2,
    idempotencyKey: `prod-e1-${Date.now()}`,
  });
  const tripE1 = e1Result.create.json?.tripId;
  let fsE1 = null;
  if (tripE1) {
    const snap = await admin.firestore().collection('trips').doc(tripE1).get();
    fsE1 = snap.data();
  }
  evidence.tests.E1 = {
    label: 'Scheduled SHARE seatsRequested=2',
    createStatus: e1Result.create.status,
    tripId: tripE1 || null,
    apiStatusOnCreate: e1Result.create.json?.status,
    rideProduct: e1Result.create.json?.rideProduct,
    shareStatus: fsE1?.shareStatus || e1Result.create.json?.shareStatus,
    firestoreStatus: fsE1?.status,
    rejection: e1Result.create.status >= 400 ? e1Result.create.json : undefined,
  };

  // E2 — CITY_TO_CITY scheduled JHB→PTA
  const distE2 = Math.round(haversineKm(JHB, PTA) * 100) / 100;
  const e2Result = await createScheduledTrip(pToken, {
    pickup: JHB,
    destination: PTA,
    scheduledFor: scheduledFor3h + 30 * 60 * 1000,
    rideProduct: 'CITY_TO_CITY',
    departureCity: 'Johannesburg',
    destinationCity: 'Pretoria',
    distanceKm: distE2,
    idempotencyKey: `prod-e2-${Date.now()}`,
  });
  const tripE2 = e2Result.create.json?.tripId;
  let fsE2 = null;
  if (tripE2) {
    const snap = await admin.firestore().collection('trips').doc(tripE2).get();
    fsE2 = snap.data();
  }
  const offers2 = await api('GET', '/driver/offers', dToken);
  const offerHasE2 =
    tripE2 && Array.isArray(offers2.json?.offers)
      ? offers2.json.offers.some((o) => o.tripId === tripE2)
      : false;
  evidence.tests.E2 = {
    label: 'Scheduled CITY_TO_CITY JHB→PTA',
    distanceKm: distE2,
    createStatus: e2Result.create.status,
    tripId: tripE2 || null,
    firestoreStatus: fsE2?.status,
    departureCity: fsE2?.departureCity,
    destinationCity: fsE2?.destinationCity,
    tripCategory: fsE2?.tripCategory,
    driverOfferListed: offerHasE2,
    rejection: e2Result.create.status >= 400 ? e2Result.create.json : undefined,
  };

  // F1 — Elite Send
  const sendBody = {
    serviceLine: 'ELITE_SEND',
    prohibitedItemsAccepted: true,
    sender: { name: 'API Test Sender', phone: '+27821234567', collectionInstructions: 'Reception' },
    recipient: {
      name: 'API Test Recipient',
      phone: '+27831234567',
      deliveryInstructions: 'Gate call',
    },
    collection: { ...SANDTON, address: 'Sandton Send collection' },
    delivery: { ...ROSEBANK, address: 'Rosebank Send delivery' },
    parcel: { category: 'SMALL', description: 'Documents — API test F1', weightKg: 1 },
    idempotencyKey: `prod-f1-${Date.now()}`,
  };
  const f1Create = await api('POST', '/passenger/elite-send', pToken, sendBody);
  const deliveryId = f1Create.json?.deliveryId;
  let f1Get1 = null;
  let f1Get2 = null;
  if (deliveryId) {
    f1Get1 = await api('GET', `/passenger/elite-send/${deliveryId}`, pToken);
    f1Get2 = await api('GET', `/passenger/elite-send/${deliveryId}`, pToken);
  }
  evidence.tests.F1 = {
    label: 'Elite Send POST /passenger/elite-send',
    createStatus: f1Create.status,
    deliveryId,
    bookingReference: f1Create.json?.bookingReference,
    status: f1Create.json?.status,
    pinsOnCreate: {
      collectionPin: f1Create.json?.collectionPin ?? null,
      deliveryPin: f1Create.json?.deliveryPin ?? null,
    },
    pinsOnGet1: {
      collectionPin: f1Get1?.json?.collectionPin ?? null,
      deliveryPin: f1Get2?.json?.deliveryPin ?? null,
    },
    pinsOnGet2: {
      collectionPin: f1Get2?.json?.collectionPin ?? null,
      deliveryPin: f1Get2?.json?.deliveryPin ?? null,
    },
    error: f1Create.status >= 400 ? f1Create.json : undefined,
  };

  // F2 — Elite Courier with sandbox CARD + gs:// photo ref (may fail without real upload)
  const f2Body = {
    serviceLine: 'ELITE_COURIER',
    paymentMethod: 'CARD',
    prohibitedItemsAccepted: true,
    sender: { name: 'Courier Test', phone: '+27821234567' },
    recipient: { name: 'Courier Recipient', phone: '+27831234567' },
    collection: { ...SANDTON, address: 'Sandton Courier collection' },
    delivery: { ...ROSEBANK, address: 'Rosebank Courier delivery' },
    parcel: {
      category: 'SMALL',
      description: 'Sealed box — API test F2',
      weightKg: 2,
      photoRefs: [`elite_courier_evidence/${PASSENGER_UID}/packaging_api_test_${Date.now()}.jpg`],
    },
    idempotencyKey: `prod-f2-${Date.now()}`,
  };
  const f2Create = await api('POST', '/passenger/elite-courier', pToken, f2Body);
  evidence.tests.F2 = {
    label: 'Elite Courier CARD + photoRefs path',
    createStatus: f2Create.status,
    deliveryId: f2Create.json?.deliveryId || null,
    status: f2Create.json?.status,
    paymentStatus: f2Create.json?.paymentStatus,
    error: f2Create.status >= 400 ? f2Create.json : f2Create.json?.error,
    fullError: f2Create.status >= 400 ? f2Create.json : undefined,
  };

  const outPath =
    process.env.OUT ||
    'C:/Users/cash/OneDrive/Desktop/AndroidStudioProjects/elite-go-api/scripts/products-df-api-20261205-result.json';
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});