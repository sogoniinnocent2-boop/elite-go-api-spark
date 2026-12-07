const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const ids = ['cPJT4iDXbvwoBeLFKwii', 'kCYU5ZyaYqsh24igHHnJ'];
  for (const id of ids) {
    const snap = await admin.firestore().collection('trips').doc(id).get();
    if (!snap.exists) { console.log('MISSING', id); continue; }
    const d = snap.data();
    const pick = {
      id,
      status: d.status,
      fare: d.fare ?? d.estimatedFare ?? d.finalFare,
      originalFare: d.originalFare ?? d.baseFare ?? d.initialFare,
      increasedFare: d.increasedFare ?? d.acceptedFare,
      fareIncreaseId: d.fareIncreaseId ?? d.increaseId ?? d.lastIncreaseId,
      fareHistory: d.fareHistory ?? d.fareIncreases ?? d.offers,
      driverId: d.driverId,
      vehicleId: d.vehicleId,
      vehicle: d.vehicle,
      passengerId: d.passengerId,
      cancellationReason: d.cancellationReason ?? d.cancelReason,
      pinVerifiedAt: d.pinVerifiedAt ?? d.pinVerified,
      pinHashPresent: !!(d.pinHash || d.pickupPinHash || d.tripPinHash),
      pinPlainExposed: !!(d.pin || d.pickupPin || d.tripPin),
      events: d.events || d.lifecycle || d.statusHistory || d.timeline,
      acceptedAt: d.acceptedAt,
      arrivedAt: d.arrivedAt,
      startedAt: d.startedAt ?? d.inProgressAt,
      completedAt: d.completedAt,
      cancelledAt: d.cancelledAt,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      matching: d.matching || d.dispatch || d.offerState,
    };
    console.log('===TRIP===' + id);
    console.log(JSON.stringify(pick, null, 2));
    // Also dump top-level keys for discovery
    console.log('KEYS=' + Object.keys(d).sort().join(','));
  }
  // Audit-like collections
  for (const col of ['auditLogs', 'audits', 'tripEvents', 'adminAuditLogs']) {
    try {
      const q = await admin.firestore().collection(col).where('tripId', 'in', ids).limit(20).get();
      console.log('COL', col, 'count', q.size);
      q.docs.forEach(doc => console.log(col, doc.id, JSON.stringify(doc.data()).slice(0, 300)));
    } catch (e) {
      console.log('COL_FAIL', col, e.message);
    }
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
