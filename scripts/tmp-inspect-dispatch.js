const admin = require('firebase-admin');
if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'elitego-staging' });
}
const db = admin.firestore();
(async () => {
  const tripId = process.argv[2] || 'gwsjiRW4qmHyanzfsxY7';
  const trip = (await db.collection('trips').doc(tripId).get()).data();
  console.log('TRIP', JSON.stringify({
    id: tripId,
    status: trip.status,
    fareEstimate: trip.fareEstimate,
    lastFareIncrease: trip.lastFareIncrease || null,
    offerVersion: trip.offerVersion || null,
    originalFareEstimate: trip.originalFareEstimate || null,
    notifiedDriverUids: trip.notifiedDriverUids || [],
    pickup: trip.pickupLocation,
    vehicleType: trip.vehicleType,
    rideCategory: trip.rideCategory,
  }, null, 2));

  const drivers = await db.collection('users').where('role', 'in', ['DRIVER', 'ELITE_DRIVER']).limit(20).get();
  const online = [];
  for (const d of drivers.docs) {
    const u = d.data();
    const name = String(u.fullName || u.displayName || '');
    if (!/Innocent/i.test(name) && d.id !== 'drqYky0cN1SpJb8Kj9YWVtDxMQX2') continue;
    online.push({
      uid: d.id,
      name,
      role: u.role,
      status: u.status,
      isOnline: u.isOnline,
      driverStatus: u.driverStatus,
      approvalStatus: u.approvalStatus,
      location: u.location || u.lastKnownLocation || null,
      locationUpdatedAt: u.locationUpdatedAt || u.lastLocationAt || null,
      vehicleInfo: u.vehicleInfo || null,
      serviceTypes: u.serviceTypes || u.rideCategories || null,
    });
  }
  // also fetch by known uid
  const known = await db.collection('users').doc('drqYky0cN1SpJb8Kj9YWVtDxMQX2').get();
  if (known.exists) {
    const u = known.data();
    console.log('DRIVER_INNOCENT', JSON.stringify({
      uid: known.id,
      name: u.fullName || u.displayName,
      role: u.role,
      status: u.status,
      isOnline: u.isOnline,
      availability: u.availability,
      driverOnline: u.driverOnline,
      approvalStatus: u.approvalStatus,
      verificationStatus: u.verificationStatus,
      location: u.location || u.lastKnownLocation || u.currentLocation || null,
      locationUpdatedAt: u.locationUpdatedAt || u.lastLocationAt || u.gpsUpdatedAt || null,
      vehicleInfo: u.vehicleInfo || null,
      keys: Object.keys(u).sort(),
    }, null, 2));
  } else {
    console.log('DRIVER_INNOCENT_MISSING');
  }
  console.log('MATCHES', JSON.stringify(online, null, 2));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
