const { db } = require('./dist/config/firebase');
(async () => {
  const uid = 'jFdlVBUSn2Lf4npfUc0XwFWyi9U9';
  const snap = await db.collection('trips').where('passengerUid', '==', uid).limit(30).get();
  console.log('docs', snap.size);
  for (const d of snap.docs) {
    const s = d.data().status;
    console.log(d.id, s);
    if (['REQUESTED','ACCEPTED','ARRIVED','IN_PROGRESS'].includes(s)) {
      await d.ref.update({ status: 'CANCELLED', cancelledAt: Date.now(), cancelledBy: 'SYSTEM', cancelReason: 'M1B_RESET', updatedAt: Date.now() });
      console.log('cancelled', d.id);
    }
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
