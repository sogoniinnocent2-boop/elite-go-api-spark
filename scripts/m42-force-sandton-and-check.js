const { db } = require('../src/config/firebase');
const { listNearbyEligibleDrivers } = require('../src/services/nearbyDriversService');

const KEEP = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const LAT = -26.1076;
const LNG = 28.0567;

(async () => {
  for (let i = 0; i < 5; i += 1) {
    const now = Date.now();
    await db.collection('users').doc(KEEP).set(
      {
        isOnline: true,
        verificationStatus: 'APPROVED',
        accountStatus: 'ACTIVE',
        lastKnownLocation: {
          latitude: LAT,
          longitude: LNG,
          updatedAt: now,
          receivedAt: now,
          clientUpdatedAt: now,
          accuracyMeters: 8,
          headingDegrees: 90,
        },
        lastHeartbeat: now,
      },
      { merge: true }
    );
    const snap = await db.collection('users').where('role', '==', 'DRIVER').where('isOnline', '==', true).get();
    for (const x of snap.docs) {
      if (x.id !== KEEP) await x.ref.update({ isOnline: false });
    }
  }

  const d = (await db.collection('users').doc(KEEP).get()).data();
  console.log('driverLoc', JSON.stringify(d.lastKnownLocation));
  const nearby = await listNearbyEligibleDrivers({ latitude: LAT, longitude: LNG, radiusKm: 20, category: 'standard' });
  console.log('nearby', nearby.count, nearby.note);

  const trip = await db.collection('trips').doc('VrpxotoJiVoOrBI7Pbbq').get();
  console.log('trip', JSON.stringify({ exists: trip.exists, ...(trip.data() || {}) }).slice(0, 800));

  const offerPaths = [
    db.collection('users').doc(KEEP).collection('offers'),
    db.collection('driverOffers'),
    db.collection('tripOffers'),
  ];
  for (const col of offerPaths) {
    try {
      const s = await col.limit(5).get();
      console.log('col', col.path || '(unknown)', 'size', s.size);
      for (const doc of s.docs) console.log(' ', doc.id, JSON.stringify(doc.data()).slice(0, 250));
    } catch (e) {
      console.log('colErr', e.message);
    }
  }

  // Also search trip subcollection
  try {
    const s = await db.collection('trips').doc('VrpxotoJiVoOrBI7Pbbq').collection('offers').get();
    console.log('tripOffers', s.size);
  } catch (e) {
    console.log('tripOffersErr', e.message);
  }

  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
