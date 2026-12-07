const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const a = (await admin.firestore().collection('trips').doc('cPJT4iDXbvwoBeLFKwii').get()).data();
  console.log(JSON.stringify({
    status: a.status,
    originalFareEstimate: a.originalFareEstimate,
    fareEstimate: a.fareEstimate,
    finalFare: a.finalFare,
    fareIncreaseHistory: a.fareIncreaseHistory,
    lastFareIncrease: a.lastFareIncrease,
    fareIncreaseAppliedAt: a.fareIncreaseAppliedAt,
    driverUid: a.driverUid,
    passengerUid: a.passengerUid,
    vehicleFromReceipt: a.receipt,
    pinAttempts: a.pinAttempts,
    pinVerifiedAt: a.pinVerifiedAt,
    pickupPinPlain: a.pickupPin || a.pin || null,
    statusTimes: {
      createdAt: a.createdAt, acceptedAt: a.acceptedAt, arrivedAt: a.arrivedAt,
      startedAt: a.startedAt, completedAt: a.completedAt
    },
    assignmentStatus: a.assignmentStatus,
    notifiedDriverUids: a.notifiedDriverUids,
    offerVersion: a.offerVersion,
  }, null, 2));

  const b = (await admin.firestore().collection('trips').doc('kCYU5ZyaYqsh24igHHnJ').get()).data();
  console.log(JSON.stringify({
    status: b.status,
    fareEstimate: b.fareEstimate,
    cancelReasonCode: b.cancelReasonCode,
    cancelReasonNote: b.cancelReasonNote,
    cancelledBy: b.cancelledBy,
    cancelAudit: b.cancelAudit,
    cancelDisclosure: b.cancelDisclosure,
    cancelPolicyCode: b.cancelPolicyCode,
    assignmentStatus: b.assignmentStatus,
    driverUid: b.driverUid || null,
    notifiedDriverUids: b.notifiedDriverUids,
    cancelledAt: b.cancelledAt,
  }, null, 2));

  // Driver vehicle profile
  const driverUid = a.driverUid;
  for (const col of ['drivers', 'users', 'driverProfiles', 'vehicles']) {
    try {
      const s = await admin.firestore().collection(col).doc(driverUid).get();
      if (s.exists) console.log('DRIVER_DOC', col, JSON.stringify(s.data()).slice(0, 600));
    } catch (e) {}
  }
  // Offers / matching leftovers
  for (const col of ['tripOffers', 'driverOffers', 'matchingQueue', 'offers']) {
    try {
      const q = await admin.firestore().collection(col).where('tripId', '==', 'cPJT4iDXbvwoBeLFKwii').limit(5).get();
      console.log('OFFER_COL', col, q.size);
    } catch (e) { console.log('OFFER_FAIL', col, e.message); }
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
