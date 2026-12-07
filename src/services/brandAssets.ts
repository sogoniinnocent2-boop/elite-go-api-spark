import fs from 'fs';
import path from 'path';

/**
 * Brand identity used in customer emails and PDFs.
 * The founder signature and company stamp are embedded ONLY from owner-supplied, approved image
 * files. Without them documents carry a typed signature block and no stamp graphic: a signature
 * or official stamp is never drawn or fabricated.
 */
export const BRAND = {
  product: 'Elite Go',
  company: 'The Elite Crew (Pty) Ltd',
  shortMark: 'Elite Go (TEC)',
  /**
 * Approved personal introduction — initials only. Never expand to a full legal name
 * in emails, PDFs, receipts, statements or public documents.
 */
  founderName: 'Mr I.M. Sogoni',
  founderTitle: 'Founder',
  passengerTagline: 'Your Journey, Our Priority.',
  driverTagline: 'Your Journey, Our Priority.',
  missionTagline: 'The Elite Crew — Moving Communities. Creating Opportunities.',
} as const;

/**
 * Default customer-facing signature (M30). Company brand only — no personal name.
 */
export function companySignatureLines(): string[] {
  return [
    'Kind regards,',
    '',
    BRAND.product,
    BRAND.company,
    'The Elite Crew',
    '',
    'Official Elite Go communication.',
  ];
}

/**
 * Use only when a personal introduction is specifically required.
 * Always initials form: Mr I.M. Sogoni — never a full legal name.
 */
export function founderSignatureLines(): string[] {
  return [
    'Kind regards,',
    '',
    BRAND.founderName,
    BRAND.product,
    BRAND.company,
    '',
    'Official Elite Go communication.',
  ];
}

export function supportEmail(): string {
  return (process.env.SUPPORT_EMAIL || 'support@elitego.co.za').trim();
}

/** Optional; never invented. Shown only when configured. */
export function supportPhone(): string | null {
  const v = (process.env.SUPPORT_PHONE || '').trim();
  return v || null;
}

function readableFile(p: string | undefined): string | null {
  if (!p) return null;
  const resolved = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
  try {
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

export function brandLogoPath(): string | null {
  return (
    readableFile(process.env.BRAND_LOGO_PATH) ??
    readableFile(path.resolve(__dirname, '../../assets/brand/elite-go-emblem.png'))
  );
}

export function approvedFounderSignaturePath(): string | null {
  return readableFile(process.env.BRAND_FOUNDER_SIGNATURE_PATH);
}

export function approvedCompanyStampPath(): string | null {
  return readableFile(process.env.BRAND_COMPANY_STAMP_PATH);
}
