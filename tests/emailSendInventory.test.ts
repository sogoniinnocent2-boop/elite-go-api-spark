/**
 * Inventory + behaviour guard for every place the API sends email.
 * - A new sender must be added here deliberately (and categorised and branded), not slip in unreviewed.
 * - A retry must never drop the category (marketing consent) or silently send without an attachment.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { db } from '../src/config/firebase';
import { processEmailOutboxTick, sendEmailWithRetry, type EmailProvider, type EmailMessage } from '../src/services/emailService';
import { renderBrandedEmailHtml } from '../src/documents/emailLayout';

const SRC = path.resolve(__dirname, '..', 'src');
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** file (relative to src, forward slashes) -> number of sendEmailWithRetry call sites, reviewed for category + branded HTML. */
const REVIEWED_SENDERS: Record<string, number> = {
  'services/documentExpiryService.ts': 1, // renewal reminders via renderEmail (branded), TRANSACTIONAL_DOCUMENT
  'services/driverOtpService.ts': 2, // OTP + new-device alert: SECURITY, branded
  'services/emailService.ts': 1, // outbox retry (carries category; refuses to resend attachment mail)
  'services/statementService.ts': 1, // statement with PDF: TRANSACTIONAL, branded
  'services/welcomeEmailService.ts': 1, // welcome + guide PDF: TRANSACTIONAL, branded
  'taxi/engine.ts': 1, // fleet driver activation: TRANSACTIONAL, branded
};

describe('email sender inventory', () => {
  const found: Record<string, { count: number; text: string }> = {};
  beforeAll(() => {
    for (const file of walk(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      const calls = (text.match(/sendEmailWithRetry\(/g) || []).length;
      const defs = (text.match(/function sendEmailWithRetry\(/g) || []).length;
      if (calls - defs > 0) found[path.relative(SRC, file).split(path.sep).join('/')] = { count: calls - defs, text };
    }
  });

  it('every sender is on the reviewed list, and nothing on the list has disappeared', () => {
    const counts = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.count]));
    expect(counts).toEqual(REVIEWED_SENDERS);
  });

  it('every sender file declares a category and uses the branded layout (or a branded template renderer)', () => {
    for (const [file, { text }] of Object.entries(found)) {
      if (file === 'services/emailService.ts') continue; // the transport itself; category is carried from the original message
      expect(/category/.test(text)).toBe(true);
      expect(/renderBrandedEmailHtml|renderEmail\(|welcomeHtml\(/.test(text)).toBe(true);
    }
  });
});

describe('each call site passes its own category and branded HTML', () => {
  const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');
  const blockAround = (text: string, needle: RegExp) => {
    const m = needle.exec(text);
    expect(m).not.toBeNull();
    return text.slice(m!.index, m!.index + 1800);
  };
  it('OTP code and new-device alert are SECURITY mail with branded HTML and never carry a password', () => {
    const t = read('services/driverOtpService.ts');
    for (const subject of [/subject: 'Elite Go sign-in verification code'/, /subject: 'Elite Go security alert/]) {
      const b = blockAround(t, subject);
      expect(b).toMatch(/category: 'SECURITY'/);
      expect(b).toMatch(/renderBrandedEmailHtml\(/);
      expect(b).not.toMatch(/password:\s*\w/i);
    }
  });
  it('statements and fleet activation are TRANSACTIONAL with branded HTML', () => {
    expect(blockAround(read('services/statementService.ts'), /subject: `Elite Go \$\{stmt\.type/)).toMatch(/category: 'TRANSACTIONAL'[\s\S]*renderBrandedEmailHtml\(/);
    expect(blockAround(read('taxi/engine.ts'), /subject: 'Elite Taxi fleet driver activation'/)).toMatch(/category: 'TRANSACTIONAL'[\s\S]*renderBrandedEmailHtml\(/);
  });
  it('the OTP e-mail HTML renders the code in the branded layout and escapes it', () => {
    const html = renderBrandedEmailHtml({ heading: 'Your verification code', category: 'SECURITY', bodyText: 'Your Elite Go verification code is 123456.\n\nIt expires in 10 minutes.' });
    expect(html).toContain('123456');
    expect(html).toContain('lang="en"');
    expect(html).not.toMatch(/<script/i);
  });
});
describe('email retry keeps its category and never resends without an attachment', () => {
  const run = `ei${Date.now().toString(36)}`;
  const failing = (seen: EmailMessage[]): EmailProvider => ({
    name: 'test-failing',
    async send(m) {
      seen.push(m);
      return { status: 'FAILED', provider: 'test-failing', providerMessageId: null, evidence: 'TEMP', errorMessage: 'temporary', retryable: true, attemptedAt: Date.now() };
    },
  });
  const ok = (seen: EmailMessage[]): EmailProvider => ({
    name: 'test-ok',
    async send(m) {
      seen.push(m);
      return { status: 'ACCEPTED', provider: 'test-ok', providerMessageId: 'pm-1', evidence: 'OK', errorMessage: null, attemptedAt: Date.now() };
    },
  });
  const outboxId = (key: string) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);

  it('a security message is retried as SECURITY with its branded HTML', async () => {
    const key = `${run}-sec`;
    const html = renderBrandedEmailHtml({ heading: 'Test', bodyText: 'Hello', category: 'SECURITY' });
    await sendEmailWithRetry({ to: 'person@example.com', subject: 'Security', textBody: 'Hello', htmlBody: html, category: 'SECURITY', idempotencyKey: key }, failing([]));
    const row = (await db.collection('emailOutbox').doc(outboxId(key)).get()).data()!;
    expect(row.status).toBe('RETRY_PENDING');
    expect(row.category).toBe('SECURITY');
    const seen: EmailMessage[] = [];
    await processEmailOutboxTick(Date.now() + 10 * 60_000, ok(seen));
    const mine = seen.find((m) => m.idempotencyKey === key)!;
    expect(mine.category).toBe('SECURITY');
    expect(mine.htmlBody).toBe(html);
  });

  it('a marketing message is still subject to consent when retried', async () => {
    const key = `${run}-mkt`;
    // Consent is given at first attempt, then withdrawn before the retry.
    await db.collection('email_preferences').doc(`${run}-uid`).set({ marketingOptIn: true });
    const html = renderBrandedEmailHtml({ heading: 'Offer', bodyText: 'Hello', category: 'MARKETING', preferencesUrl: 'https://example.com/preferences' });
    await sendEmailWithRetry({ to: 'person@example.com', subject: 'Offer', textBody: 'Hello', htmlBody: html, category: 'MARKETING', recipientUid: `${run}-uid`, idempotencyKey: key }, failing([]));
    await db.collection('email_preferences').doc(`${run}-uid`).set({ marketingOptIn: false });
    const seen: EmailMessage[] = [];
    await processEmailOutboxTick(Date.now() + 10 * 60_000, ok(seen));
    expect(seen.find((m) => m.idempotencyKey === key)).toBeUndefined(); // withdrawn consent is honoured
    const log = (await db.collection('emailDeliveryLogs').doc(outboxId(key)).get()).data()!;
    expect(log.status).toBe('SUPPRESSED');
  });

  it('a message with an attachment is never resent without it: it is marked FAILED, not "queued", so the owner workflow can regenerate it', async () => {
    const key = `${run}-att`;
    await sendEmailWithRetry(
      { to: 'person@example.com', subject: 'Statement', textBody: 'See attached', category: 'TRANSACTIONAL', idempotencyKey: key, attachments: [{ filename: 's.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4') }] },
      failing([])
    );
    const seen: EmailMessage[] = [];
    const summary = await processEmailOutboxTick(Date.now() + 10 * 60_000, ok(seen));
    expect(seen.find((m) => m.idempotencyKey === key)).toBeUndefined();
    expect(summary.failed).toBeGreaterThanOrEqual(1);
    const log = (await db.collection('emailDeliveryLogs').doc(outboxId(key)).get()).data()!;
    expect(log.status).toBe('FAILED');
    expect(log.evidence).toBe('ATTACHMENT_NOT_RECOVERABLE');
    // the original workflow may now resend with a regenerated attachment
    const resend = await sendEmailWithRetry(
      { to: 'person@example.com', subject: 'Statement', textBody: 'See attached', category: 'TRANSACTIONAL', idempotencyKey: key, attachments: [{ filename: 's.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4') }] },
      ok([])
    );
    expect(resend.status).toBe('ACCEPTED');
  });
});
