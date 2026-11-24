/**
 * EMULATOR_PILOT only: cancel residual live Ride Now trips for the dual-device pilot accounts.
 * Does not touch production. Prefer cancelTripTrusted (ownership + status rules preserved).
 */
import { db } from '../src/config/firebase';
import { cancelTripTrusted } from '../src/services/tripLifecycle';

const LIVE = new Set(['REQUESTED', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']);

const PASSENGER_UID = process.env.M1_PASSENGER_UID || 'FVc4S3AiLJlqgfbPDL4grEA6bTwk';
const DRIVER_UID = process.env.M1_DRIVER_UID || 'LRAGBXkPpXTESTMbYcyMrCF1hWxp';

async function cancelFor(field: 'passengerUid' | 'driverUid', uid: string) {
  const snap = await db.collection('trips').where(field, '==', uid).get();
  const out: Array<{ id: string; status: string; result: string }> = [];
  for (const d of snap.docs) {
    const status = String(d.get('status') || '');
    if (!LIVE.has(status)) continue;
    try {
      const role = field === 'passengerUid' ? 'PASSENGER' : 'DRIVER';
      await cancelTripTrusted(d.id, uid, role, { preferRematch: false });
      out.push({ id: d.id, status, result: 'CANCELLED' });
      console.log(`[clean] ${d.id} was ${status} -> CANCELLED via ${role}`);
    } catch (e: any) {
      out.push({ id: d.id, status, result: `ERROR: ${e?.message || e}` });
      console.warn(`[clean] ${d.id} failed: ${e?.message || e}`);
    }
  }
  return out;
}

async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST && process.env.ALLOW_NON_EMULATOR_CLEAN !== '1') {
    console.error('Refusing: FIRESTORE_EMULATOR_HOST not set (EMULATOR_PILOT only).');
    process.exit(2);
  }
  console.log('Cleaning live trips for passenger/driver on', process.env.FIRESTORE_EMULATOR_HOST);
  const a = await cancelFor('passengerUid', PASSENGER_UID);
  const b = await cancelFor('driverUid', DRIVER_UID);
  // Also scan any ACCEPTED with no matching cancel above (orphan PIN residual)
  const accepted = await db.collection('trips').where('status', '==', 'ACCEPTED').get();
  const extras: typeof a = [];
  for (const d of accepted.docs) {
    const pax = d.get('passengerUid');
    const drv = d.get('driverUid');
    try {
      if (pax) {
        await cancelTripTrusted(d.id, String(pax), 'PASSENGER', { preferRematch: false });
      } else if (drv) {
        await cancelTripTrusted(d.id, String(drv), 'DRIVER', { preferRematch: false });
      } else {
        await d.ref.update({ status: 'CANCELLED', updatedAt: Date.now(), cancelReason: 'M1_CLEAN_ORPHAN' });
      }
      extras.push({ id: d.id, status: 'ACCEPTED', result: 'CANCELLED' });
      console.log(`[clean-extra] ${d.id} ACCEPTED cleared`);
    } catch (e: any) {
      extras.push({ id: d.id, status: 'ACCEPTED', result: `ERROR: ${e?.message || e}` });
      console.warn(`[clean-extra] ${d.id} failed: ${e?.message || e}`);
    }
  }
  console.log(JSON.stringify({ passenger: a, driver: b, extras }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
