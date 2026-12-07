const admin = require('firebase-admin');
if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'elitego-staging' });
}
const db = admin.firestore();
const auth = admin.auth();

(async () => {
  const emails = [
    'theelitecrew911@gmail.com',
    'theelitecrew911@gmail',
  ];
  for (const email of emails) {
    try {
      const u = await auth.getUserByEmail(email);
      console.log('auth', email, u.uid, JSON.stringify(u.customClaims || {}));
    } catch (e) {
      console.log('authMissing', email, e.errorInfo?.code || e.message);
    }
    const q = await db.collection('users').where('email', '==', email).limit(5).get();
    console.log('users', email, q.size);
    q.docs.forEach((d) => {
      const u = d.data();
      console.log(JSON.stringify({ id: d.id, email: u.email, role: u.role, adminRole: u.adminRole }));
    });
  }
  const adminUsers = await db.collection('admin_users').limit(20).get().catch(() => ({ docs: [], size: 0 }));
  console.log('admin_users', adminUsers.size);
  for (const d of adminUsers.docs || []) {
    console.log(JSON.stringify({ id: d.id, ...d.data(), email: d.data().email }));
  }
  // List a few auth users with admin claim via users collection role ADMIN
  const snap = await db.collection('users').where('role', '==', 'ADMIN').limit(20).get();
  console.log('users.role=ADMIN', snap.size);
  snap.docs.forEach((d) => {
    const u = d.data();
    console.log(JSON.stringify({ id: d.id, email: u.email, role: u.role, adminRole: u.adminRole }));
  });
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
