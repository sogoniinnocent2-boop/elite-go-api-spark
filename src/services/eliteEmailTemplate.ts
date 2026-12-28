/**
 * Premium Elite Go transactional email layout.
 * Tagline: Your journey. Your choice. Your Elite Go.
 */

const GREEN = '#0F3D2E';
const ACCENT = '#16C995';
const GOLD = '#C6A15B';
const INK = '#122018';
const MUTED = '#5B6B62';

export interface EliteEmailContent {
  heading: string;
  intro: string;
  bodyHtml?: string;
  bodyText?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footnote?: string;
}

function logoUrl(): string {
  const explicit = String(process.env.EMAIL_LOGO_URL || '').trim();
  if (explicit) return explicit;
  const base = String(process.env.EMAIL_PUBLIC_WEB_BASE || 'https://elite-go-web-staging.up.railway.app').replace(/\/+$/, '');
  return `${base}/brand/ic_eg_mark.png`;
}

export function renderEliteEmail(content: EliteEmailContent): { htmlBody: string; textBody: string } {
  const cta = content.ctaLabel && content.ctaUrl
    ? `<p style="margin:28px 0;"><a href="${escapeHtml(content.ctaUrl)}" style="background:${ACCENT};color:#04140E;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:700;display:inline-block;">${escapeHtml(content.ctaLabel)}</a></p>`
    : '';
  const logo = `<img src="${escapeHtml(logoUrl())}" width="56" height="56" alt="Elite Go" style="display:block;margin-bottom:12px;border:0;" />`;
  const htmlBody = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${escapeHtml(content.heading)}</title></head>
<body style="margin:0;padding:0;background:#07110C;font-family:Georgia,'Times New Roman',serif;color:${INK};">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#07110C;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#F7F4EC;border-radius:18px;overflow:hidden;">
        <tr><td style="background:${GREEN};padding:28px 28px 22px;color:#F7F4EC;">
          ${logo}
          <div style="font-size:13px;letter-spacing:3px;color:${GOLD};font-family:Arial,sans-serif;">ELITE GO</div>
          <div style="font-size:26px;margin-top:8px;">${escapeHtml(content.heading)}</div>
          <div style="margin-top:8px;color:${GOLD};font-size:14px;">Your journey. Your choice. Your Elite Go.</div>
        </td></tr>
        <tr><td style="padding:28px;font-family:Arial,sans-serif;line-height:1.6;color:${INK};">
          <p style="margin-top:0;">${escapeHtml(content.intro)}</p>
          ${content.bodyHtml || ''}
          ${cta}
          ${content.footnote ? `<p style="color:${MUTED};font-size:13px;">${escapeHtml(content.footnote)}</p>` : ''}
        </td></tr>
        <tr><td style="padding:18px 28px 26px;background:#EFE8D8;font-family:Arial,sans-serif;font-size:12px;color:${MUTED};">
          Elite Go · The Elite Crew (Pty) Ltd<br/>
          Support: yosef.c@example.com · Drivers: xena.w@example.org · Passengers: zara.a@example.net<br/>
          Payments: zoe.m@example.net · Safety: zoe.r@example.net<br/>
          © 2026 The Elite Crew (Pty) Ltd. This is an official Elite Go message.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const textBody = [
    content.heading,
    '',
    content.intro,
    '',
    content.bodyText || '',
    content.ctaLabel && content.ctaUrl ? `${content.ctaLabel}: ${content.ctaUrl}` : '',
    content.footnote || '',
    '',
    'Your journey. Your choice. Your Elite Go.',
    'Elite Go · The Elite Crew (Pty) Ltd',
    'Support: yosef.c@example.com · Safety: zoe.r@example.net · Payments: zoe.m@example.net',
    '© 2026 The Elite Crew (Pty) Ltd',
  ]
    .filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== ''))
    .join('\n');

  return { htmlBody, textBody };
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
