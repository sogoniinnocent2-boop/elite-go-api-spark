const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  for (const uid of ['e1sGppSDSjdqWbTB9RvRVWJkELH3','drqYky0cN1SpJb8Kj9YWVtDxMQX2']) {
    try {
      const u = await admin.auth().getUser(uid);
      console.log(uid, u.email, JSON.stringify(u.customClaims||{}));
    } catch (e) { console.log(uid, e.message); }
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
