/** Read-only Firestore inspector for AT_RISK two-device regression. */
import { db } from '../src/config/firebase';

async function main() {
  const mode = process.argv[2] || 'byRef';
  if (mode === 'byRef') {
    const ref = process.argv[3];
    const col = process.argv[4] || 'driver_journeys';
    const field = process.argv[5] || 'bookingReference';
    const snap = await db.collection(col).where(field, '==', ref).limit(5).get();
    const rows = snap.docs.map((d) => ({ id: d.id, ...sanitize(d.data()) }));
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (mode === 'doc') {
    const col = process.argv[3];
    const id = process.argv[4];
    const snap = await db.collection(col).doc(id).get();
    console.log(JSON.stringify({ id: snap.id, exists: snap.exists, data: sanitize(snap.data() || {}) }, null, 2));
    return;
  }
  if (mode === 'bookingsForJourney') {
    const journeyId = process.argv[3];
    const snap = await db.collection('journey_bookings').where('journeyId', '==', journeyId).get();
    const rows = snap.docs.map((d) => ({ id: d.id, ...sanitize(d.data()) }));
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  throw new Error(`Unknown mode ${mode}`);
}

function sanitize(data: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...data };
  for (const k of Object.keys(out)) {
    if (/pin|code|token|password|secret/i.test(k)) out[k] = '[REDACTED]';
  }
  return out;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
