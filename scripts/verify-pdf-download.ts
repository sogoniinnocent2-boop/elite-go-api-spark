import { db } from '../src/config/firebase';
import { generateStatement, getWeeklyPeriod, getMonthlyPeriod, emailStatementToDriver } from '../src/services/statementService';
import fs from 'fs';

async function main() {
  const email = 'phys.driver@test.elitego';
  const password = 'TestPass123!';

  // Auth emulator sign-up / sign-in
  let authRes = await fetch(
    'http://localhost:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  if (!authRes.ok) {
    authRes = await fetch(
      'http://localhost:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
  }
  const auth = (await authRes.json()) as { localId: string; idToken: string };
  const uid = auth.localId;
  const token = auth.idToken;

  await db.collection('users').doc(uid).set(
    {
      uid,
      fullName: 'Physical Test Driver',
      email,
      phone: '+27821234567',
      role: 'DRIVER',
      verificationStatus: 'APPROVED',
      createdAt: Date.now(),
    },
    { merge: true }
  );

  const thur = new Date('2026-11-05T10:00:00Z').getTime();
  const week = getWeeklyPeriod(thur);
  const month = getMonthlyPeriod(thur);
  const weekly = await generateStatement(uid, 'WEEKLY', week.start, week.end, 'Physical Test Driver', email);
  const monthly = await generateStatement(uid, 'MONTHLY', month.start, month.end, 'Physical Test Driver', null);
  const emailResult = await emailStatementToDriver(weekly, email, 'Physical Test Driver');

  const wRes = await fetch(`http://localhost:3001/api/v1/financial/statements/${weekly.statementId}/pdf`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const mRes = await fetch(`http://localhost:3001/api/v1/financial/statements/${monthly.statementId}/pdf`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const wBuf = Buffer.from(await wRes.arrayBuffer());
  const mBuf = Buffer.from(await mRes.arrayBuffer());
  fs.writeFileSync('weekly-api.pdf', wBuf);
  fs.writeFileSync('monthly-api.pdf', mBuf);

  // Ownership negative check with a different authenticated driver
  const otherAuthRes = await fetch(
    'http://localhost:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `other-${Date.now()}@test.elitego`,
        password: 'TestPass123!',
        returnSecureToken: true,
      }),
    }
  );
  const otherAuth = (await otherAuthRes.json()) as { idToken: string };
  const other = await fetch(`http://localhost:3001/api/v1/financial/statements/${weekly.statementId}/pdf`, {
    headers: { Authorization: `Bearer ${otherAuth.idToken}` },
  });

  const unauth = await fetch(`http://localhost:3001/api/v1/financial/statements/${weekly.statementId}/pdf`);

  const out = {
    uid,
    weeklyStatus: wRes.status,
    weeklyContentType: wRes.headers.get('content-type'),
    weeklyDisposition: wRes.headers.get('content-disposition'),
    weeklyBytes: wBuf.length,
    weeklyHeader: wBuf.subarray(0, 5).toString('latin1'),
    monthlyStatus: mRes.status,
    monthlyContentType: mRes.headers.get('content-type'),
    monthlyDisposition: mRes.headers.get('content-disposition'),
    monthlyBytes: mBuf.length,
    monthlyHeader: mBuf.subarray(0, 5).toString('latin1'),
    otherDriverStatus: other.status,
    unauthenticatedStatus: unauth.status,
    emailStatus: emailResult.emailStatus,
    emailEvidence: emailResult.evidence,
  };
  fs.writeFileSync('verify-pdf-result.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
