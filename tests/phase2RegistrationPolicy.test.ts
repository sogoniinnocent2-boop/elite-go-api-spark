import {
  classifyDeliveryStatus,
  clientUidConflicts,
  deliveryWasConfirmed,
  isAllowedDriverDocumentPath,
  isSelfRegisterAccountType,
  normalizeAccountType,
  profileRoleFor,
  rejectProtectedClientFields,
  rolesCompatible,
} from '../src/services/registrationPolicy';
import {
  emailVerificationRequired,
  emailVerificationSatisfied,
  ignoreClientEmailVerifiedClaim,
  pendingVerificationMessage,
  trustedEmailVerified,
} from '../src/services/emailVerificationPolicy';

describe('Phase 2 registration policy', () => {
  test('maps passenger, elite driver, taxi, fleet owner and fleet driver', () => {
    expect(normalizeAccountType('passenger')).toBe('PASSENGER');
    expect(normalizeAccountType('DRIVER')).toBe('ELITE_DRIVER');
    expect(normalizeAccountType('ELITE_DRIVER')).toBe('ELITE_DRIVER');
    expect(normalizeAccountType('INDEPENDENT_DRIVER')).toBe('TAXI_DRIVER');
    expect(normalizeAccountType('FLEET_OWNER')).toBe('FLEET_OWNER');
    expect(normalizeAccountType('FLEET_DRIVER')).toBe('FLEET_DRIVER');
    expect(normalizeAccountType('SUPER_ADMIN')).toBeNull();
    expect(normalizeAccountType('wizard')).toBeNull();
  });

  test('self-register is passenger and elite driver only', () => {
    expect(isSelfRegisterAccountType('PASSENGER')).toBe(true);
    expect(isSelfRegisterAccountType('ELITE_DRIVER')).toBe(true);
    expect(isSelfRegisterAccountType('TAXI_DRIVER')).toBe(false);
    expect(profileRoleFor('ELITE_DRIVER')).toBe('DRIVER');
  });

  test('same uid cannot take an unauthorized additional role', () => {
    expect(rolesCompatible('PASSENGER', 'PASSENGER')).toBe(true);
    expect(rolesCompatible('PASSENGER', 'DRIVER')).toBe(false);
    expect(rolesCompatible('DRIVER', 'PASSENGER')).toBe(false);
    expect(rolesCompatible('', 'PASSENGER')).toBe(true);
  });

  test('client uid must match the authenticated token uid', () => {
    expect(clientUidConflicts('abc', 'abc')).toBe(false);
    expect(clientUidConflicts('abc', 'other')).toBe(true);
    expect(clientUidConflicts('abc', undefined)).toBe(false);
  });

  test('protected approval and verification fields are rejected from the client', () => {
    expect(rejectProtectedClientFields({ verificationStatus: 'APPROVED' })).toBe('verificationStatus');
    expect(rejectProtectedClientFields({ emailVerified: true })).toBe('emailVerified');
    expect(rejectProtectedClientFields({ emailVerificationStatus: 'VERIFIED' })).toBe('emailVerificationStatus');
    expect(rejectProtectedClientFields({ accountType: 'PASSENGER', firstName: 'Sipho' })).toBeNull();
  });

  test('driver document paths must stay under the caller uid', () => {
    expect(isAllowedDriverDocumentPath('u1', 'driver_documents/u1/licence.jpg')).toBe(true);
    expect(isAllowedDriverDocumentPath('u1', 'driver_documents/u2/licence.jpg')).toBe(false);
    expect(isAllowedDriverDocumentPath('u1', 'driver_documents/u1/../u2/licence.jpg')).toBe(false);
  });

  test('delivery is never reported as sent for dry-run, queued or unavailable providers', () => {
    expect(classifyDeliveryStatus({ status: 'DRY_RUN' })).toBe('DRY_RUN');
    expect(classifyDeliveryStatus({ status: 'QUEUED', provider: 'dev-console' })).toBe('QUEUED');
    expect(classifyDeliveryStatus({ evidence: 'EMAIL_PROVIDER_UNCONFIGURED', status: 'FAILED' })).toBe('UNAVAILABLE');
    expect(classifyDeliveryStatus({ status: 'SENT', provider: 'resend' })).toBe('SENT');
    expect(deliveryWasConfirmed('DRY_RUN')).toBe(false);
    expect(deliveryWasConfirmed('QUEUED')).toBe(false);
    expect(deliveryWasConfirmed('UNAVAILABLE')).toBe(false);
    expect(deliveryWasConfirmed('SENT')).toBe(true);
  });
});

describe('Phase 2 email verification policy', () => {
  test('trusted provider state is required; client claims are ignored', () => {
    expect(trustedEmailVerified({ email: 'a@b.c', emailVerified: true, disabled: false })).toBe(true);
    expect(trustedEmailVerified({ email: 'a@b.c', emailVerified: false, disabled: false })).toBe(false);
    expect(trustedEmailVerified({ email: 'a@b.c', emailVerified: true, disabled: true })).toBe(false);
    expect(ignoreClientEmailVerifiedClaim(true)).toBe(false);
  });

  test('unavailable email delivery is explained honestly', () => {
    expect(pendingVerificationMessage(false)).toMatch(/unavailable/i);
    expect(pendingVerificationMessage(false)).toMatch(/will not mark the email as verified/i);
  });

  test('staging can switch verification off without treating the mailbox as verified', () => {
    expect(emailVerificationRequired({ ELITE_ENV: 'STAGING', EMAIL_VERIFICATION_REQUIRED: '0' })).toBe(false);
    expect(emailVerificationRequired({ ELITE_ENV: 'PRODUCTION', EMAIL_VERIFICATION_REQUIRED: '0' })).toBe(true);
    expect(emailVerificationRequired({ ELITE_ENV: 'STAGING' })).toBe(true);
    expect(
      emailVerificationSatisfied(
        { email: 'a@b.c', emailVerified: false, disabled: false },
        { ELITE_ENV: 'STAGING', EMAIL_VERIFICATION_REQUIRED: '0' }
      )
    ).toBe(true);
    expect(
      emailVerificationSatisfied(
        { email: 'a@b.c', emailVerified: false, disabled: true },
        { ELITE_ENV: 'STAGING', EMAIL_VERIFICATION_REQUIRED: '0' }
      )
    ).toBe(false);
    expect(trustedEmailVerified({ email: 'a@b.c', emailVerified: false, disabled: false })).toBe(false);
  });
});
