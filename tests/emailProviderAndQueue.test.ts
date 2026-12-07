import crypto from 'crypto';
import { db } from '../src/config/firebase';
import {
  DevConsoleEmailProvider,
  ResendEmailProvider,
  SendGridEmailProvider,
  UnconfiguredSmtpEmailProvider,
  describeEmailProviderStatus,
  emailDeliveryLogFor,
  emailHash,
  processEmailOutboxTick,
  recordEmailProviderEvent,
  resolveEmailProvider,
  sendEmailWithRetry,
} from '../src/services/emailService';
import { DOCUMENT_EMAIL_TEMPLATES, renderEmail } from '../src/services/emailTemplates';

function key(tag: string) {
  return `email-test-${tag}-${crypto.randomBytes(5).toString('hex')}`;
}

describe('Real Email Delivery Provider, Retries, Bounces & Template Integrity', () => {
  const prevEnv = {
    provider: process.env.EMAIL_PROVIDER,
    resend: process.env.RESEND_API_KEY,
    sendgrid: process.env.SENDGRID_API_KEY,
    from: process.env.EMAIL_FROM,
  };

  afterEach(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('EMAIL_PROVIDER', prevEnv.provider);
    restore('RESEND_API_KEY', prevEnv.resend);
    restore('SENDGRID_API_KEY', prevEnv.sendgrid);
    restore('EMAIL_FROM', prevEnv.from);
  });

  it('delivers via Resend adapter with mocked HTTP 200 and prevents duplicate sends', async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'resend-msg-001' }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const provider = new ResendEmailProvider('re_test_secret_not_logged', 'Elite Go <no-reply@elitego.co.za>', undefined, mockFetch);
    const k = key('resend-ok');
    const msg = {
      to: 'driver@test.elitego.co.za',
      subject: 'Document alert',
      textBody: 'Renew your licence.',
      htmlBody: '<p>Renew your licence.</p>',
      idempotencyKey: k,
    };

    const first = await sendEmailWithRetry(msg, provider);
    const second = await sendEmailWithRetry(msg, provider);

    expect(first.status).toBe('ACCEPTED');
    expect(first.provider).toBe('resend');
    expect(first.providerMessageId).toBe('resend-msg-001');
    expect(second.status).toBe('ACCEPTED');
    expect(calls).toBe(1);
    expect(JSON.stringify(first)).not.toContain('re_test_secret_not_logged');
  });

  it('handles SendGrid adapter HTTP 202 and invalid credentials (401 non-retryable)', async () => {
    const okFetch = (async () =>
      ({
        ok: true,
        status: 202,
        headers: { get: (h: string) => (h.toLowerCase() === 'x-message-id' ? 'sg-msg-777' : null) },
      }) as unknown as Response) as unknown as typeof fetch;

    const sg = new SendGridEmailProvider('sg_secret_key', 'no-reply@elitego.co.za', undefined, okFetch);
    const okLog = await sendEmailWithRetry(
      { to: 'pax@test.elitego.co.za', subject: 'Hi', textBody: 'Hello', idempotencyKey: key('sg-ok') },
      sg
    );
    expect(okLog.status).toBe('ACCEPTED');
    expect(okLog.providerMessageId).toBe('sg-msg-777');

    const badFetch = (async () =>
      ({
        ok: false,
        status: 401,
        json: async () => ({ errors: [{ message: 'Unauthorized' }] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const badSg = new SendGridEmailProvider('sg_bad_key', 'no-reply@elitego.co.za', undefined, badFetch);
    const badLog = await sendEmailWithRetry(
      { to: 'pax@test.elitego.co.za', subject: 'Hi', textBody: 'Hello', idempotencyKey: key('sg-401') },
      badSg
    );
    expect(badLog.status).toBe('FAILED');
    expect(badLog.errorMessage).toMatch(/authentication failed/i);
  });

  it('queues retryable timeouts/5xx to emailOutbox and recovers on outbox tick', async () => {
    const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    let shouldFail = true;
    const flakyFetch = (async () => {
      if (shouldFail) throw timeoutErr;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'resend-recovered-1' }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const provider = new ResendEmailProvider('re_test', 'no-reply@elitego.co.za', undefined, flakyFetch);
    const k = key('timeout-retry');
    const first = await sendEmailWithRetry(
      { to: 'retry@test.elitego.co.za', subject: 'Retry me', textBody: 'Body', idempotencyKey: k },
      provider
    );
    expect(first.status).toBe('RETRY_PENDING');
    expect(first.attemptCount).toBe(1);

    shouldFail = false;
    const outboxSummary = await processEmailOutboxTick(Date.now() + 5 * 60_000, provider);
    expect(outboxSummary.sent).toBeGreaterThanOrEqual(1);

    const after = await emailDeliveryLogFor(k);
    expect(after?.status).toBe('ACCEPTED');
    expect(after?.providerMessageId).toBe('resend-recovered-1');
    expect(after?.attemptCount).toBe(2);
  });

  it('rejects malformed recipient addresses without invoking the external provider', async () => {
    let called = false;
    const provider = new ResendEmailProvider('re_test', 'no-reply@elitego.co.za', undefined, (async () => {
      called = true;
      return { ok: true, status: 200, json: async () => ({ id: 'x' }) } as unknown as Response;
    }) as unknown as typeof fetch);

    const res = await sendEmailWithRetry(
      { to: 'not-an-email', subject: 'Test', textBody: 'Body', idempotencyKey: key('bad-addr') },
      provider
    );
    expect(called).toBe(false);
    expect(res.status).toBe('FAILED');
    expect(res.evidence).toBe('INVALID_EMAIL_ADDRESS');
  });

  it('tracks hard bounces and suppresses future sends to bounced recipients', async () => {
    const bouncedEmail = `bounced-${crypto.randomBytes(4).toString('hex')}@test.elitego.co.za`;
    const k1 = key('bounce-1');
    const okFetch = (async () =>
      ({ ok: true, status: 200, json: async () => ({ id: 'msg-b1' }) }) as unknown as Response) as unknown as typeof fetch;
    const provider = new ResendEmailProvider('re_test', 'no-reply@elitego.co.za', undefined, okFetch);

    await sendEmailWithRetry(
      { to: bouncedEmail, subject: 'Notice', textBody: 'Body', idempotencyKey: k1 },
      provider
    );

    const bounceRes = await recordEmailProviderEvent({
      idempotencyKey: k1,
      email: bouncedEmail,
      event: 'BOUNCED',
      reason: '550 5.1.1 User unknown',
    });
    expect(bounceRes.updated).toBe(true);
    expect(bounceRes.suppressed).toBe(true);
    expect((await emailDeliveryLogFor(k1))?.status).toBe('BOUNCED');

    // Subsequent send must be blocked before calling provider
    const k2 = key('bounce-2');
    const second = await sendEmailWithRetry(
      { to: bouncedEmail, subject: 'Notice 2', textBody: 'Body', idempotencyKey: k2 },
      provider
    );
    expect(second.status).toBe('BOUNCED');
    expect(second.evidence).toMatch(/SUPPRESSED_BOUNCED/);

    await db.collection('emailSuppressions').doc(emailHash(bouncedEmail)).delete().catch(() => {});
  });

  it('fails honestly when EMAIL_PROVIDER=resend has missing credentials and preserves founder signature', () => {
    process.env.EMAIL_PROVIDER = 'resend';
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_API_KEY;
    expect(resolveEmailProvider()).toBeInstanceOf(UnconfiguredSmtpEmailProvider);
    expect(describeEmailProviderStatus().liveConfigured).toBe(false);

    delete process.env.EMAIL_PROVIDER;
    expect(resolveEmailProvider()).toBeInstanceOf(DevConsoleEmailProvider);

    const rendered = renderEmail(DOCUMENT_EMAIL_TEMPLATES.EARLY, {
      'Driver Name': '<script>Sipho</script>',
      'Document Name': 'Driver’s licence',
      'Expiry Date': '2027-01-15',
      'Days Remaining': '30',
    });
    expect(rendered.htmlBody).not.toContain('<script>Sipho');
    expect(rendered.htmlBody).toContain('&lt;script&gt;Sipho');
    expect(rendered.textBody).toContain('I.M Sogoni');
    expect(rendered.textBody).toContain('Founder');
    expect(rendered.textBody).toContain('The Elite Crew (Pty) Ltd');
    expect(rendered.textBody).toContain('Elite Go (TEC)');
    expect(rendered.textBody).toContain('Your Journey, Our Priority.');
    expect(rendered.textBody).not.toContain('Mthuthuzeli');
  });
});
