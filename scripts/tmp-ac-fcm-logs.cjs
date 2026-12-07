const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const ids = ['cPJT4iDXbvwoBeLFKwii','kCYU5ZyaYqsh24igHHnJ'];
  for (const tripId of ids) {
    const q = await admin.firestore().collection('notificationLogs').where('tripId','==',tripId).get();
    console.log('===', tripId, 'count', q.size);
    const rows = q.docs.map(d => {
      const x = d.data();
      return {
        id: d.id,
        status: x.status,
        eventType: x.eventType || x.type,
        userId: x.userId || x.uid || x.recipientUid,
        messageIds: x.messageIds || x.fcmMessageIds || [],
        createdAt: x.createdAt?.toMillis?.() || x.createdAt?._seconds || x.createdAt || x.at
      };
    }).sort((a,b)=>Number(a.createdAt||0)-Number(b.createdAt||0));
    for (const r of rows) console.log(JSON.stringify(r));
  }
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
