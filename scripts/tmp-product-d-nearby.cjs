const { assertEmulatorOnlyProbe, requireWebApiKeyFromEnv } = require('./_emulatorOnlyGuard.cjs');
assertEmulatorOnlyProbe({ api: process.env.API });
const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const api = process.env.API || 'http://127.0.0.1:3001/api/v1';
  const passengerUid = 'e1sGppSDSjdqWbTB9RvRVWJkELH3';
  const driverUid = 'drqYky0cN1SpJb8Kj9YWVtDxMQX2';
  const pTok = await admin.auth().createCustomToken(passengerUid);
  const dTok = await admin.auth().createCustomToken(driverUid);
  // Exchange custom token for id token needs API key
  const KEY = requireWebApiKeyFromEnv();
  async function idToken(custom) {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${key}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: custom, returnSecureToken: true })
    });
    const j = await r.json();
    if (!j.idToken) throw new Error(JSON.stringify(j));
    return j.idToken;
  }
  const pId = await idToken(pTok);
  const dId = await idToken(dTok);
  const scheduledFor = Date.now() + 2 * 60 * 60 * 1000; // +2h
  // Quote first if required
  let fareQuoteId = null;
  try {
    const q = await fetch(`${api}/trips/fare-quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pId}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pickup: { latitude: -26.1076, longitude: 28.0567, address: 'Sandton PILOT' },
        destination: { latitude: -26.1466, longitude: 28.0436, address: 'Rosebank Mall' },
        bookingType: 'SCHEDULED',
        rideProduct: 'STANDARD',
        scheduledFor,
        paymentMethod: 'CASH'
      })
    });
    const qj = await q.json();
    console.log('QUOTE_STATUS', q.status, JSON.stringify(qj).slice(0, 400));
    fareQuoteId = qj.fareQuoteId || qj.quoteId || qj.id || null;
  } catch (e) { console.log('QUOTE_ERR', e.message); }

  const body = {
    pickupLocation: { latitude: -26.1076, longitude: 28.0567, address: 'Sandton PILOT' },
    destination: { latitude: -26.1466, longitude: 28.0436, address: 'Rosebank Mall' },
    bookingType: 'SCHEDULED',
    rideProduct: 'STANDARD',
    scheduledFor,
    paymentMethod: 'CASH',
    passengerCount: 1
  };
  if (fareQuoteId) body.fareQuoteId = fareQuoteId;
  const create = await fetch(`${api}/trips`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pId}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const cj = await create.json();
  console.log('SCHEDULED_CREATE', create.status, JSON.stringify(cj).slice(0, 800));

  // Driver offers
  const offers = await fetch(`${api}/driver/offers`, { headers: { Authorization: `Bearer ${dId}` } });
  const oj = await offers.json();
  console.log('DRIVER_OFFERS', offers.status, JSON.stringify(oj).slice(0, 800));

  // Nearby with real Rustenburg-like coords vs Sandton pickup - verify hub not in nearby if driver lastKnown is far
  const nearby = await fetch(`${api}/passenger/nearby-drivers?lat=-26.1076&lng=28.0567`, {
    headers: { Authorization: `Bearer ${pId}` }
  });
  const nj = await nearby.json();
  console.log('NEARBY', nearby.status, JSON.stringify(nj).slice(0, 600));

  // Inspect driver location fields
  const ddoc = await admin.firestore().collection('users').doc(driverUid).get();
  const d = ddoc.data() || {};
  console.log('DRIVER_LOC', JSON.stringify({
    isOnline: d.isOnline,
    lastKnownLocation: d.lastKnownLocation,
    matchingLocation: d.matchingLocation || null
  }));

  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
