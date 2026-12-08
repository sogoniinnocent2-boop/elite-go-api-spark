/**
 * Elite Go — centralized email template system (Section 3.4).
 *
 * - Templates are plain text with `[Variable]` placeholders. Only whitelisted variables resolve.
 * - Rendering is string substitution only. No template code is ever evaluated.
 * - Values are escaped for HTML. Templates carry a version and language; an admin can publish a
 *   newer override in Firestore (`emailTemplates/{id}`) that is validated before use.
 * - The company signature (Elite Go / The Elite Crew (Pty) Ltd) is the default approved block.
 *   Personal introduction uses Mr I.M. Sogoni only when explicitly required — never expand initials.
 */

import { BRAND, companySignatureLines, supportEmail } from './brandAssets';
import type { DocumentKind, ReminderLevel } from './documentExpiryPolicy';

export const TEMPLATE_VARIABLES = [
  'Driver Name',
  'Passenger Name',
  'Document Name',
  'Expiry Date',
  'Days Remaining',
  'Support Contact',
  'Mr I.M. Sogoni',
] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

export interface EmailTemplate {
  id: string;
  name: string;
  version: number;
  language: 'en';
  active: boolean;
  subject: string;
  /** Body with [Variable] placeholders. The founder signature is appended automatically. */
  body: string;
  /** Template-managed regardless of override: how this email is categorised for compliance. */
  category: 'TRANSACTIONAL' | 'MARKETING';
}

export class TemplateRenderError extends Error {
  constructor(message: string, readonly unresolved: string[]) {
    super(message);
    this.name = 'TemplateRenderError';
  }
}

const TOKEN = /\[([A-Za-z][A-Za-z .]{0,40}?)\]/g;

/** Hard blocklist for admin-authored template source. */
const UNSAFE_SOURCE = /<\s*(script|iframe|object|embed|style|link|meta)\b|javascript:|\bon[a-z]+\s*=|\{\{|\}\}|\$\{|<\?/i;

export function isAllowedVariable(name: string): name is TemplateVariable {
  return (TEMPLATE_VARIABLES as readonly string[]).includes(name);
}

/** Admin-authored overrides must only use approved variables and no active markup. */
export function validateTemplateSource(source: string): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (UNSAFE_SOURCE.test(source)) errors.push('Template contains disallowed markup or code.');
  for (const match of source.matchAll(TOKEN)) {
    if (!isAllowedVariable(match[1].trim())) errors.push(`Unknown template variable [${match[1].trim()}].`);
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

function sanitizeValue(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Substitutes variables. Throws TemplateRenderError listing every unresolved token, so missing
 * values are caught in tests and in the scheduler before an email is sent.
 */
export function renderTemplateText(source: string, values: Partial<Record<TemplateVariable, unknown>>): string {
  const unresolved: string[] = [];
  const out = source.replace(TOKEN, (_whole, rawName: string) => {
    const name = rawName.trim();
    if (!isAllowedVariable(name)) {
      unresolved.push(name);
      return '';
    }
    if (name === 'Mr I.M. Sogoni') return BRAND.founderName;
    if (name === 'Support Contact') return supportEmail();
    const v = sanitizeValue(values[name]);
    if (!v) {
      unresolved.push(name);
      return '';
    }
    return v;
  });
  if (unresolved.length) {
    throw new TemplateRenderError(`Missing template values: ${[...new Set(unresolved)].join(', ')}`, unresolved);
  }
  return out;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const GREEN = '#16C995';
const INK = '#0D1712';

/** Email-client-safe HTML: single column, inline styles, no scripts, no external CSS or images. */
export function htmlFromPlainText(text: string, heading: string): string {
  const lines = text.split('\n');
  const body: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (list) body.push(`</${list}>`);
    list = null;
  };
  for (const raw of lines) {
    const bullet = /^- (.*)$/.exec(raw);
    const numbered = /^\d+\. (.*)$/.exec(raw);
    if (bullet || numbered) {
      const kind = bullet ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        body.push(`<${kind} style="margin:4px 0 12px 20px;padding:0">`);
        list = kind;
      }
      body.push(`<li style="margin:2px 0">${escapeHtml((bullet ?? numbered)![1])}</li>`);
      continue;
    }
    closeList();
    if (raw.trim()) body.push(`<p style="margin:0 0 10px">${escapeHtml(raw)}</p>`);
  }
  closeList();
  return [
    '<!doctype html><html><body style="margin:0;background:#F4F7F5;font-family:Arial,Helvetica,sans-serif;color:#0D1712">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">',
    '<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;background:#FFFFFF;border-radius:12px;overflow:hidden">',
    `<tr><td style="background:${INK};padding:22px 28px;color:${GREEN};font-size:22px;font-weight:bold">ELITE GO`,
    `<div style="color:#A7B8AE;font-size:12px;font-weight:normal;margin-top:4px">${escapeHtml(BRAND.company)} · ${escapeHtml(heading)}</div></td></tr>`,
    `<tr><td style="padding:24px 28px;font-size:14px;line-height:1.55">${body.join('')}</td></tr>`,
    `<tr><td style="background:${INK};padding:14px 28px;color:#A7B8AE;font-size:11px">${escapeHtml(BRAND.shortMark)} · ${escapeHtml(supportEmail())}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('');
}

export function signedBody(body: string): string {
  return [body.trimEnd(), '', ...companySignatureLines(), '', `Support: ${supportEmail()}`].join('\n');
}

export interface RenderedEmail {
  templateId: string;
  templateVersion: number;
  subject: string;
  textBody: string;
  htmlBody: string;
}

/** Renders subject, plain text and HTML for one template. Throws on any missing variable. */
export function renderEmail(
  template: EmailTemplate,
  values: Partial<Record<TemplateVariable, unknown>>
): RenderedEmail {
  const subject = renderTemplateText(template.subject, values);
  const text = signedBody(renderTemplateText(template.body, values));
  return {
    templateId: template.id,
    templateVersion: template.version,
    subject,
    textBody: text,
    htmlBody: htmlFromPlainText(text, template.name),
  };
}

const DOC_BODY_INTRO = 'Hello [Driver Name],';

export const DOCUMENT_TEMPLATE_IDS: Record<ReminderLevel, string> = {
  EARLY: 'DRIVER_DOCUMENT_EARLY_30',
  IMPORTANT: 'DRIVER_DOCUMENT_IMPORTANT_14',
  URGENT: 'DRIVER_DOCUMENT_URGENT_7',
  CRITICAL: 'DRIVER_DOCUMENT_CRITICAL_3',
  FINAL: 'DRIVER_DOCUMENT_FINAL_1',
  EXPIRY: 'DRIVER_DOCUMENT_EXPIRY_DAY',
  RESTRICTED: 'DRIVER_DOCUMENT_RESTRICTED',
};

/** Built-in document expiry templates (Section 2.3–2.6 wording, version 1). */
export const DOCUMENT_EMAIL_TEMPLATES: Record<ReminderLevel, EmailTemplate> = {
  EARLY: {
    id: DOCUMENT_TEMPLATE_IDS.EARLY,
    name: 'Document expiring soon (30 days)',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Your Elite Go Document Is Expiring Soon',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] is approaching its expiry date.',
      '',
      'Expiry date: [Expiry Date]',
      '',
      'We recommend renewing your document early to avoid interruptions to your Elite Go driving account.',
      '',
      'Tap below to review your document and upload the renewed version.',
    ].join('\n'),
  },
  IMPORTANT: {
    id: DOCUMENT_TEMPLATE_IDS.IMPORTANT,
    name: 'Document renewal reminder (14 days)',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Reminder: Your Document Renewal Is Due Soon',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] will expire in [Days Remaining] days.',
      '',
      'Expiry date: [Expiry Date]',
      '',
      'Please renew your document and upload the updated copy to Elite Go so your driver eligibility is not interrupted.',
    ].join('\n'),
  },
  URGENT: {
    id: DOCUMENT_TEMPLATE_IDS.URGENT,
    name: 'Document renewal required (7 days)',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Important: Document Renewal Required',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] will expire in [Days Remaining] days.',
      '',
      'Please renew your document and upload the updated copy to Elite Go as soon as possible.',
      '',
      'Keeping your documents valid is essential for maintaining your driver eligibility.',
    ].join('\n'),
  },
  CRITICAL: {
    id: DOCUMENT_TEMPLATE_IDS.CRITICAL,
    name: 'Document critical reminder (3 days)',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Critical: Your Document Expires in [Days Remaining] Days',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] expires on [Expiry Date], in [Days Remaining] days.',
      '',
      'Please complete your renewal now and upload the updated document to Elite Go.',
    ].join('\n'),
  },
  FINAL: {
    id: DOCUMENT_TEMPLATE_IDS.FINAL,
    name: 'Document expires tomorrow (1 day)',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Urgent: Your Document Expires Tomorrow',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] is scheduled to expire tomorrow.',
      '',
      'Please complete your renewal immediately and upload the updated document.',
      '',
      'If this document is mandatory for your service, your account may become restricted when it expires.',
    ].join('\n'),
  },
  EXPIRY: {
    id: DOCUMENT_TEMPLATE_IDS.EXPIRY,
    name: 'Document expires today',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Today: Your [Document Name] Expires',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] expires today ([Expiry Date]).',
      '',
      'Upload the renewed document now to keep your Elite Go driver eligibility.',
    ].join('\n'),
  },
  RESTRICTED: {
    id: DOCUMENT_TEMPLATE_IDS.RESTRICTED,
    name: 'Driver eligibility restricted',
    version: 1,
    language: 'en',
    active: true,
    category: 'TRANSACTIONAL',
    subject: 'Driver Eligibility Restricted',
    body: [
      DOC_BODY_INTRO,
      '',
      'Your [Document Name] has expired.',
      '',
      'Your Elite Go account has been restricted from receiving new trip requests because this document is required for your service.',
      '',
      'Please upload a valid replacement document and complete the required verification process.',
    ].join('\n'),
  },
};

export function documentDisplayName(kind: DocumentKind): string {
  switch (kind) {
    case 'DRIVING_LICENCE':
      return 'driving licence';
    case 'PRDP':
      return 'professional driving permit';
    case 'OPERATING_DISC':
      return 'Elite Go operating disc';
    case 'VEHICLE_LICENCE_DISC':
      return 'vehicle licence disc';
    case 'VEHICLE_INSURANCE':
      return 'vehicle insurance';
    default:
      return 'document';
  }
}

/** Resolves a template: a valid, active, newer Firestore override wins; otherwise the built-in. */
export function resolveTemplate(builtIn: EmailTemplate, override: Partial<EmailTemplate> | null | undefined): EmailTemplate {
  if (!override || override.active !== true) return builtIn;
  if (typeof override.version !== 'number' || override.version <= builtIn.version) return builtIn;
  if (typeof override.subject !== 'string' || typeof override.body !== 'string') return builtIn;
  const subjectOk = validateTemplateSource(override.subject);
  const bodyOk = validateTemplateSource(override.body);
  if (!subjectOk.ok || !bodyOk.ok) return builtIn;
  return {
    ...builtIn,
    version: override.version,
    subject: override.subject,
    body: override.body,
    active: true,
  };
}
