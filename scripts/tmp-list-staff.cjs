const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const list = await admin.auth().listUsers(50);
  const staffish = list.users.filter(u => {
    const c = u.customClaims || {};
    return c.role && String(c.role).includes('OPERATIONS') || String(c.role).includes('SUPPORT') || String(c.role).includes('STAFF') || c.role === 'OPERATIONS_ADMIN' || c.role === 'SUPPORT_AGENT';
  }).map(u => ({ email: u.email, claims: u.customClaims, uid: u.uid }));
  console.log('STAFF_USERS', JSON.stringify(staffish, null, 2));
  // sample finance denial: create ephemeral? skip — check middleware
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
