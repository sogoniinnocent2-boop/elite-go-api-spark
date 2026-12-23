process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const { listNearbyEligibleDrivers } = require('../dist/services/nearbyDriversService');
const { checkEliteDriverOnlineEligibility } = require('../dist/services/driverOnlineEligibility');
const { db } = require('../dist/config/firebase');

async function main() {
  const uid = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  const user = (await db.collection('users').doc(uid).get()).data();
  const eligibility = await checkEliteDriverOnlineEligibility(uid, user);
  const nearby = await listNearbyEligibleDrivers({
    latitude: -26.1076,
    longitude: 28.0567,
    radiusKm: 20,
    limit: 10,
  });
  console.log(
    JSON.stringify(
      {
        isOnline: user?.isOnline,
        lastKnownLocation: user?.lastKnownLocation,
        matchingLocation: user?.matchingLocation,
        tripCategories: user?.tripCategories,
        pickupRadiusKm: user?.pickupRadiusKm,
        eligibility,
        nearbyCount: nearby?.drivers?.length ?? nearby?.length ?? nearby,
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
