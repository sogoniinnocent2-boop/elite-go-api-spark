import {
  DryRunEmailProvider,
  DryRunSmsProvider,
  UnavailableEmailProvider,
  UnavailableSmsProvider,
  deliverWorkInvite,
  inviteDeliveryProviderSummary,
  mapInviteDeliveryStatus,
  resolveEmailProvider,
  resolveSmsProvider,
} from '../src/taxi/deliveryProviders';
import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import * as passenger from '../src/taxi/passengerServices';
import { taxiNotificationProviders } from '../src/taxi/notify';
import { taxiComplaintLimiter, taxiInviteLimiter } from '../src/middleware/rateLimiter';

describe('deliveryProviders honesty', () => {
  const prevTwilio = {
    sid: process.env.TWILIO_ACCOUNT_SID,
    token: process.env.TWILIO_AUTH_TOKEN,
    from: process.env.TWILIO_FROM_NUMBER,
  };
  const prevSmtp = {
    host: process.env.EMAIL_SMTP_HOST,
    user: process.env.EMAIL_SMTP_USER,
    pass: process.env.EMAIL_SMTP_PASS,
  };

  afterEach(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('TWILIO_ACCOUNT_SID', prevTwilio.sid);
    restore('TWILIO_AUTH_TOKEN', prevTwilio.token);
    restore('TWILIO_FROM_NUMBER', prevTwilio.from);
    restore('EMAIL_SMTP_HOST', prevSmtp.host);
    restore('EMAIL_SMTP_USER', prevSmtp.user);
    restore('EMAIL_SMTP_PASS', prevSmtp.pass);
  });

  it('Unavailable* when env missing; never DELIVERED', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    delete process.env.EMAIL_SMTP_HOST;
    delete process.env.EMAIL_SMTP_USER;
    delete process.env.EMAIL_SMTP_PASS;

    expect(resolveSmsProvider()).toBeInstanceOf(UnavailableSmsProvider);
    expect(resolveEmailProvider()).toBeInstanceOf(UnavailableEmailProvider);

    const sms = await new UnavailableSmsProvider().send({
      to: '+27821234567',
      body: 'x',
      idempotencyKey: 'k1',
    });
    const email = await new UnavailableEmailProvider().send({
      to: 'a@b.co',
      subject: 's',
      body: 'x',
      idempotencyKey: 'k2',
    });
    expect(sms.status).toBe('UNAVAILABLE');
    expect(email.status).toBe('UNAVAILABLE');
    expect(sms.providerConfirmation).toBeNull();
    expect(email.providerConfirmation).toBeNull();

    expect(
      mapInviteDeliveryStatus({ sms, email, pilotCodeShown: true })
    ).toBe('PILOT_CODE_ONLY');
  });

  it('DryRun when credentials present — QUEUED without providerConfirmation', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'ACtest';
    process.env.TWILIO_AUTH_TOKEN = 'tok';
    process.env.TWILIO_FROM_NUMBER = '+10000000000';
    process.env.EMAIL_SMTP_HOST = 'smtp.example';
    process.env.EMAIL_SMTP_USER = 'u';
    process.env.EMAIL_SMTP_PASS = 'p';

    expect(resolveSmsProvider()).toBeInstanceOf(DryRunSmsProvider);
    expect(resolveEmailProvider()).toBeInstanceOf(DryRunEmailProvider);

    const delivered = await deliverWorkInvite({
      invitationId: 'wei_test',
      inviteCode: 'should-never-appear-in-evidence',
      phone: '0821234567',
      email: 'worker@example.com',
      employerName: 'MineCo',
    });
    expect(delivered.deliveryStatus).toBe('SMS_QUEUED');
    expect(delivered.smsDelivery).toBe('QUEUED');
    expect(delivered.emailDelivery).toBe('QUEUED');
    expect(JSON.stringify(delivered.attempts)).not.toContain('should-never-appear-in-evidence');
    expect(delivered.attempts.every((a) => !a.result.providerConfirmation)).toBe(true);
  });

  it('inviteWorkEmployee stores honest deliveryStatus PILOT_CODE_ONLY without Twilio', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    delete process.env.EMAIL_SMTP_HOST;
    delete process.env.EMAIL_SMTP_USER;
    delete process.env.EMAIL_SMTP_PASS;

    const db = createMemoryDb();
    const employer = await passenger.saveEmployer(db, 'owner-1', {
      businessName: 'MineCo',
      employerAuthorityConsent: true,
      authorisedName: 'MineCo Owner',
      authorityRole: 'OWNER',
      consentVersion: 'work-employer-v1',
    });
    const invite = await passenger.inviteWorkEmployee(db, 'owner-1', {
      employerId: employer.employerId,
      name: 'Thabo',
      email: 'thabo@example.com',
      phone: '0829998877',
    });
    expect(invite.deliveryStatus).toBe('PILOT_CODE_ONLY');
    expect(invite.smsDelivery).toBe('UNAVAILABLE');
    expect(invite.emailDelivery).toBe('UNAVAILABLE');
    const stored = await db.get(COL.workEmployeeInvitations, invite.invitationId);
    expect(stored!.deliveryStatus).toBe('PILOT_CODE_ONLY');
    expect(stored!.deliveryAttempts?.length).toBeGreaterThan(0);
  });

  it('notification-providers includes inviteDelivery channels', () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    const providers = taxiNotificationProviders();
    expect(providers.inviteDelivery).toBeTruthy();
    expect(providers.inviteDelivery.channels.sms).toBe('UNAVAILABLE');
    expect(providers.inviteDelivery.channels.pilotCode).toBe('AVAILABLE');
    expect(providers.deliveryClaimed).toBe(false);
    expect(providers.push).not.toBe('SENT');
    expect(providers.sms).not.toBe('DELIVERED');
    expect(inviteDeliveryProviderSummary().note).toMatch(/Never claims DELIVERED/i);
  });

  it('rate limiters are configured for invite and complaint routes', () => {
    expect(taxiInviteLimiter).toBeDefined();
    expect(taxiComplaintLimiter).toBeDefined();
    expect(typeof taxiInviteLimiter).toBe('function');
    expect(typeof taxiComplaintLimiter).toBe('function');
  });
});
