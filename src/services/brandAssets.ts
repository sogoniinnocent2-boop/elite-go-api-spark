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
  /** Approved founder identity. Never expand this to the full legal name in templates. */
  founderName: 'I.M Sogoni',
  founderTitle: 'Founder',
  passengerTagline: 'Your Journey, Our Priority.',
  driverTagline: 'Your Journey, Our Priority.',
  missionTagline: 'The Elite Crew — Moving Communities. Creating Opportunities.',
} as const;

/**
 * Approved founder signature block (Section 3.1). Identical across every Elite Go template,
 * welcome email, statement and PDF so the founder identity never drifts.
 */
export function founderSignatureLines(): string[] {
  return [
    'Kind regards,',
    '',
    BRAND.founderName,
    BRAND.founderTitle,
    BRAND.company,
    'Elite Go',
    '',
    BRAND.shortMark,
    BRAND.passengerTagline,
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
