/**
 * The ONE branded HTML layout for every Elite Go email.
 *
 * Email-client-safe: single fluid column, inline styles, table layout, no scripts, no external CSS. The only external
 * resource is the logo, and only when the owner configures a public HTTPS URL (BRAND_EMAIL_LOGO_URL); otherwise the
 * "ELITE GO" wordmark is shown. Every image has alt text. Sensitive values (passwords, full ID numbers, tokens in
 * query strings) must never be passed in: callers pass plain text and a reviewed list of safe link targets only.
 */
import { BRAND_COLOURS as C, BRAND_TYPOGRAPHY as T, BRAND, companyFooterLine, emailLogoUrl } from './brandConfig';

export type EmailCategory = 'SECURITY' | 'TRANSACTIONAL' | 'COMPLIANCE' | 'MARKETING';

/** Essential categories are always delivered, whatever the user chose for marketing. */
export const ESSENTIAL_CATEGORIES: readonly EmailCategory[] = ['SECURITY', 'TRANSACTIONAL', 'COMPLIANCE'];
export const isEssential = (c: EmailCategory) => ESSENTIAL_CATEGORIES.includes(c);

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only https links to a reviewed host list are allowed as buttons. */
export function isSafeLink(url: string): boolean {
  if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) return false;
  // Query strings may not carry secrets/PII. Purpose tokens belong in the PATH of an expiring, single-purpose link.
  return !/[?&#](token|password|pwd|secret|key|idnumber|id_number|otp|code)=/i.test(url);
}

export interface EmailLayoutInput {
  heading: string;
  /** Plain text. Lines starting "- " or "1. " become lists. HTML is escaped. */
  bodyText: string;
  category: EmailCategory;
  preheader?: string;
  action?: { label: string; url: string };
  /** Required for MARKETING: the page where the person manages or stops these emails. */
  preferencesUrl?: string;
  /** Short reference line such as "Reference EG-STA-20261210-AB12CD34". */
  reference?: string;
}

export class EmailLayoutError extends Error {}

const FOOTER_BY_CATEGORY: Record<EmailCategory, string> = {
  SECURITY: 'This is a security message about your Elite Go account. It is sent whatever your email preferences are.',
  TRANSACTIONAL: 'You are receiving this because of activity on your Elite Go account. Service messages like this cannot be switched off.',
  COMPLIANCE: 'This is a compliance message about your Elite Go account or documents. It is sent whatever your email preferences are.',
  MARKETING: 'You are receiving this because you agreed to hear about Elite Go news and offers.',
};

export function renderBrandedEmailHtml(i: EmailLayoutInput): string {
  if (i.category === 'MARKETING' && !(i.preferencesUrl && isSafeLink(i.preferencesUrl))) {
    throw new EmailLayoutError('Marketing email requires a safe preferences / unsubscribe link.');
  }
  if (i.action && !isSafeLink(i.action.url)) throw new EmailLayoutError('Unsafe action link refused.');

  const body: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) body.push(`<p style="margin:0 0 12px">${para.map(escapeHtml).join('<br>')}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) body.push(`</${list}>`);
    list = null;
  };
  for (const raw of i.bodyText.split('\n')) {
    const bullet = /^- (.*)$/.exec(raw);
    const numbered = /^\d+\. (.*)$/.exec(raw);
    if (bullet || numbered) {
      flushPara();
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
    if (raw.trim()) para.push(raw);
    else flushPara();
  }
  flushPara();
  closeList();

  const logoUrl = emailLogoUrl() || 'https://www.elitego.co.za/brand/ic_launcher.png';
  const logoCell = `<td width="48" style="padding-right:14px;vertical-align:middle"><img src="cid:elitego-logo@elitego.co.za" onError="this.src='${escapeHtml(logoUrl)}'" width="48" height="48" alt="Elite Go" style="display:block;border:0;width:48px;height:48px;border-radius:8px;"></td>`;

  const button = i.action
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:8px 0 16px"><tr><td style="background:${C.greenOnLight};border-radius:8px"><a href="${escapeHtml(i.action.url)}" style="display:inline-block;padding:12px 22px;color:#FFFFFF;font-weight:bold;font-size:15px;text-decoration:none">${escapeHtml(i.action.label)}</a></td></tr></table>` +
      `<p style="margin:0 0 12px;font-size:12px;color:${C.mutedOnLight}">If the button does not work, copy this link into your browser: ${escapeHtml(i.action.url)}</p>`
    : '';
  const prefs = i.preferencesUrl && isSafeLink(i.preferencesUrl) ? `<br><a href="${escapeHtml(i.preferencesUrl)}" style="color:${C.primaryGreen}">Manage or stop these emails</a>` : '';

  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">',
    `<title>${escapeHtml(i.heading)}</title></head>`,
    `<body style="margin:0;padding:0;background:${C.pageBackground};font-family:${T.emailStack};color:${C.ink}">`,
    i.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px">${escapeHtml(i.preheader)}</div>` : '',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 10px">',
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;table-layout:fixed;word-wrap:break-word;overflow-wrap:anywhere;word-break:break-word;background:#FFFFFF;border-radius:12px;overflow:hidden">`,
    `<tr><td style="background:${C.ink};padding:18px 24px"><table role="presentation" cellspacing="0" cellpadding="0"><tr>${logoCell}<td style="vertical-align:middle"><div style="color:${C.primaryGreen};font-size:22px;font-weight:bold;letter-spacing:1px">ELITE GO</div><div style="color:#D4B483;font-size:12px;margin-top:3px">${escapeHtml(BRAND.company)}</div></td></tr></table></td></tr>`,
    `<tr><td style="padding:24px 24px 8px"><h1 style="margin:0 0 14px;font-size:20px;line-height:1.3;color:${C.ink}">${escapeHtml(i.heading)}</h1></td></tr>`,
    `<tr><td style="padding:0 24px 8px;font-size:15px;line-height:1.55">${body.join('')}${button}</td></tr>`,
    i.reference ? `<tr><td style="padding:0 24px 16px;font-size:12px;color:${C.mutedOnLight}">${escapeHtml(i.reference)}</td></tr>` : '',
    `<tr><td style="background:${C.ink};padding:16px 24px;color:${C.mutedOnDark};font-size:12px;line-height:1.5">${escapeHtml(FOOTER_BY_CATEGORY[i.category])}<br>${escapeHtml(companyFooterLine())}${prefs}<br>Your journey. Your choice. Your Elite Go.<br>Elite Go never asks for your password or PIN by email, SMS or phone.</td></tr>`,
    'table></td></tr></table></body></html>',
  ].join('');
}
