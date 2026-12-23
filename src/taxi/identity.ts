export const TAXI_ADMIN_REVIEW_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_OFFICER'] as const;
export const TAXI_ADMIN_CASH_ROLES = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN'] as const;

export type TaxiAccountRole = 'TAXI_DRIVER' | 'FLEET_OWNER' | 'FLEET_DRIVER';

export function isAnonymousSignIn(provider?: string | null): boolean {
  return provider === 'anonymous';
}

export function roleForTaxiAccountKind(kind: string): TaxiAccountRole {
  if (kind === 'FLEET_OWNER') return 'FLEET_OWNER';
  if (kind === 'FLEET_DRIVER') return 'FLEET_DRIVER';
  return 'TAXI_DRIVER';
}

export function taxiUserProfile(input: {
  uid: string;
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  role: TaxiAccountRole;
  isTermsAccepted?: boolean;
  termsConsent?: { version: string; acceptedAt: number } | null;
  privacyAcknowledgement?: { version: string; acknowledgedAt: number } | null;
}) {
  const base: Record<string, unknown> = {
    uid: input.uid,
    fullName: input.fullName || '',
    email: input.email || '',
    phone: input.phone || '',
    role: input.role,
    verificationStatus: 'PENDING' as const,
    isTermsAccepted: input.isTermsAccepted === true,
    createdAt: Date.now(),
  };
  if (input.termsConsent) {
    base.termsConsent = input.termsConsent;
  }
  if (input.privacyAcknowledgement) {
    base.privacyAcknowledgement = input.privacyAcknowledgement;
  }
  return base;
}
