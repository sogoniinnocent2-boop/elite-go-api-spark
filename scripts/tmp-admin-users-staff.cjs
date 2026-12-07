const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const email = 'elitego.staff.ops.verify@theelitecrew.test';
  const user = await admin.auth().getUserByEmail(email);
  // Mirror founder admin_users shape if present
  const founder = await admin.firestore().collection('admin_users').doc('cCsHmkKuLUXVs1sGmkmc7HBgMgz1').get();
  console.log('FOUNDER_ADMIN_KEYS', founder.exists ? Object.keys(founder.data()).sort().join(',') : 'missing');
  const base = founder.exists ? founder.data() : {};
  await admin.firestore().collection('admin_users').doc(user.uid).set({
    uid: user.uid,
    email,
    role: 'OPERATIONS_ADMIN',
    displayName: 'Staff Ops Verify',
    active: true,
    status: 'ACTIVE',
    createdAt: Date.now(),
    stagingVerifyAccount: true,
    permissions: base.permissions || null,
  }, { merge: true });
  console.log('ADMIN_USER_WRITTEN', user.uid);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
