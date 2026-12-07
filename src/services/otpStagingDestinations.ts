/**
 * Owner-authorized Elite Go Staging OTP test destinations (M38).
 * Used only when live OTP send is explicitly authorized — never enables LIVE_SEND itself.
 */

import { liveSendAuthorized } from '../taxi/deliveryProviders';

/** Canonical E.164 for local SA mobile 0663778578. */
export const STAGING_OTP_SMS_E164 = '+27663778578';

export const STAGING_OTP_EMAILS = [
  'theelitecrew911@gmail.com',
  'sogoniinnocent2@gmail.com',
] as const;

export function normalizeSaMobileToE164(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('27') && digits.length === 11) return `+${digits}`;
  if (digits.startsWith('0') && digits.length === 10) return `+27${digits.slice(1)}`;
  if (digits.length === 9 && /^[6-8]/.test(digits)) return `+27${digits}`;
  if (String(raw || '').trim().startsWith('+') && digits.length >= 10) return `+${digits}`;
  return String(raw || '').trim();
}

export function normalizeOtpEmail(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

/**
 * When live OTP is on and staging allowlist enforcement is active, destination must match
 * the owner-authorized test set (unless OTP_STAGING_ALLOW_ANY=1).
 */
export function stagingOtpAllowlistEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!liveSendAuthorized('OTP')) return false;
  if (env.OTP_STAGING_ALLOW_ANY === '1') return false;
  const elite = String(env.ELITE_ENV || '').toUpperCase();
  if (elite === 'STAGING') return true;
  return env.OTP_STAGING_ALLOWLIST_ENFORCE === '1';
}

export function assertStagingOtpDestinationAllowed(params: {
  channel: 'EMAIL' | 'SMS';
  destination: string;
  env?: NodeJS.ProcessEnv;
}): { ok: true; normalized: string } | { ok: false; code: string; message: string } {
  const env = params.env || process.env;
  if (!stagingOtpAllowlistEnforced(env)) {
    const normalized =
      params.channel === 'EMAIL'
        ? normalizeOtpEmail(params.destination)
        : normalizeSaMobileToE164(params.destination);
    return { ok: true, normalized };
  }

  if (params.channel === 'EMAIL') {
    const email = normalizeOtpEmail(params.destination);
    if ((STAGING_OTP_EMAILS as readonly string[]).includes(email)) {
      return { ok: true, normalized: email };
    }
    return {
      ok: false,
      code: 'OTP_STAGING_DESTINATION_BLOCKED',
      message:
        'Live OTP on staging is limited to owner-authorized test email destinations. Contact operations to adjust the allowlist.',
    };
  }

  const phone = normalizeSaMobileToE164(params.destination);
  if (phone === STAGING_OTP_SMS_E164) {
    return { ok: true, normalized: phone };
  }
  return {
    ok: false,
    code: 'OTP_STAGING_DESTINATION_BLOCKED',
    message:
      'Live OTP on staging is limited to the owner-authorized test SMS destination (+27663778578). Contact operations to adjust the allowlist.',
  };
}

export function stagingOtpDestinationSummary() {
  return {
    emails: [...STAGING_OTP_EMAILS],
    smsE164: STAGING_OTP_SMS_E164,
    note: 'Allowlist applies only when live OTP is authorized on STAGING (or OTP_STAGING_ALLOWLIST_ENFORCE=1). Does not enable LIVE_SEND.',
  };
}
