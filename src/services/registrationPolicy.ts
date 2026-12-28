/**
 * Pure registration policy. The API is the only writer of users/{uid} identity and role.
 * Clients may submit permitted fields; they may never choose approval, uid, or role escalation.
 */

export const SELF_REGISTER_ACCOUNT_TYPES = ['PASSENGER', 'ELITE_DRIVER'] as const;
export type SelfRegisterAccountType = (typeof SELF_REGISTER_ACCOUNT_TYPES)[number];

export const ALL_ACCOUNT_TYPES = [
  'PASSENGER',
  'ELITE_DRIVER',
  'TAXI_DRIVER',
  'FLEET_OWNER',
  'FLEET_DRIVER',
] as const;
export type AccountType = (typeof ALL_ACCOUNT_TYPES)[number];

export const STAFF_ROLES = new Set([
  'SUPER_ADMIN',
  'FOUNDER',
  'OPERATIONS_ADMIN',
  'FINANCE_ADMIN',
  'SAFETY_OFFICER',
  'SUPPORT_ADMIN',
]);

export const PROTECTED_PROFILE_FIELDS = [
  'uid',
  'accountKind',
  'verificationStatus',
  'identityVerificationStatus',
  'accountStatus',
  'status',
  'isSuspended',
  'emailVerified',
  'emailVerificationStatus',
  'phoneVerificationStatus',
  'identityRecordStatus',
  'idNumber',
  'complianceLegacyStatus',
] as const;

const ACCOUNT_TYPE_ALIASES: Record<string, AccountType> = {
  PASSENGER: 'PASSENGER',
  ELITE_DRIVER: 'ELITE_DRIVER',
  DRIVER: 'ELITE_DRIVER',
  TAXI_DRIVER: 'TAXI_DRIVER',
  TAXI: 'TAXI_DRIVER',
  INDEPENDENT_DRIVER: 'TAXI_DRIVER',
  FLEET_OWNER: 'FLEET_OWNER',
  FLEET_DRIVER: 'FLEET_DRIVER',
};

export function normalizeAccountType(raw: unknown): AccountType | null {
  const key = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  return ACCOUNT_TYPE_ALIASES[key] ?? null;
}

export function profileRoleFor(accountType: AccountType): string {
  if (accountType === 'ELITE_DRIVER') return 'DRIVER';
  return accountType;
}

export function isSelfRegisterAccountType(accountType: AccountType): accountType is SelfRegisterAccountType {
  return accountType === 'PASSENGER' || accountType === 'ELITE_DRIVER';
}

export function rolesCompatible(existingRole: unknown, requestedRole: string): boolean {
  const existing = String(existingRole || '')
    .trim()
    .toUpperCase();
  if (!existing || existing === 'NONE') return true;
  return existing === requestedRole;
}

export function rejectProtectedClientFields(body: Record<string, unknown> | null | undefined): string | null {
  if (!body || typeof body !== 'object') return null;
  for (const field of PROTECTED_PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field) && field !== 'uid') {
      return field;
    }
  }
  if (body.emailVerified === true || String(body.emailVerified).toLowerCase() === 'true') {
    return 'emailVerified';
  }
  return null;
}

export function clientUidConflicts(tokenUid: string, bodyUid: unknown): boolean {
  if (bodyUid == null || bodyUid === '') return false;
  return String(bodyUid) !== tokenUid;
}

export function clipText(value: unknown, max: number): string {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

export function isAllowedDriverDocumentPath(uid: string, path: unknown): boolean {
  const value = String(path ?? '').trim();
  if (!value) return false;
  const prefix = `driver_documents/${uid}/`;
  if (!value.startsWith(prefix)) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  return value.length <= 240;
}

export type DeliveryClassification = 'SENT' | 'SMTP_ACCEPTED' | 'QUEUED' | 'DRY_RUN' | 'FAILED' | 'UNAVAILABLE';

/**
 * Honest delivery classification. SENT only when inbox delivery is confirmed.
 * SMTP_ACCEPTED means the mail server accepted the message. It is not inbox delivery.
 * Dry-run, console, and unconfigured providers are never reported as sent.
 */
export function classifyDeliveryStatus(input: {
  status?: string | null;
  provider?: string | null;
  evidence?: string | null;
  dryRun?: boolean;
}): DeliveryClassification {
  const status = String(input.status || '')
    .trim()
    .toUpperCase();
  const provider = String(input.provider || '').toLowerCase();
  const evidence = String(input.evidence || '').toUpperCase();
  if (input.dryRun || status === 'DRY_RUN' || provider.includes('dry-run') || evidence.includes('DRY_RUN')) {
    return 'DRY_RUN';
  }
  if (
    status === 'UNAVAILABLE' ||
    provider.includes('unavailable') ||
    provider.includes('unconfigured') ||
    evidence.includes('UNCONFIGURED') ||
    evidence.includes('UNAVAILABLE')
  ) {
    return 'UNAVAILABLE';
  }
  if (status === 'FAILED' || status === 'BOUNCED' || status === 'SUPPRESSED') return 'FAILED';
  if (provider.includes('dev-console') || evidence.includes('DEV_CONSOLE')) return 'QUEUED';
  if (status === 'QUEUED' || status === 'SENDING' || status === 'RETRY_PENDING' || status === 'UNKNOWN') return 'QUEUED';
  if (status === 'ACCEPTED' || status === 'SMTP_ACCEPTED') {
    return 'SMTP_ACCEPTED';
  }
  if (status === 'SENT' || status === 'DELIVERED' || status === 'DELIVERY_CONFIRMED') {
    return 'SENT';
  }
  return 'UNAVAILABLE';
}

export function deliveryWasConfirmed(classification: DeliveryClassification): boolean {
  return classification === 'SENT';
}
