const admin = require('firebase-admin');
const fetch = require('node-fetch');
const { db } = require('../src/config/firebase');

const KEEP = 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
const PAX = 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
const API = 'http://127.0.0.1:3001/api/v1';
const AUTH = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key';

async function idToken(uid) {
  const token = await admin.auth().createCustomToken(uid);
  const res = await fetch(AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, returnSecureToken: true }),
  });
  const json = await res.json();
  if (!json.idToken) throw new Error('no idToken ' + JSON.stringify(json));
  return json.idToken;
}

(async () => {
  const d = (await db.collection('users').doc(KEEP).get()).data() || {};
  console.log('driverLoc', JSON.stringify(d.lastKnownLocation));
  console.log('isOnline', d.isOnline, 'verification', d.verificationStatus, 'account', d.accountStatus);
  console.log('vehicleInfo', JSON.stringify(d.vehicleInfo));
  const online = await db.collection('users').where('role', '==', 'DRIVER').where('isOnline', '==', true).get();
  console.log('onlineCount', online.size, online.docs.map((x) => x.id).slice(0, 8));

  const paxTok = await idToken(PAX);
  const nearbyUrl = API + '/passenger/nearby-drivers?lat=-26.1076&lng=28.0567&radiusKm=20';
  const nearby = await fetch(nearbyUrl, { headers: { Authorization: 'Bearer ' + paxTok } });
  console.log('nearby', nearby.status, (await nearby.text()).slice(0, 2000));

  const drvTok = await idToken(KEEP);
  for (const path of ['/driver/online-eligibility', '/drivers/me/online-eligibility', '/disc/my']) {
    const r = await fetch(API + path, { headers: { Authorization: 'Bearer ' + drvTok } });
    console.log(path, r.status, (await r.text()).slice(0, 800));
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
