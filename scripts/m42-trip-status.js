const { db } = require('../src/config/firebase');

const TRIP = process.argv[2] || 'VrpxotoJiVoOrBI7Pbbq';

(async () => {
  const t = (await db.collection('trips').doc(TRIP).get()).data() || {};
  const pinFields = {};
  for (const k of Object.keys(t)) {
    if (/pin|PIN|code/i.test(k)) pinFields[k] = t[k];
  }
  console.log(
    JSON.stringify(
      {
        status: t.status,
        driverUid: t.driverUid,
        passengerUid: t.passengerUid,
        pinFields,
        pickup: t.pickupLocation,
        destination: t.destination,
        fareEstimateCents: t.fareEstimateCents,
        passengerPayableCents: t.passengerPayableCents,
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
