const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'szengo-3c533' });
const db = admin.firestore();
(async () => {
  const uid = process.argv[2] || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  const u = (await db.collection('users').doc(uid).get()).data() || {};
  const now = Date.now();
  const pick = (k) => (u[k] === undefined ? undefined : u[k]);
  console.log(JSON.stringify({
    isOnline: pick('isOnline'),
    driverStatus: pick('driverStatus'),
    lastHeartbeatAt: pick('lastHeartbeatAt'),
    heartbeatAgeS: u.lastHeartbeatAt ? Math.round((now - u.lastHeartbeatAt) / 1000) : null,
    matchingLocation: pick('matchingLocation'),
    lastKnownLocation: pick('lastKnownLocation'),
    locationUpdatedAt: pick('locationUpdatedAt'),
  }, null, 1));
  const tripId = process.argv[3];
  if (tripId) {
    const t = (await db.collection('trips').doc(tripId).get()).data() || {};
    console.log(JSON.stringify({ status: t.status, driverUid: t.driverUid, passengerRating: t.passengerRating, driverRating: t.driverRating, completedAt: t.completedAt, paymentStatus: t.paymentStatus, finalFareCents: t.finalFareCents, fareEstimate: t.fareEstimate }, null, 1));
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
