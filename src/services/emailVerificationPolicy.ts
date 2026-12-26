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

export function pendingVerificationMessage(emailAvailable: boolean): string {
  if (emailAvailable) {
    return 'Verify your email address before using this Elite Go feature. Check your inbox, then refresh verification status.';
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
