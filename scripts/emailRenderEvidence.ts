/**
 * Captures the REAL email messages produced by the production code paths (OTP, new-device alert, statement,
 * fleet-driver activation, work-invite, document reminders) and the real operating-disc PDF, with safe test data,
 * and writes them to an output directory for visual inspection. Local emulator only; nothing is sent.
 * Usage: ts-node scripts/emailRenderEvidence.ts <outDir>
 */
process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
process.env.GCLOUD_PROJECT ||= 'szengo-3c533';
process.env.USE_EMULATOR = 'true';
process.env.NODE_ENV = 'test';
delete process.env.JEST_WORKER_ID; // fleet activation has a test-skip branch; here we want the real path
process.env.EMAIL_PROVIDER = 'dev-console';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

type Captured = { subject: string; category?: string; textBody: string; htmlBody?: string; attachments?: string[]; to: string };

function saId(dob: string): string {
  const yymmdd = dob.replace(/-/g, '').slice(2);
  const seq = String(5000 + Math.floor(Math.random() * 4999)).padStart(4, '0');
  const base = `${yymmdd}${seq}08`; // citizen, 'A'
  let sum = 0;
  for (let i = 0; i < base.length; i++) {
    let d = Number(base[i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return base + String((10 - (sum % 10)) % 10);
}

async function main() {
  const out = path.resolve(process.argv[2] || 'email-evidence-out');
  fs.mkdirSync(out, { recursive: true });
  const captured: Captured[] = [];
  const emailService = require('../src/services/emailService');
  emailService.sendEmailWithRetry = async (m: any) => {
    captured.push({ subject: m.subject, category: m.category, textBody: m.textBody, htmlBody: m.htmlBody, attachments: (m.attachments || []).map((a: any) => a.filename), to: m.to });
    return { status: 'QUEUED', provider: 'capture', providerMessageId: null, evidence: 'CAPTURED_FOR_RENDERING_NOT_SENT', attemptCount: 1 };
  };
  const { db } = await import('../src/config/firebase');
  const run = `er${Date.now().toString(36)}`;
  const save = (name: string, m: Captured | undefined) => {
    if (!m) { console.error('NOT CAPTURED', name); return; }
    fs.writeFileSync(path.join(out, `${name}.html`), m.htmlBody || `<pre>${m.textBody}</pre>`);
    fs.writeFileSync(path.join(out, `${name}.txt`), `Subject: ${m.subject}\nCategory: ${m.category}\nAttachments: ${(m.attachments || []).join(', ') || 'none'}\n\n${m.textBody}\n`);
  };

  // 1. OTP + new-device alert (real service flow)
  const { startDriverOtpChallenge, verifyDriverOtpChallenge } = await import('../src/services/driverOtpService');
  const uid = `${run}-driver`;
  await db.collection('users').doc(uid).set({ role: 'DRIVER', email: `${run}@example.com`, fullName: 'Thandi Mokoena', accountStatus: 'ACTIVE' });
  const codeOf = (m: Captured) => /code is (\d{6})/.exec(m.textBody)![1];
  const c1 = await startDriverOtpChallenge({ uid, channel: 'EMAIL', deviceId: 'device-a', deviceLabel: 'Phone A' });
  const otpMail = captured[captured.length - 1];
  save('email_otp_code', otpMail);
  await verifyDriverOtpChallenge({ uid, challengeId: c1.challengeId, code: codeOf(otpMail), deviceId: 'device-a' });
  await db.collection('driver_otp_challenges').where('uid', '==', uid).get().then(async (s) => { for (const d of s.docs) await d.ref.set({ lastSentAt: 0, createdAt: 0 }, { merge: true }); });
  const c2 = await startDriverOtpChallenge({ uid, channel: 'EMAIL', deviceId: 'device-b', deviceLabel: 'Phone B' });
  const otpMail2 = captured[captured.length - 1];
  const before = captured.length;
  await verifyDriverOtpChallenge({ uid, challengeId: c2.challengeId, code: codeOf(otpMail2), deviceId: 'device-b' });
  save('email_new_device_alert', captured.length > before ? captured[captured.length - 1] : undefined);

  // 2. Statement email (with PDF attachment name)
  const { emailStatementToDriver, generateStatementPDF } = await import('../src/services/statementService');
  const stmt: any = {
    statementId: `${run}-stmt`, driverUid: uid, type: 'WEEKLY', statementNumber: 'STMT-W-20261207-0001', periodStart: Date.UTC(2026, 11, 1), periodEnd: Date.UTC(2026, 11, 7),
    grossEarningsCents: 123456, commissionCents: 18518, tipsCents: 5000, adjustmentsCents: 0, reversalsCents: 0, netEarningsCents: 109938, cashCommissionOwedCents: 2500,
    withdrawalsCents: 50000, withdrawalFeesCents: 0, openingBalanceCents: 0, closingBalanceCents: 59938, tripCount: 14, createdAt: Date.UTC(2026, 11, 8), isRevised: false,
  };
  const pdf = await generateStatementPDF(stmt, 'Thandi Mokoena');
  await db.collection('driverStatements').doc(stmt.statementId).set(stmt);
  await emailStatementToDriver(stmt, `${run}@example.com`, 'Thandi Mokoena', pdf);
  save('email_statement', captured[captured.length - 1]);
  // Long name / special characters stress
  const stress = { ...stmt, statementId: `${run}-stmt2`, statementNumber: 'STMT-M-20261231-0000000000123456789' };
  await db.collection('driverStatements').doc(stress.statementId).set(stress);
  await emailStatementToDriver(stress, `${run}2@example.com`, 'Nomvula Thandiwe Sibusisiwe Mkhize-van der Merwe <O\'Brien & Sons>', pdf);
  save('email_statement_stress_long_name', captured[captured.length - 1]);

  // 3. Fleet driver activation (real engine path, in-memory taxi db)
  const { createMemoryDb } = await import('../src/taxi/db');
  const taxi = await import('../src/taxi/engine');
  const mdb = createMemoryDb();
  const owner = `${run}-fleet`;
  await taxi.registerOperator(mdb, owner, {
    accountKind: 'FLEET_OWNER', fullName: 'Fleet Owner', businessName: 'Rustenburg Rapid Taxis', phone: '0711111111', email: `${run}-o@example.com`,
    saIdNumber: saId('1985-05-05'), servicesRequested: ['LOCAL'],
  });
  const op = await mdb.get('taxi_operators', owner);
  op!.applicationStatus = 'APPROVED';
  op!.accountStatus = 'APPROVED_PENDING_PAYMENT';
  await mdb.set('taxi_operators', owner, op!);
  await taxi.registerFleetDriver(mdb, owner, {
    fullName: 'Sipho Dlamini', phone: '0733333333', email: `${run}-d@example.com`, saIdNumber: saId('1980-01-01'), dateOfBirth: '1980-01-01',
    residentialAddress: '12 Rank Street', emergencyContactName: 'Family', emergencyContactPhone: '0744444444', emergencyRelationship: 'Sister', yearsDriving: '8',
    taxiExperience: 'Local routes', languages: 'English', townsAndRoutes: 'Rustenburg', licenceNumber: 'L123', licenceCode: 'C', licenceExpiry: '2028-01-01',
    prdpNumber: 'P123', prdpCategory: 'P', prdpExpiry: '2028-01-01', employmentStart: '2026-01-01', photographSubmitted: true, ownerConsent: true,
    servicesRequested: ['LOCAL'], clientRequestId: `${run}-drv`,
  });
  save('email_fleet_driver_activation', captured.find((m) => /fleet driver activation/i.test(m.subject)));

  // 4. Work-transport invitation (real builder; delivery adapters are dry-run only)
  const { buildWorkInviteEmail } = await import('../src/taxi/deliveryProviders');
  const inv = buildWorkInviteEmail({ employerName: 'MineCo Platinum Operations (Pty) Ltd', expiresAt: Date.now() + 7 * 86400000 });
  save('email_work_invite', { subject: inv.subject, category: 'TRANSACTIONAL', textBody: inv.textBody, htmlBody: inv.htmlBody, to: 'x' });
  const inv2 = buildWorkInviteEmail({ employerName: '<b>Bold & "Quoted" Employer</b> '.repeat(3), expiresAt: null });
  save('email_work_invite_stress', { subject: inv2.subject, category: 'TRANSACTIONAL', textBody: inv2.textBody, htmlBody: inv2.htmlBody, to: 'x' });

  // 5. Operating-disc PDF (real generator) incl. QR
  const QRCode = require('qrcode');
  const { generateDiscPDF } = await import('../src/services/discService');
  const disc: any = {
    discId: `${run}-disc`, discNumber: 'EG-7K3M9Q', driverUid: uid, driverName: 'Thandi Mokoena', vehicleRegNumber: 'CA123456', vehicleMake: 'Toyota', vehicleModel: 'Quantum',
    status: 'ACTIVE', issuedAt: Date.UTC(2026, 11, 1), expiresAt: Date.UTC(2027, 11, 1), qrDataUrl: await QRCode.toDataURL('https://verify.example.invalid/disc/EG-7K3M9Q'),
  };
  fs.writeFileSync(path.join(out, 'pdf_operating_disc_active.pdf'), await generateDiscPDF(disc));
  fs.writeFileSync(path.join(out, 'pdf_operating_disc_revoked.pdf'), await generateDiscPDF({ ...disc, status: 'REVOKED', driverName: 'Nomvula Thandiwe Sibusisiwe Mkhize-van der Merwe', vehicleModel: 'Quantum Sesfikile 16 Seater GL' }));

  fs.writeFileSync(path.join(out, '_captured_index.json'), JSON.stringify(captured.map((c) => ({ subject: c.subject, category: c.category, attachments: c.attachments })), null, 2));
  console.log('captured', captured.length, fs.readdirSync(out).join(', '));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
