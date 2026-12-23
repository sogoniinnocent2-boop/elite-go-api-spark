/* M42: pin Honor sole-online driver GPS to Sandton for demo-route dispatch */
const { db } = require('../src/config/firebase');

const KEEP = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const LAT = -26.1076;
const LNG = 28.0567;
const MS = Number(process.env.PIN_MS || 2500);
const LOOPS = Number(process.env.PIN_LOOPS || 120);

async function pinOnce() {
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
  return off;
}

(async () => {
  for (let i = 0; i < LOOPS; i += 1) {
    const off = await pinOnce();
    console.log(JSON.stringify({ i, off, LAT, LNG, at: new Date().toISOString() }));
    await new Promise((r) => setTimeout(r, MS));
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
