import { db } from '../src/config/firebase';
import { generateStatement, getWeeklyPeriod, getMonthlyPeriod } from '../src/services/statementService';
import fs from 'fs';

async function main() {
  let snap = await db.collection('users').where('email', '==', 'stage3.driver@elitego.test').limit(1).get();
  if (snap.empty) {
    snap = await db.collection('users').where('fullName', '==', 'Stage3 Driver').limit(1).get();
  }
  if (snap.empty) {
    const all = await db.collection('users').where('role', '==', 'DRIVER').limit(30).get();
    const drivers = all.docs.map((d) => ({ id: d.id, email: d.data().email, name: d.data().fullName }));
    fs.writeFileSync('seed-stage3-result.json', JSON.stringify({ error: 'driver not found', drivers }, null, 2));
    console.log(JSON.stringify({ error: 'driver not found', drivers }, null, 2));
    process.exit(1);
  }
  const doc = snap.docs[0];
  const uid = doc.id;
  const name = doc.data().fullName || 'Stage3 Driver';
  const email = doc.data().email;
  const thur = new Date('2026-11-05T10:00:00Z').getTime();
  const week = getWeeklyPeriod(thur);
  const month = getMonthlyPeriod(thur);
  const weekly = await generateStatement(uid, 'WEEKLY', week.start, week.end, name, email ?? null);
  const monthly = await generateStatement(uid, 'MONTHLY', month.start, month.end, name, null);
  const out = {
    uid,
    email,
    weeklyId: weekly.statementId,
    weeklyNumber: weekly.statementNumber,
    monthlyId: monthly.statementId,
    monthlyNumber: monthly.statementNumber,
  };
  fs.writeFileSync('seed-stage3-result.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
