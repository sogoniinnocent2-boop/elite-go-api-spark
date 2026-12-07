const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
admin
  .firestore()
  .collection('users')
  .doc('drqYky0cN1SpJb8Kj9YWVtDxMQX2')
  .get()
  .then((s) => {
    const u = s.data() || {};
    console.log(
      JSON.stringify(
        {
          lastKnownLocation: u.lastKnownLocation || null,
          location: u.location || null,
          workSession: u.workSession || null,
          lastHeartbeat: u.lastHeartbeat || null,
        },
        null,
        2
      )
    );
    process.exit(0);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
