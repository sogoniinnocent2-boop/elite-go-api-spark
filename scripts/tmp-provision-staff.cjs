const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const email = 'elitego.staff.ops.verify@theelitecrew.test';
  const password = 'StaffOpsVerify12!';
  let user;
  try {
    user = await admin.auth().getUserByEmail(email);
  } catch {
    user = await admin.auth().createUser({ email, password, emailVerified: true, displayName: 'Staff Ops Verify' });
  }
  await admin.auth().updateUser(user.uid, { password });
  await admin.auth().setCustomUserClaims(user.uid, { role: 'OPERATIONS_ADMIN', admin: true });
  await admin.firestore().collection('users').doc(user.uid).set({
    role: 'OPERATIONS_ADMIN',
    email,
    displayName: 'Staff Ops Verify',
    createdAt: Date.now(),
    stagingVerifyAccount: true,
  }, { merge: true });
  console.log(JSON.stringify({ uid: user.uid, email, role: 'OPERATIONS_ADMIN' }));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
