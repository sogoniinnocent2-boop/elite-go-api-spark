const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const q = await admin.firestore().collection('notificationLogs').orderBy('createdAt','desc').limit(8).get().catch(async () => {
    return admin.firestore().collection('notificationLogs').limit(8).get();
  });
  console.log('LOGS', q.size);
  q.docs.forEach(d => {
    const x = d.data();
    console.log(d.id, JSON.stringify({
      status: x.status, eventType: x.eventType || x.type, tripId: x.tripId, userId: x.userId || x.uid,
      messageIds: x.messageIds || x.fcmMessageIds, createdAt: x.createdAt || x.at || x.timestamp
    }).slice(0,350));
  });
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
