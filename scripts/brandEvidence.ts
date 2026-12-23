/**
 * Generates REAL sample PDFs and email/verification HTML from the production code paths into an output directory, so they can be
 * inspected and rendered to screenshots. Local emulator only. Usage: ts-node scripts/brandEvidence.ts <outDir>
 */
process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
process.env.GCLOUD_PROJECT ||= 'szengo-3c533';
process.env.USE_EMULATOR = 'true';
process.env.NODE_ENV = 'test';
process.env.API_BASE_URL = 'https://verify.example.invalid';

import fs from 'fs';
import path from 'path';
import request from 'supertest';

async function main() {
  const out = path.resolve(process.argv[2] || 'evidence-out');
  fs.mkdirSync(out, { recursive: true });
  const { renderBrandedPdf, drawAuthenticityBlock } = await import('../src/documents/pdfBranding');
  const { generateStatementPDF } = await import('../src/services/statementService');
  const { generatePassengerGuidePdf, generateDriverDiscGuidePdf, passengerWelcomeText, welcomeHtml } = await import('../src/services/welcomeEmailService');
  const { DOCUMENT_EMAIL_TEMPLATES, renderEmail } = await import('../src/services/emailTemplates');
  const { renderBrandedEmailHtml } = await import('../src/documents/emailLayout');
  const { reserveDocument, finaliseDocument } = await import('../src/documents/documentRegistry');
  const { default: app } = await import('../src/app');

  const stmt: any = {
    statementId: 'sample', driverUid: 'sample', type: 'WEEKLY', statementNumber: 'STMT-W-20261207-0001', periodStart: Date.UTC(2026, 11, 1), periodEnd: Date.UTC(2026, 11, 7),
    grossEarningsCents: 123456, commissionCents: 18518, tipsCents: 5000, adjustmentsCents: 0, reversalsCents: 0, netEarningsCents: 109938, cashCommissionOwedCents: 2500,
    withdrawalsCents: 50000, withdrawalFeesCents: 0, openingBalanceCents: 0, closingBalanceCents: 59938, tripCount: 14, createdAt: Date.UTC(2026, 11, 8), isRevised: false,
  };
  const res = await reserveDocument({ kind: 'STATEMENT', title: 'Driver weekly earnings statement', ownerUid: 'sample-owner' });
  const statement = await generateStatementPDF(stmt, 'Sample Driver', { reference: res.reference, version: res.version, verifyUrl: res.verifyUrl, issuedAtMs: res.issuedAtMs });
  await finaliseDocument(res.docId, statement);
  fs.writeFileSync(path.join(out, 'pdf_statement.pdf'), statement);

  const marks = async (name: string, approval: any) => {
    const o = { title: 'Verification report', kindLabel: 'Verification report', reference: 'EG-VER-SAMPLE', version: 1, issuedAtMs: Date.UTC(2026, 11, 10), approval };
    const pdf = await renderBrandedPdf(o, (doc) => {
      doc.fillColor('#0D1712').fontSize(11).text('Sample body. The mark below reflects the real approval state of the record.');
      drawAuthenticityBlock(doc, o);
    });
    fs.writeFileSync(path.join(out, `pdf_mark_${name}.pdf`), pdf);
  };
  await marks('approved', 'APPROVED');
  await marks('pending', 'PENDING');
  await marks('rejected', 'REJECTED');

  const long = await renderBrandedPdf({ title: 'Multi-page layout check', kindLabel: 'Report', reference: 'EG-OTH-20261210-MULTI001', version: 1, issuedAtMs: Date.UTC(2026, 11, 10) }, (doc) => {
    for (let i = 0; i < 120; i++) doc.fillColor('#0D1712').font('Helvetica').fontSize(10).text(`Row ${i + 1}: sample entry used to check pagination, margins, header and footer on every page.`);
  });
  fs.writeFileSync(path.join(out, 'pdf_multipage.pdf'), long);
  fs.writeFileSync(path.join(out, 'pdf_guide_passenger.pdf'), await generatePassengerGuidePdf());
  fs.writeFileSync(path.join(out, 'pdf_guide_driver_disc.pdf'), await generateDriverDiscGuidePdf());

  const values = { 'Driver Name': 'Thandi Mokoena', 'Document Name': "Driver's licence", 'Expiry Date': '2027-01-15', 'Days Remaining': '14' };
  fs.writeFileSync(path.join(out, 'email_document_reminder_early.html'), renderEmail(DOCUMENT_EMAIL_TEMPLATES.EARLY, values).htmlBody);
  fs.writeFileSync(path.join(out, 'email_document_reminder_final.html'), renderEmail(Object.values(DOCUMENT_EMAIL_TEMPLATES).slice(-1)[0], values).htmlBody);
  fs.writeFileSync(path.join(out, 'email_welcome_passenger.html'), welcomeHtml(passengerWelcomeText('Naledi Dlamini'), 'PASSENGER'));
  fs.writeFileSync(path.join(out, 'email_security_notice.html'), renderBrandedEmailHtml({ heading: 'New sign-in to your account', bodyText: 'Hello Naledi,\n\nWe noticed a new sign-in to your Elite Go account. If this was you, no action is needed.\nIf it was not you, secure your account now.', category: 'SECURITY', reference: 'Security notice' }));
  fs.writeFileSync(path.join(out, 'email_marketing_with_preferences.html'), renderBrandedEmailHtml({ heading: 'New ways to earn with Elite Go', bodyText: 'Hello Thandi,\n\nHere is what is new this month.', category: 'MARKETING', preferencesUrl: 'https://app.example.invalid/settings/email', action: { label: 'See what is new', url: 'https://app.example.invalid/news' } }));
  const verify = await request(app).get(`/api/v1/documents/verify/${res.token}`);
  fs.writeFileSync(path.join(out, 'page_verify_genuine.html'), verify.text);
  const nf = await request(app).get(`/api/v1/documents/verify/${'A'.repeat(32)}`);
  fs.writeFileSync(path.join(out, 'page_verify_not_found.html'), nf.text);
  // eslint-disable-next-line no-console
  console.log('written to', out, fs.readdirSync(out).join(', '));
  process.exit(0);
}
main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
