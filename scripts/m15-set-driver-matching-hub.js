/** EMULATOR_PILOT only — pin matchingLocation to Sandton hub for corridor demo rides. */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const { db } = require('../dist/config/firebase');

const SANDTON = { latitude: -26.1076, longitude: 28.0567 };

async function main() {
  const uid = process.argv[2] || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  const now = Date.now();
  await db.collection('users').doc(uid).set(
    {
      isOnline: true,
      matchingLocation: {
        ...SANDTON,
        updatedAt: now,
        source: 'M15_PILOT_HUB',
      },
      lastKnownLocation: {
        ...SANDTON,
        updatedAt: now,
        clientUpdatedAt: now,
        receivedAt: now,
        accuracyMeters: 12,
        source: 'M15_PILOT_HUB',
      },
      lastHeartbeat: now,
      updatedAt: now,
    },
    { merge: true }
  );
  console.log(JSON.stringify({ uid, matchingLocation: SANDTON, at: now }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
