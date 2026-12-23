process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const { listNearbyEligibleDrivers } = require('../dist/services/nearbyDriversService');
const { db } = require('../dist/config/firebase');

async function main() {
  const uid = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  const user = (await db.collection('users').doc(uid).get()).data();
  const lat = Number(user?.lastKnownLocation?.latitude);
  const lng = Number(user?.lastKnownLocation?.longitude);
  const nearby = await listNearbyEligibleDrivers({
    latitude: lat,
    longitude: lng,
    radiusKm: 20,
  });
  console.log(
    JSON.stringify(
      {
        driverGps: { lat, lng, updatedAt: user?.lastKnownLocation?.updatedAt, isOnline: user?.isOnline },
        nearby,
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
