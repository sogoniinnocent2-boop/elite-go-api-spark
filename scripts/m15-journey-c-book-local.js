/**
 * M15 Journey C helper — book a LOCAL trip at the online driver's live GPS via Auth emulator + API.
 * Does not invent acceptance/completion; devices must accept/arrive/PIN/complete on-screen.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

const { db } = require('../dist/config/firebase');
const admin = require('firebase-admin');

const API = process.env.ELITE_GO_API || 'http://127.0.0.1:3001/api/v1';
const PASSENGER_UID = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
const DRIVER_UID = process.argv[2] || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';

async function idTokenFor(uid) {
  const custom = await admin.auth().createCustomToken(uid);
  const res = await fetch(
    `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: custom, returnSecureToken: true }),
    }
  );
  const json = await res.json();
  if (!json.idToken) throw new Error(`Auth emulator token failed: ${JSON.stringify(json)}`);
  return json.idToken;
}

async function api(method, path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `m15-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function main() {
  const driver = (await db.collection('users').doc(DRIVER_UID).get()).data();
  if (!driver?.isOnline) throw new Error('Driver is not online');
  const lat = Number(driver.lastKnownLocation?.latitude);
  const lng = Number(driver.lastKnownLocation?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('Driver has no GPS');

  const destLat = lat + 0.008;
  const destLng = lng + 0.008;
  const paxToken = await idTokenFor(PASSENGER_UID);

  const distanceKm = 1.2;
  const quote = await api('POST', '/passenger/fare-quote', paxToken, {
    pickup: {
      latitude: lat,
      longitude: lng,
      address: 'M15 local pickup (driver GPS corridor)',
    },
    destination: {
      latitude: destLat,
      longitude: destLng,
      address: 'M15 local destination (+~1km)',
    },
    distanceKm,
    routeIsEstimated: true,
    selectedCategory: 'standard',
    passengerCount: 1,
    paymentMethod: 'CASH',
  });

  if (quote.status >= 400) {
    console.log(JSON.stringify({ step: 'fare-quote', ...quote }, null, 2));
    process.exit(1);
  }

  const quoteId =
    quote.json.quoteId ||
    quote.json.fareQuoteId ||
    quote.json.id ||
    quote.json.quote?.quoteId ||
    quote.json.quote?.id;
  const fareEstimate =
    quote.json.fareEstimate ??
    quote.json.totalFare ??
    quote.json.categories?.standard?.fareEstimate ??
    quote.json.quote?.fareEstimate;

  const tripBody = {
    pickupLocation: {
      latitude: lat,
      longitude: lng,
      address: 'M15 local pickup (driver GPS corridor)',
    },
    destination: {
      latitude: destLat,
      longitude: destLng,
      address: 'M15 local destination (+~1km)',
    },
    distanceKm,
    rideCategory: 'standard',
    paymentMethod: 'CASH',
  };
  if (quoteId) tripBody.fareQuoteId = quoteId;
  if (fareEstimate != null) tripBody.fareEstimate = fareEstimate;
  if (quoteId) tripBody.quoteId = quoteId;

  const trip = await api('POST', '/trips', paxToken, tripBody);

  console.log(
    JSON.stringify(
      {
        driverGps: { lat, lng },
        quoteStatus: quote.status,
        quoteKeys: Object.keys(quote.json || {}),
        quoteId,
        fareEstimate,
        quoteSample: quote.json,
        tripStatus: trip.status,
        trip: trip.json,
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
