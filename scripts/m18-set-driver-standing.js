/**
 * M18 pilot helper — set replacement.driver standing / Identity Shield for E2E.
 * Usage:
 *   node scripts/m18-set-driver-standing.js RESTRICTED
 *   node scripts/m18-set-driver-standing.js ACTIVE
 *   node scripts/m18-set-driver-standing.js PENDING_SHIELD
 *   node scripts/m18-set-driver-standing.js CLEAR_SHIELD
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

const admin = require('firebase-admin');
if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'szengo-3c533' });
}
const db = admin.firestore();
const DRIVER_UID = process.env.EG_DRV_UID || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const action = String(process.argv[2] || 'ACTIVE').toUpperCase();

async function clearOpenChallenges() {
  const snap = await db.collection('identity_challenges').where('driverUid', '==', DRIVER_UID).limit(20).get();
  for (const doc of snap.docs) {
    const s = String(doc.data().status || '');
    if (['PENDING', 'RETRY_REQUIRED', 'REVIEW_REQUIRED', 'FAILED'].includes(s)) {
      await doc.ref.set(
        {
          status: 'VERIFIED',
          completedAt: Date.now(),
          decisionReason: 'M18_E2E_CLEAR',
          updatedAt: Date.now(),
        },
        { merge: true }
      );
    }
  }
}

async function main() {
  if (action === 'RESTRICTED' || action === 'ACTIVE' || action === 'DISABLED' || action === 'UNDER_REVIEW') {
    await db.collection('users').doc(DRIVER_UID).set(
      {
        accountStatus: action,
        status: action,
        isOnline: false,
        ...(action === 'ACTIVE'
          ? {
              onlineBlockedAt: admin.firestore.FieldValue.delete(),
              onlineBlockedReasons: admin.firestore.FieldValue.delete(),
            }
          : {
              onlineBlockedAt: Date.now(),
              onlineBlockedReasons: [`ACCOUNT_${action}`],
            }),
      },
      { merge: true }
    );
    if (action === 'ACTIVE') await clearOpenChallenges();
    console.log(JSON.stringify({ ok: true, action, driverUid: DRIVER_UID }));
    return;
  }
  if (action === 'CLEAR_SHIELD') {
    await clearOpenChallenges();
    console.log(JSON.stringify({ ok: true, action: 'CLEAR_SHIELD' }));
    return;
  }
  if (action === 'PENDING_SHIELD') {
    await db.collection('users').doc(DRIVER_UID).set(
      { accountStatus: 'ACTIVE', status: 'ACTIVE', isOnline: false },
      { merge: true }
    );
    await clearOpenChallenges();
    const ref = db.collection('identity_challenges').doc();
    await ref.set({
      challengeId: ref.id,
      driverUid: DRIVER_UID,
      status: 'PENDING',
      trigger: 'INTERVAL',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      dueAt: Date.now() + 15 * 60_000,
      completedAt: null,
    });
    console.log(JSON.stringify({ ok: true, action: 'PENDING_SHIELD', challengeId: ref.id }));
    return;
  }
  throw new Error(`Unknown action ${action}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
