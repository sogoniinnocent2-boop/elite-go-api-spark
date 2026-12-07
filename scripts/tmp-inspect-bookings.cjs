const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const trips = ['9A9Qm9I7cKl8YsEyaL2J','6y46FIW8mG09Mf8FG8D1','P3arPatP8B0cAPVCmUc8','cPJT4iDXbvwoBeLFKwii','kCYU5ZyaYqsh24igHHnJ'];
  for (const id of trips) {
    const s = await admin.firestore().collection('trips').doc(id).get();
    console.log('trip', id, s.exists ? JSON.stringify({status:s.data().status, bookingType:s.data().bookingType, rideProduct:s.data().rideProduct, tripCategory:s.data().tripCategory, shareStatus:s.data().shareStatus, driverUid:s.data().driverUid||null}) : 'MISSING');
  }
  for (const id of ['S5vsaS5U9sDRG4oaSc82','4yUtWg2A4N8QTDoSFbw3']) {
    const s = await admin.firestore().collection('elite_send_deliveries').doc(id).get();
    console.log('parcel', id, s.exists ? JSON.stringify({status:s.data().status, serviceLine:s.data().serviceLine, paymentStatus:s.data().paymentStatus, driverUid:s.data().driverUid||null}) : 'MISSING');
  }
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
