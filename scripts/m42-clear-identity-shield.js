const { db } = require('../src/config/firebase');

const UID = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';

(async () => {
  const now = Date.now();
  const snaps = [];
  snaps.push(await db.collection('identityChallenges').where('driverUid', '==', UID).get());
  snaps.push(await db.collection('identity_challenges').where('driverUid', '==', UID).get().catch(() => ({ docs: [], size: 0 })));
  snaps.push(await db.collection('users').doc(UID).collection('identityChallenges').get());
  snaps.push(await db.collectionGroup('identityChallenges').where('driverUid', '==', UID).get().catch(() => ({ docs: [], size: 0 })));

  let cleared = 0;
  for (const snap of snaps) {
    console.log('snapSize', snap.size);
    for (const d of snap.docs) {
      console.log(d.ref.path, JSON.stringify(d.data()).slice(0, 300));
      await d.ref.set(
        {
          status: 'PASSED',
          resolvedAt: now,
          reviewedAt: now,
          reviewOutcome: 'PASSED',
          adminNote: 'M42 clear for physical E2E',
        },
        { merge: true }
      );
      cleared += 1;
    }
  }

  await db.collection('users').doc(UID).set(
    {
      identityShieldStatus: 'CLEAR',
      identityChallengeStatus: 'PASSED',
      accountStatus: 'ACTIVE',
      accountRestricted: false,
      restrictedReason: null,
      updatedAt: now,
    },
    { merge: true }
  );

  console.log(JSON.stringify({ cleared, uid: UID }));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
