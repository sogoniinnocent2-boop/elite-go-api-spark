const { db } = require('../src/config/firebase');

(async () => {
  const snap = await db.collection('users').limit(40).get();
  for (const d of snap.docs) {
    const x = d.data();
    console.log(
      [
        d.id,
        x.role,
        JSON.stringify(x.fullName || x.displayName || ''),
        'online=' + x.isOnline,
        x.verificationStatus || '',
      ].join(' | ')
    );
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
