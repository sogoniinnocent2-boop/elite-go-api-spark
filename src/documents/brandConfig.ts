/**
 * ONE brand configuration for every official email and PDF.
 *
 * Source of truth for colours is the Android theme (`ui/theme/Color.kt`): EliteGreenPrimary #16C995, EliteBlack #0D1712.
 * (Before this module, PDFs used #00E676 / #0A0E0C while emails used the Android values: an inconsistency this removes.)
 *
 * Nothing here invents company details. Registration number, postal address and phone are shown only when the
 * owner configures them (COMPANY_REG_NUMBER, COMPANY_ADDRESS, SUPPORT_PHONE). The company stamp and any signature
 * image are used only when the owner supplies the approved files and only on documents whose status allows them.
 */
import fs from 'fs';
import path from 'path';
import { BRAND, supportEmail, supportPhone, approvedCompanyStampPath, approvedFounderSignaturePath } from '../services/brandAssets';

export const BRAND_COLOURS = {
  primaryGreen: '#16C995',
  secondaryGreen: '#0E9A6C',
  /** Readable green for TEXT on white (primary green on white fails WCAG contrast). */
  greenOnLight: '#0B6B45',
  ink: '#0D1712',
  textOnDark: '#F4F7F5',
  mutedOnDark: '#A7B8AE',
  mutedOnLight: '#4B5B52',
  pageBackground: '#F4F7F5',
  warning: '#92400E',
  danger: '#B91C1C',
  divider: '#D5DED8',
} as const;

export const BRAND_TYPOGRAPHY = {
  /** In-app typeface (res/font/plus_jakarta_sans). Not embedded in PDFs: PDFs use the standard Helvetica family. */
  appFont: 'Plus Jakarta Sans',
  pdfFont: 'Helvetica',
  pdfFontBold: 'Helvetica-Bold',
  emailStack: 'Arial, Helvetica, sans-serif',
} as const;

export type BrandAssetRole =
  | 'MAIN_LOGO_DARK_BACKGROUND'
  | 'PDF_HEADER_LOGO'
  | 'EMAIL_LOGO'
  | 'LIGHT_BACKGROUND_LOGO'
  | 'COMPACT_ICON'
  | 'COMPANY_STAMP'
  | 'SIGNATURE_IMAGE';

export interface BrandAsset {
  role: BrandAssetRole;
  status: 'AVAILABLE' | 'MISSING_OWNER_ASSET_REQUIRED';
  path?: string;
  url?: string;
  note: string;
}

function fileIfPresent(p: string): string | null {
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

const ASSET_DIR = path.resolve(__dirname, '../../assets/brand');

/** 512px derivative of the approved emblem (same artwork, downscaled once, high-quality) for PDF headers. */
export function pdfLogoPath(): string | null {
  const override = (process.env.BRAND_PDF_LOGO_PATH || '').trim();
  return (override && fileIfPresent(path.resolve(process.cwd(), override))) || fileIfPresent(path.join(ASSET_DIR, 'elite-go-emblem-512.png')) || fileIfPresent(path.join(ASSET_DIR, 'elite-go-emblem.png'));
}

/**
 * Emails cannot embed the 1.6 MB master and must not hotlink an unknown host. The logo is shown only when the owner
 * configures a public HTTPS URL for it (BRAND_EMAIL_LOGO_URL). Otherwise emails show the "ELITE GO" wordmark.
 */
export function emailLogoUrl(): string | null {
  const v = (process.env.BRAND_EMAIL_LOGO_URL || '').trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(v) ? v : null;
}

/** Owner-configured https link to the documents / renewal page (BRAND_APP_DOCUMENTS_URL). Null until the owner sets it. */
export function appDocumentsUrl(): string | null {
  const v = (process.env.BRAND_APP_DOCUMENTS_URL || '').trim();
  return /^https:\/\/[^\s"'<>?#]+$/i.test(v) ? v : null;
}

export function companyDetails() {
  return {
    product: BRAND.product,
    legalName: BRAND.company,
    supportEmail: supportEmail(),
    supportPhone: supportPhone(),
    registrationNumber: (process.env.COMPANY_REG_NUMBER || '').trim() || null,
    address: (process.env.COMPANY_ADDRESS || '').trim() || null,
  };
}

/** Single-line company footer made ONLY of configured facts. */
export function companyFooterLine(): string {
  const c = companyDetails();
  return [c.product + ' · ' + c.legalName, c.registrationNumber ? `Reg. ${c.registrationNumber}` : null, c.address, c.supportEmail, c.supportPhone]
    .filter(Boolean)
    .join(' · ');
}

export function brandAssetManifest(): BrandAsset[] {
  const main = fileIfPresent(path.join(ASSET_DIR, 'elite-go-emblem.png'));
  const pdf = pdfLogoPath();
  const email = emailLogoUrl();
  const stamp = approvedCompanyStampPath();
  const sig = approvedFounderSignaturePath();
  return [
    { role: 'MAIN_LOGO_DARK_BACKGROUND', status: main ? 'AVAILABLE' : 'MISSING_OWNER_ASSET_REQUIRED', path: main ?? undefined, note: 'Approved emblem tile (self-contained dark tile). Master 1254x1254; never stretched.' },
    { role: 'PDF_HEADER_LOGO', status: pdf ? 'AVAILABLE' : 'MISSING_OWNER_ASSET_REQUIRED', path: pdf ?? undefined, note: '512x512 downscale of the approved emblem. Drawn square at 56pt (~650 dpi): not pixelated.' },
    { role: 'EMAIL_LOGO', status: email ? 'AVAILABLE' : 'MISSING_OWNER_ASSET_REQUIRED', url: email ?? undefined, note: 'Needs a public HTTPS URL on an owner-controlled host (BRAND_EMAIL_LOGO_URL). Until set, emails use the text wordmark.' },
    { role: 'LIGHT_BACKGROUND_LOGO', status: 'MISSING_OWNER_ASSET_REQUIRED', note: 'No approved light-background logo exists in the repos. Not invented; documents use the self-contained dark tile.' },
    { role: 'COMPACT_ICON', status: 'MISSING_OWNER_ASSET_REQUIRED', note: 'Launcher/web icons exist but the owner has not confirmed them as the compact mark for documents.' },
    { role: 'COMPANY_STAMP', status: stamp ? 'AVAILABLE' : 'MISSING_OWNER_ASSET_REQUIRED', path: stamp ?? undefined, note: 'Owner-supplied authentic stamp only (BRAND_COMPANY_STAMP_PATH). Drawn only on documents whose backend approval succeeded.' },
    { role: 'SIGNATURE_IMAGE', status: sig ? 'AVAILABLE' : 'MISSING_OWNER_ASSET_REQUIRED', path: sig ?? undefined, note: 'Owner-supplied approved signature only (BRAND_FOUNDER_SIGNATURE_PATH). Never generated.' },
  ];
}

export { BRAND, supportEmail, supportPhone };
