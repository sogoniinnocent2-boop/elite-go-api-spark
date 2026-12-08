export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/** New-password policy. Existing sign-ins are never re-checked against it. */
export function newPasswordProblem(password: unknown, email?: string): string | null {
  const value = typeof password === 'string' ? password : '';
  if (value.length < MIN_PASSWORD_LENGTH) {
    return `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    return `Passwords can be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  if (email && value.toLowerCase() === email.trim().toLowerCase()) {
    return 'Your password cannot be your email address.';
  }
  return null;
}
