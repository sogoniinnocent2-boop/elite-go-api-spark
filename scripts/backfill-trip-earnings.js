/**
 * Backfill missing TRIP_EARNING rows for COMPLETED cash trips that only have CASH_COMMISSION_OWED.
 * Idempotent via EARNING-{tripId} keys. Emulator-safe.
 */
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.USE_EMULATOR = 'true';
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'szengo-3c533';

const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });
const db = admin.firestore();
const crypto = require('crypto');

async function recordEarning(driverUid, tripId, grossFareCents, paymentMethod) {
  const idempotencyKey = `EARNING-${tripId}`;
  const txId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
  const ref = db.collection('driverTransactions').doc(txId);
  const existing = await ref.get();
  if (existing.exists) return { status: 'EXISTS', txId };
  const now = Date.now();
  const tx = {
    transactionId: txId,
    driverUid,
    type: 'TRIP_EARNING',
    amountCents: grossFareCents,
    currency: 'ZAR',
    tripId,
    withdrawalId: null,
    relatedTransactionId: null,
    description: `Backfill gross fare for completed trip ${tripId}`,
    status: 'CONFIRMED',
    paymentMethod: paymentMethod || 'CASH',
    idempotencyKey,
    createdAt: now,
    confirmedAt: now,
    auditRef: `BACKFILL-${tripId}`
  };
  await ref.set(tx);
  // Update wallet totals without treating cash as withdrawable
  const wref = db.collection('driverWallets').doc(driverUid);
  await db.runTransaction(async (t) => {
    const w = await t.get(wref);
    const cur = w.exists ? w.data() : {
      driverUid, availableBalanceCents: 0, pendingBalanceCents: 0, cashCommissionOwedCents: 0,
      totalEarnedCents: 0, totalWithdrawnCents: 0, currency: 'ZAR', updatedAt: now
    };
    cur.totalEarnedCents = (cur.totalEarnedCents || 0) + grossFareCents;
    cur.updatedAt = now;
    t.set(wref, cur, { merge: true });
  });
  return { status: 'CREATED', txId };
}

(async () => {
  const trips = await db.collection('trips').where('status', '==', 'COMPLETED').limit(200).get();
  let checked = 0, created = 0, skipped = 0, missingFare = 0;
  for (const d of trips.docs) {
    const t = d.data();
    const driverUid = t.driverUid;
    if (!driverUid) continue;
    checked++;
    const cents = typeof t.finalFareCents === 'number'
      ? t.finalFareCents
      : (typeof t.fareEstimateCents === 'number'
        ? t.fareEstimateCents
        : (typeof t.fareEstimate === 'number' ? Math.round(t.fareEstimate * 100) : null));
    if (cents == null || !Number.isFinite(cents) || cents < 0) { missingFare++; continue; }
    const key = `EARNING-${d.id}`;
    const txId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
    const exists = await db.collection('driverTransactions').doc(txId).get();
    if (exists.exists) { skipped++; continue; }
    const res = await recordEarning(driverUid, d.id, cents, t.paymentMethod || 'CASH');
    console.log(JSON.stringify({ tripId: d.id, driverUid, cents, ...res }));
    if (res.status === 'CREATED') created++;
  }
  console.log(JSON.stringify({ checked, created, skipped, missingFare }));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
