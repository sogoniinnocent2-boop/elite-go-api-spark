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

const ADMIN_EVENT_ROLES: Record<string, string[]> = {
  ADMIN_SAFETY: ['SUPER_ADMIN', 'FOUNDER', 'FOUNDER_DELEGATE', 'SAFETY_OFFICER'],
  ADMIN_SECURITY: ['SUPER_ADMIN', 'FOUNDER', 'FOUNDER_DELEGATE', 'SAFETY_OFFICER'],
  ADMIN_EMAIL_FAILURE: ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN'],
  ADMIN_NEW_DRIVER: ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN'],
  ADMIN_NEW_TAXI: ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN'],
  ADMIN_NEW_FLEET: ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN'],
  ADMIN_PENDING_APPROVAL: ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'],
};

const CONFIDENTIAL_ADMIN_EVENTS = new Set(['ADMIN_SAFETY', 'ADMIN_SECURITY']);

async function roleBasedAdminRecipients(eventType: string): Promise<string[]> {
  const roles = new Set(ADMIN_EVENT_ROLES[eventType] || ['SUPER_ADMIN', 'FOUNDER', 'OPERATIONS_ADMIN']);
  const snap = await db.collection('admin_users').where('isActive', '==', true).get();
  const emails = snap.docs
    .map((doc) => doc.data() || {})
    .filter((row) => row.status === 'ACTIVE' && roles.has(String(row.role || '')))
    .map((row) => String(row.email || '').trim().toLowerCase())
    .filter((email) => isValidEmailAddress(email));
  const extra = CONFIDENTIAL_ADMIN_EVENTS.has(eventType) ? [] : adminAlertRecipients();
  return [...new Set([...emails, ...extra])];
}

export async function enqueueAdminEmailEvent(input: Omit<EmailEventInput, 'to'>): Promise<void> {
  const recipients = await roleBasedAdminRecipients(input.type);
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
