/**
 * Pure email-verification policy. A client-supplied emailVerified flag is never trusted.
 */

export type TrustedEmailState = {
  email: string | null;
  emailVerified: boolean;
  disabled: boolean;
};

export function trustedEmailVerified(state: TrustedEmailState | null | undefined): boolean {
  return !!state && state.disabled !== true && state.emailVerified === true;
}

/**
 * Staging-only dashboard testing switch. Production and emulator stay fail-closed.
 * EMAIL_VERIFICATION_REQUIRED=0 is ignored unless ELITE_ENV=STAGING.
 */
export function emailVerificationRequired(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const eliteEnv = String(env.ELITE_ENV || env.EG_ENV || '')
    .trim()
    .toUpperCase();
  const flag = String(env.EMAIL_VERIFICATION_REQUIRED ?? '')
    .trim()
    .toLowerCase();
  if (eliteEnv === 'STAGING' && (flag === '0' || flag === 'false' || flag === 'off')) {
    return false;
  }
  return true;
}

/** Disabled accounts stay blocked. Unverified accounts may proceed only when the staging switch is off. */
export function emailVerificationSatisfied(
  state: TrustedEmailState | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!state || state.disabled === true) return false;
  if (!emailVerificationRequired(env)) return true;
  return state.emailVerified === true;
}

export function stagingVerificationBypassMessage(): string {
  return (
    'Email verification is switched off on this staging environment so dashboards can be tested. ' +
    'Accounts stay unverified until a real verification code is confirmed. No verification email is sent.'
  );
}

export function pendingVerificationMessage(emailAvailable: boolean): string {
  if (emailAvailable) {
    return 'Verify your email address before using this Elite Go feature. SMTP acceptance is not proof the code reached your inbox. Check your inbox, then refresh verification status.';
  }
  return (
    'Email verification cannot be completed on this environment because email delivery is unavailable. ' +
    'Your account stays unverified until a real verification message can be sent and confirmed. ' +
    'Elite Go will not mark the email as verified without the authentication provider confirming it.'
  );
}

export function resendUnavailableMessage(): string {
  return (
    'A verification email was not sent. Email delivery is unavailable on this environment. ' +
    'Do not wait for a message. Try again later when email delivery is configured.'
  );
}

export function ignoreClientEmailVerifiedClaim(_claimed: unknown): false {
  return false;
}
