import { classifyDeliveryStatus, deliveryWasConfirmed } from '../src/services/registrationPolicy';
import { renderEliteEmail } from '../src/services/eliteEmailTemplate';
import { resolveMailboxId, smtpMailboxPresence } from '../src/services/smtpMailboxes';
import { emailEventDefinition } from '../src/services/emailEventCatalog';

describe('Elite Go email honesty and routing', () => {
  test('SMTP acceptance is classified as provider accept, not inbox delivery', () => {
    expect(classifyDeliveryStatus({ status: 'SMTP_ACCEPTED', provider: 'smtp' })).toBe('SMTP_ACCEPTED');
    expect(classifyDeliveryStatus({ status: 'DELIVERY_CONFIRMED', provider: 'smtp' })).toBe('SENT');
    expect(classifyDeliveryStatus({ status: 'QUEUED', provider: 'dev-console' })).toBe('QUEUED');
    expect(classifyDeliveryStatus({ status: 'SENDING', provider: 'smtp' })).toBe('QUEUED');
    expect(deliveryWasConfirmed('SENT')).toBe(true);
    expect(deliveryWasConfirmed('SMTP_ACCEPTED')).toBe(false);
    expect(deliveryWasConfirmed('QUEUED')).toBe(false);
  });

  test('department mailboxes map to the required Elite Go senders', () => {
    expect(resolveMailboxId('drivers')).toBe('drivers');
    expect(resolveMailboxId('passengers')).toBe('passengers');
    expect(resolveMailboxId('payments')).toBe('payments');
    expect(resolveMailboxId('safety')).toBe('safety');
    expect(resolveMailboxId('otp')).toBe('noreply');
    expect(emailEventDefinition('EMAIL_OTP').mailbox).toBe('noreply');
    expect(emailEventDefinition('DRIVER_APPROVED').mailbox).toBe('drivers');
    expect(emailEventDefinition('TRIP_RECEIPT_CASH').mailbox).toBe('payments');
    expect(emailEventDefinition('SAFETY_ACK').mailbox).toBe('safety');
    expect(emailEventDefinition('SUPPORT_ACK').mailbox).toBe('passengers');
  });

  test('templates include Elite Go branding and a plain-text fallback', () => {
    const rendered = renderEliteEmail({
      heading: 'Booking confirmed',
      intro: 'Your Elite Go booking is confirmed.',
      bodyText: 'Cash is collected on the trip. This is not proof of payment.',
    });
    expect(rendered.htmlBody).toContain('Your journey. Your choice. Your Elite Go.');
    expect(rendered.htmlBody).toContain('ELITE GO');
    expect(rendered.textBody).toContain('Cash is collected on the trip');
    expect(rendered.htmlBody).not.toContain('SMTP_PASS');
    expect(rendered.htmlBody).toContain('yosef.c@example.com');
    expect(rendered.htmlBody).not.toContain('example.invalid');
  });

  test('mailbox presence never returns password values', () => {
    const presence = smtpMailboxPresence();
    expect(JSON.stringify(presence)).not.toMatch(/SMTP_PASS_/);
    expect(presence.noreply.passwordConfigured === true || presence.noreply.passwordConfigured === false).toBe(true);
  });
});
