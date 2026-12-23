process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const admin = require('firebase-admin');
const { db } = require('../dist/config/firebase');

const API = 'http://127.0.0.1:3001/api/v1';
const TRIP_ID = process.argv[2] || 'fDeatOvybRGbDehCX7l1';
const DRIVER_UID = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const PASSENGER_UID = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';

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
  if (!json.idToken) throw new Error(JSON.stringify(json));
  return json.idToken;
}

async function api(method, path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `m15c-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
  const tripSnap = await db.collection('trips').doc(TRIP_ID).get();
  const trip = tripSnap.data() || {};
  const pin = String(trip.pickupPin || trip.passengerPin || '0921');
  const drv = await idTokenFor(DRIVER_UID);
  const pax = await idTokenFor(PASSENGER_UID);

  const steps = [];
  const run = async (name, method, path, token, body) => {
    const r = await api(method, path, token, body);
    steps.push({ name, status: r.status, body: r.json });
    return r;
  };

  await run('arrive', 'POST', `/trips/${TRIP_ID}/arrive`, drv, {});
  await run('verify-pin', 'POST', `/trips/${TRIP_ID}/verify-pin`, drv, { pin });
  await run('start', 'POST', `/trips/${TRIP_ID}/start`, drv, {});
  await run('complete', 'POST', `/trips/${TRIP_ID}/complete`, drv, {
    paymentMethod: 'CASH',
    distanceKm: 1.2,
  });
  await run('rate', 'POST', `/trips/${TRIP_ID}/rate`, pax, { rating: 5, comment: 'M15 Journey C' });

  const finalTrip = (await db.collection('trips').doc(TRIP_ID).get()).data();
  console.log(
    JSON.stringify(
      {
        tripId: TRIP_ID,
        pin,
        steps,
        finalStatus: finalTrip?.status,
        paymentStatus: finalTrip?.paymentStatus,
        driverUid: finalTrip?.driverUid,
        fareEstimate: finalTrip?.fareEstimate,
        driverEarningsCents: finalTrip?.driverEarningsCents ?? finalTrip?.driverNetCents,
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
