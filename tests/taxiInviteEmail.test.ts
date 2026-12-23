import {
  buildWorkInviteEmail,
  deliverWorkInvite,
  emailChannelState,
  DryRunEmailProvider,
  UnavailableEmailProvider,
  type EmailMessage,
  type EmailProvider,
  type DeliveryResult,
} from '../src/taxi/deliveryProviders';

describe('work-invite email content', () => {
  const built = buildWorkInviteEmail({ employerName: 'MineCo (Pty) Ltd', expiresAt: Date.UTC(2027, 0, 20, 10) });

  it('is branded, categorised as a transactional message and has a plain-text fallback', () => {
    expect(built.subject).toBe('Elite Go work transport invitation');
    expect(built.htmlBody).toContain('<html');
    expect(built.htmlBody).toContain('lang="en"');
    expect(built.htmlBody).toContain('Work transport invitation');
    expect(built.htmlBody).toMatch(/Service messages like this cannot be switched off/);
    expect(built.htmlBody).not.toMatch(/unsubscribe/i); // transactional: not marketing
    expect(built.textBody).toContain('MineCo (Pty) Ltd has invited you');
    expect(built.textBody).toContain('20 January 2027');
    expect(built.textBody).not.toContain('<');
  });

  it('never carries an invitation code, token, link or private data', () => {
    const joined = `${built.textBody}\n${built.htmlBody}`;
    expect(joined).not.toMatch(/https?:\/\//i);
    expect(joined).not.toMatch(/token=|password[:=]|id number[:=]|invite ?code[:=]/i);
    expect(joined).toMatch(/never asks for your password/i); // the standard anti-phishing footer
    expect(joined).not.toMatch(/[a-f0-9]{24,}/i);
  });

  it('lets very long unbroken strings wrap instead of widening the email on a phone', () => {
    expect(built.htmlBody).toContain('overflow-wrap:anywhere');
  });

  it('escapes hostile or multi-line employer names', () => {
    const hostile = buildWorkInviteEmail({ employerName: '<script>alert(1)</script>\nBcc: x@y.z', expiresAt: null });
    expect(hostile.htmlBody).not.toMatch(/<script>alert/);
    expect(hostile.htmlBody).toContain('&lt;script&gt;');
    expect(hostile.textBody.split('\n')[0]).not.toContain('Bcc:\n');
    expect(hostile.textBody).toContain('The invitation is valid for a limited time.');
  });

  it('handles a missing employer name and a very long one', () => {
    expect(buildWorkInviteEmail({}).textBody).toContain('your employer has invited you');
    const long = buildWorkInviteEmail({ employerName: 'A'.repeat(500) });
    expect(long.textBody.split('\n')[0].length).toBeLessThan(160);
  });
});

describe('work-invite email delivery states are truthful', () => {
  const unavailable = new UnavailableEmailProvider();
  const dry = new DryRunEmailProvider();

  it('no provider configured -> NOT_CONFIGURED, never "sent"', async () => {
    const r = await deliverWorkInvite({ invitationId: 'wei_a', inviteCode: 'code-one', email: 'a@example.com', emailProvider: unavailable });
    expect(r.emailState).toBe('NOT_CONFIGURED');
    expect(r.emailDelivery).toBe('UNAVAILABLE');
  });

  it('dry run -> DRY_RUN with no provider confirmation (not sent, not delivered)', async () => {
    const r = await deliverWorkInvite({ invitationId: 'wei_b', inviteCode: 'code-two', email: 'b@example.com', emailProvider: dry });
    expect(r.emailState).toBe('DRY_RUN');
    expect(r.attempts[0].result.providerConfirmation).toBeFalsy();
    expect(r.attempts[0].result.dryRun).toBe(true);
  });

  it('no email address -> NOT_REQUESTED', async () => {
    const r = await deliverWorkInvite({ invitationId: 'wei_c', inviteCode: 'code-three', phone: null, email: null, emailProvider: dry });
    expect(r.emailState).toBe('NOT_REQUESTED');
  });

  it('only a provider confirmation yields PROVIDER_ACCEPTED, a failure yields FAILED', () => {
    const base: DeliveryResult = { status: 'QUEUED', provider: 'x', evidence: 'e' };
    expect(emailChannelState({ ...base, providerConfirmation: 'msg-1' })).toBe('PROVIDER_ACCEPTED');
    expect(emailChannelState({ ...base, providerConfirmation: null })).toBe('DRY_RUN');
    expect(emailChannelState({ ...base, status: 'FAILED' })).toBe('FAILED');
  });

  it('sends HTML + text + category to the adapter; a resend (new code) gets a new idempotency key, the same code the same key', async () => {
    const seen: EmailMessage[] = [];
    const spy: EmailProvider = {
      name: 'spy',
      async send(m) {
        seen.push(m);
        return { status: 'QUEUED', provider: 'spy', providerConfirmation: null, evidence: 'SPY', dryRun: true };
      },
    };
    await deliverWorkInvite({ invitationId: 'wei_d', inviteCode: 'first-code', email: 'd@example.com', emailProvider: spy, employerName: 'MineCo' });
    await deliverWorkInvite({ invitationId: 'wei_d', inviteCode: 'first-code', email: 'd@example.com', emailProvider: spy, employerName: 'MineCo' });
    await deliverWorkInvite({ invitationId: 'wei_d', inviteCode: 'second-code', email: 'd@example.com', emailProvider: spy, employerName: 'MineCo' });
    expect(seen[0].category).toBe('TRANSACTIONAL');
    expect(seen[0].htmlBody).toContain('Elite Go');
    expect(seen[0].body).toContain('MineCo has invited you');
    expect(seen[0].idempotencyKey).toBe(seen[1].idempotencyKey);
    expect(seen[2].idempotencyKey).not.toBe(seen[0].idempotencyKey);
    expect(JSON.stringify(seen)).not.toContain('first-code');
    expect(JSON.stringify(seen)).not.toContain('second-code');
  });
});
