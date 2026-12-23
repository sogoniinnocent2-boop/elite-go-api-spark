import crypto from 'crypto';
import { admin } from '../src/config/firebase';
import { EmailMessage, EmailProvider, EmailSendResult } from '../src/services/emailService';
import {
  buildWelcomeMessage,
  driverWelcomeText,
  generateDriverDiscGuidePdf,
  generatePassengerGuidePdf,
  passengerWelcomeText,
  sendWelcomeEmail,
  welcomeAfterIdentity,
  welcomeHtml,
  welcomeSubject,
} from '../src/services/welcomeEmailService';

class CountingProvider implements EmailProvider {
  readonly name = 'counting-test';
  sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<EmailSendResult> {
    this.sent.push(message);
    return {
      status: 'QUEUED',
      provider: this.name,
      providerMessageId: `test-${this.sent.length}`,
      evidence: 'TEST_PROVIDER',
      errorMessage: null,
      attemptedAt: Date.now(),
    };
  }
}

function uid(): string {
  return 'welcome-' + crypto.randomBytes(6).toString('hex');
}

describe('Welcome email content', () => {
  it('uses the approved subjects', () => {
    expect(welcomeSubject('PASSENGER')).toBe('Welcome to Elite Go | Your Journey Starts Here');
    expect(welcomeSubject('DRIVER')).toBe('Welcome to the Elite Go Driver Community');
  });

  it('greets by first name and falls back to the role', () => {
    expect(passengerWelcomeText('Thandi Mokoena')).toMatch(/^Dear Thandi,/);
    expect(passengerWelcomeText(null)).toMatch(/^Dear Passenger,/);
    expect(driverWelcomeText('  ')).toMatch(/^Dear Driver,/);
  });

  it('passenger text carries the founder sign-off and PIN safety advice', () => {
    const text = passengerWelcomeText('Lebo');
    expect(text).toContain('I.M. Sogoni');
    expect(text).not.toContain('Mthuthuzeli');
    expect(text).toContain('The Elite Crew (Pty) Ltd');
    expect(text).toContain('Never share your trip PIN with anyone except your assigned driver.');
    expect(text).toContain('Your Journey, Our Priority.');
  });

  it('driver text states registration is not authorisation to transport passengers', () => {
    const text = driverWelcomeText('Sipho');
    expect(text).toContain('registering does not automatically authorize you to transport passengers');
    expect(text).toContain('10. Activate your account after approval.');
    expect(text).toContain('I.M. Sogoni');
    expect(text).not.toContain('Mthuthuzeli');
    expect(text).toContain('Your Journey, Our Priority.');
  });

  it('escapes user-supplied names in HTML', () => {
    const html = welcomeHtml(passengerWelcomeText('<script>x</script>'), 'PASSENGER');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('Welcome PDF guides', () => {
  it('generates a valid passenger guide PDF', async () => {
    const pdf = await generatePassengerGuidePdf();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });

  it('generates a valid driver disc guide PDF', async () => {
    const pdf = await generateDriverDiscGuidePdf();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });

  it('attaches the matching guide per audience', async () => {
    const p = await buildWelcomeMessage('PASSENGER', { uid: 'u1', email: 'p@test.elitego', name: 'P' });
    const d = await buildWelcomeMessage('DRIVER', { uid: 'u1', email: 'd@test.elitego', name: 'D' });
    expect(p?.attachments?.[0].filename).toBe('Elite-Go-Passenger-Guide.pdf');
    expect(d?.attachments?.[0].filename).toBe('Elite-Go-Driver-Operating-Disc-Guide.pdf');
    expect(p?.idempotencyKey).toBe('WELCOME-PASSENGER-u1');
  });

  it('does not build a message without a usable email', async () => {
    expect(await buildWelcomeMessage('PASSENGER', { uid: 'u1', email: null, name: 'P' })).toBeNull();
    expect(await buildWelcomeMessage('PASSENGER', { uid: 'u1', email: 'not-an-email', name: 'P' })).toBeNull();
  });
});

describe('Welcome email delivery (emulator)', () => {
  it('sends once per account even when called repeatedly', async () => {
    const id = uid();
    await admin.auth().createUser({ uid: id, email: `${id}@test.elitego`, displayName: 'Ayanda Test' });
    const provider = new CountingProvider();
    const first = await sendWelcomeEmail(id, 'PASSENGER', provider);
    const second = await sendWelcomeEmail(id, 'PASSENGER', provider);
    expect(first).toBe('QUEUED');
    expect(second).toBe('QUEUED');
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].to).toBe(`${id}@test.elitego`);
    expect(provider.sent[0].textBody).toMatch(/^Dear Ayanda,/);
  });

  it('skips accounts without an email address', async () => {
    const id = uid();
    await admin.auth().createUser({ uid: id, phoneNumber: `+2771${Math.floor(1e6 + Math.random() * 8e6)}` });
    const provider = new CountingProvider();
    expect(await sendWelcomeEmail(id, 'DRIVER', provider)).toBe('SKIPPED_NO_EMAIL');
    expect(provider.sent).toHaveLength(0);
  });

  it('identity hook maps purpose and respects the kill switch', async () => {
    const original = process.env.WELCOME_EMAIL_ON_IDENTITY;
    try {
      process.env.WELCOME_EMAIL_ON_IDENTITY = 'false';
      expect(await welcomeAfterIdentity('any', 'PASSENGER')).toBe('DISABLED');
      process.env.WELCOME_EMAIL_ON_IDENTITY = 'true';
      expect(await welcomeAfterIdentity('any', 'ADMIN')).toBe('SKIPPED_UNKNOWN_PURPOSE');
    } finally {
      process.env.WELCOME_EMAIL_ON_IDENTITY = original;
    }
  });
});
