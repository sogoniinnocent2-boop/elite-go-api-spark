const admin = require('firebase-admin');
const fetch = require('node-fetch');
const { db } = require('../src/config/firebase');
const { getMatchedOffers } = require('../src/services/driverPortalService');

const KEEP = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const LAT = -26.1076;
const LNG = 28.0567;

async function pin() {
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

(async () => {
  for (let i = 0; i < 8; i += 1) {
    await pin();
    await new Promise((r) => setTimeout(r, 200));
  }
  const offers = await getMatchedOffers(KEEP);
  console.log(
    JSON.stringify(
      {
        offerCount: offers.offers?.length ?? 0,
        matchingNote: offers.matchingNote,
        offers: (offers.offers || []).slice(0, 3).map((o) => ({
          tripId: o.tripId,
          fare: o.passengerPayableCents ?? o.fareEstimateCents,
          pickup: o.pickupAddress,
          distanceKm: o.pickupDistanceKm,
        })),
      },
      null,
      2
    )
  );
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
