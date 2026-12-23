/* M42: keep Honor pilot sole online driver near passenger GPS */
const { db } = require('../src/config/firebase');

const KEEP = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';

(async () => {
  const paxSnap = await db
    .collection('users')
    .where('email', '==', 'replacement.passenger@elitego.test')
    .limit(1)
    .get();

  let lat = -25.59308;
  let lng = 27.1673267;
  let paxId = null;
  if (!paxSnap.empty) {
    paxId = paxSnap.docs[0].id;
    const p = paxSnap.docs[0].data();
    if (p.lastKnownLocation && p.lastKnownLocation.latitude != null) {
      lat = p.lastKnownLocation.latitude;
      lng = p.lastKnownLocation.longitude;
    }
    console.log('pax', paxId, JSON.stringify(p.lastKnownLocation || null));
  }

  const dref = db.collection('users').doc(KEEP);
  const d = (await dref.get()).data() || {};
  console.log('vehicleInfo', JSON.stringify(d.vehicleInfo || null));
  console.log('documentReview', JSON.stringify(d.documentReview || null));
  console.log('workSession', JSON.stringify(d.workSession || null));
  console.log('accountStatus', d.accountStatus);
  console.log('driverLocBefore', JSON.stringify(d.lastKnownLocation || null));

  const now = Date.now();
  await dref.set(
    {
      isOnline: true,
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      vehicleInfo: Object.assign({}, d.vehicleInfo || {}, {
        category: 'STANDARD',
        vehicleCategory: 'STANDARD',
        type: 'SEDAN',
        make: 'Toyota',
        model: 'Corolla',
        color: 'White',
        plate: 'EGP123GP',
        seats: 4,
      }),
      lastKnownLocation: {
        latitude: lat,
        longitude: lng,
        updatedAt: now,
        receivedAt: now,
        accuracyMeters: 8,
        headingDegrees: 90,
      },
      lastHeartbeat: now,
    },
    { merge: true }
  );

  const snap = await db
    .collection('users')
    .where('role', '==', 'DRIVER')
    .where('isOnline', '==', true)
    .get();
  let off = 0;
  for (const x of snap.docs) {
    if (x.id === KEEP) continue;
    await x.ref.update({ isOnline: false });
    off += 1;
  }

  console.log(JSON.stringify({ aligned: { lat, lng }, tookOffline: off, keep: KEEP }));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
