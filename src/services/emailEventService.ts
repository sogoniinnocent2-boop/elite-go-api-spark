/**
 * Durable email events. Business transactions succeed even if email fails.
 * Duplicate API retries reuse the same idempotency key.
 */
import { db } from '../config/firebase';
import { renderEliteEmail } from './eliteEmailTemplate';
import { emailEventDefinition } from './emailEventCatalog';
import { adminAlertRecipients, SMTP_MAILBOXES } from './smtpMailboxes';
import { EmailDeliveryLog, isValidEmailAddress, sendEmailWithRetry } from './emailService';

export interface EmailEventInput {
  type: string;
  to?: string | null;
  uid?: string | null;
  relatedId?: string | null;
  idempotencyKey: string;
  intro: string;
  bodyText?: string;
  bodyHtml?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footnote?: string;
  sensitive?: boolean;
  skipPrefs?: boolean;
}

async function lookupEmail(uid?: string | null): Promise<string | null> {
  if (!uid) return null;
  const snap = await db.collection('users').doc(uid).get();
  const email = snap.exists ? String(snap.data()?.email || '').trim() : '';
  return isValidEmailAddress(email) ? email : null;
}

async function prefsAllowEmail(uid?: string | null): Promise<boolean> {
  if (!uid) return true;
  const snap = await db.collection('users').doc(uid).collection('preferences').doc('notifications').get().catch(() => null);
  if (!snap || !snap.exists) return true;
  const data = snap.data() || {};
  if (data.emailEnabled === false || data.email === false) return false;
  return true;
}

export async function enqueueEmailEvent(input: EmailEventInput): Promise<EmailDeliveryLog | null> {
  try {
    const def = emailEventDefinition(input.type);
    const to = (input.to && isValidEmailAddress(input.to) ? input.to : await lookupEmail(input.uid)) || '';
    if (!isValidEmailAddress(to)) return null;
    if (!input.skipPrefs && !(await prefsAllowEmail(input.uid))) return null;

    const rendered = renderEliteEmail({
      heading: def.heading,
      intro: input.intro,
      bodyHtml: input.bodyHtml,
      bodyText: input.bodyText,
      ctaLabel: input.ctaLabel,
      ctaUrl: input.ctaUrl,
      footnote: input.footnote,
    });

    return await sendEmailWithRetry({
      to,
      subject: def.subject,
      textBody: rendered.textBody,
      htmlBody: rendered.htmlBody,
      idempotencyKey: input.idempotencyKey,
      mailbox: def.mailbox,
      metadata: {
        eventType: def.type,
        audience: def.audience,
        mailbox: def.mailbox,
        from: SMTP_MAILBOXES[def.mailbox].address,
        recipientUid: input.uid || '',
        relatedId: input.relatedId || '',
        sensitive: input.sensitive ? '1' : '0',
      },
    });
  } catch (err) {
    console.error('[email-event] enqueue failed', input.type, (err as Error)?.message || 'unknown');
    return null;
  }
}

export async function enqueueAdminEmailEvent(input: Omit<EmailEventInput, 'to'>): Promise<void> {
  const recipients = adminAlertRecipients();
  for (const to of recipients) {
    await enqueueEmailEvent({
      ...input,
      to,
      idempotencyKey: `${input.idempotencyKey}:${to}`,
    });
  }
}

export function publicAppUrl(path = ''): string {
  const base = String(process.env.EMAIL_PUBLIC_WEB_BASE || 'https://elite-go-web-staging.up.railway.app').replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
