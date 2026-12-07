const admin = require('firebase-admin');
if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'szengo-3c533' });
}
const db = admin.firestore();
(async () => {
  const snap = await db.collection('trips').orderBy('createdAt', 'desc').limit(3).get();
  for (const d of snap.docs) {
    const t = d.data();
    console.log(
      JSON.stringify({
        id: d.id,
        status: t.status,
        fareEstimate: t.fareEstimate,
        originalFareEstimate: t.originalFareEstimate || null,
        offerVersion: t.offerVersion || null,
        lastFareIncrease: t.lastFareIncrease || null,
        passengerUid: t.passengerUid,
        driverUid: t.driverUid || null,
        bookingType: t.bookingType,
        notifiedCount: Array.isArray(t.notifiedDriverUids) ? t.notifiedDriverUids.length : 0,
        notifiedDriverUids: t.notifiedDriverUids || [], dispatch: t.dispatchStatus||t.matchingStatus||null,
        createdAt: t.createdAt,
        pickup: t.pickupLocation && t.pickupLocation.address,
        dest: t.destination && t.destination.address,
      })
    );
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});


