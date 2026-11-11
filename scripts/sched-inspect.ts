/**
 * Read-only trip / delivery / conversation inspect for E2E evidence.
 * Usage:
 *   npx ts-node --transpile-only scripts/sched-inspect.ts trip <tripId>
 *   npx ts-node --transpile-only scripts/sched-inspect.ts tripByPassenger <uid> [limit]
 *   npx ts-node --transpile-only scripts/sched-inspect.ts delivery <id>
 *   npx ts-node --transpile-only scripts/sched-inspect.ts deliveriesByPassenger <uid>
 *   npx ts-node --transpile-only scripts/sched-inspect.ts conv <serviceType> <bookingId>
 */
import { db } from '../src/config/firebase';
import crypto from 'crypto';

function redact(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  const out: any = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (/pin|code|phone|hash|token|password|secret/i.test(k) && typeof v === 'string') {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redact(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'trip') {
    const snap = await db.collection('trips').doc(a).get();
    console.log(JSON.stringify(snap.exists ? { id: snap.id, ...redact(snap.data()) } : null, null, 2));
    return;
  }
  if (cmd === 'tripByPassenger') {
    const lim = Number(b || 8);
    const snap = await db.collection('trips').where('passengerUid', '==', a).limit(40).get();
    const rows = snap.docs
      .map((d) => ({ id: d.id, ...redact(d.data()) }))
      .sort((x: any, y: any) => Number(y.createdAt || 0) - Number(x.createdAt || 0))
      .slice(0, lim);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (cmd === 'delivery') {
    const snap = await db.collection('elite_send_deliveries').doc(a).get();
    console.log(JSON.stringify(snap.exists ? { id: snap.id, ...redact(snap.data()) } : null, null, 2));
    return;
  }
  if (cmd === 'deliveriesByPassenger') {
    const snap = await db
      .collection('elite_send_deliveries')
      .where('passengerUid', '==', a)
      .limit(20)
      .get();
    const rows = snap.docs.map((d) => ({ id: d.id, ...redact(d.data()) }));
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (cmd === 'conv') {
    const id = crypto.createHash('sha256').update(`${a}:${b}`).digest('hex').slice(0, 40);
    const snap = await db.collection('booking_conversations').doc(id).get();
    let messages: any[] = [];
    if (snap.exists) {
      const ms = await snap.ref.collection('messages').orderBy('createdAt', 'asc').limit(50).get();
      messages = ms.docs.map((d) => ({ id: d.id, ...redact(d.data()) }));
    }
    console.log(JSON.stringify({ conversationId: id, exists: snap.exists, data: redact(snap.data()), messages }, null, 2));
    return;
  }
  console.error('Unknown command');
  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
