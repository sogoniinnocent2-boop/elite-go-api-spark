import { FieldValue } from '../db/firestoreCompat';
import { admin, db } from '../config/firebase';
import { IdentityError, maskedProfileFields, recordOwnIdentity, firestoreIdentityStore } from './identityService';
import { evaluateDeclaredVehicle, VehicleEligibilityError } from './registrationVehicleEligibility';
import {
  clientUidConflicts,
  clipText,
  isAllowedDriverDocumentPath,
  isSelfRegisterAccountType,
  normalizeAccountType,
  profileRoleFor,
  rejectProtectedClientFields,
  rolesCompatible,
  STAFF_ROLES,
} from './registrationPolicy';
import { loadTrustedEmailState } from './emailVerificationService';
import { dispatchDriverDocumentsSubmitted, dispatchRegistrationEmails } from './emailDispatch';
import { AuthenticatedRequest } from '../middleware/auth';

export class RegistrationError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
  }
}

type LegalConfig = {
  activeTermsVersion: string;
  activePrivacyNoticeVersion: string;
};

async function getActiveLegalConfig(): Promise<LegalConfig> {
  const defaults = { activeTermsVersion: '1.0', activePrivacyNoticeVersion: '1.0' };
  try {
    const snap = await db.collection('config').doc('legal').get();
    if (!snap.exists) return defaults;
    const data = snap.data() || {};
    return {
      activeTermsVersion: String(data.activeTermsVersion || defaults.activeTermsVersion).trim() || defaults.activeTermsVersion,
      activePrivacyNoticeVersion:
        String(data.activePrivacyNoticeVersion || defaults.activePrivacyNoticeVersion).trim() ||
        defaults.activePrivacyNoticeVersion,
    };
  } catch {
    return defaults;
  }
}

function publicProfile(uid: string, data: Record<string, any>, emailState: { emailVerified: boolean; emailVerificationStatus: string }) {
  return {
    uid,
    role: data.role ?? null,
    fullName: data.fullName ?? '',
    firstName: data.firstName ?? '',
    surname: data.surname ?? '',
    email: data.email ?? '',
    phone: data.phone ?? '',
    verificationStatus: data.verificationStatus ?? null,
    identityRecordStatus: data.identityRecordStatus ?? null,
    identityVerificationStatus: data.identityVerificationStatus ?? null,
    idNumberMasked: data.idNumberMasked ?? null,
    idNumberLast4: data.idNumberLast4 ?? null,
    identityDocumentType: data.identityDocumentType ?? null,
    emailVerified: emailState.emailVerified,
    emailVerificationStatus: emailState.emailVerificationStatus,
    isTermsAccepted: data.isTermsAccepted === true,
    vehicleInfo: data.vehicleInfo ?? null,
    licenceInfo: data.licenceInfo ?? null,
  };
}

function structuredAddressFrom(body: Record<string, any>) {
  const raw = body.structuredAddress && typeof body.structuredAddress === 'object' ? body.structuredAddress : {};
  return {
    countryIso2: clipText(raw.countryIso2 || 'ZA', 2) || 'ZA',
    countryName: clipText(raw.countryName || 'South Africa', 80) || 'South Africa',
    province: clipText(raw.province, 80),
    city: clipText(raw.city, 80),
    suburb: clipText(raw.suburb, 80),
    streetAddress: clipText(raw.streetAddress || body.residentialAddress, 200),
  };
}

function identityBody(accountType: 'PASSENGER' | 'ELITE_DRIVER', body: Record<string, any>) {
  const identity = body.identity && typeof body.identity === 'object' ? body.identity : body;
  return {
    purpose: accountType === 'ELITE_DRIVER' ? 'ELITE_DRIVER' : 'PASSENGER',
    documentType: identity.documentType || identity.identityDocumentType || 'SA_ID',
    number: identity.number || identity.idNumber || identity.identityNumber,
    issuingCountryIso2: identity.issuingCountryIso2 || identity.identityIssueCountryIso2 || '',
    nationalityIso2: identity.nationalityIso2 || identity.identityNationalityIso2 || '',
    expiryDate: identity.expiryDate || identity.identityExpiryDate || identity.passportExpiry || '',
  };
}

export async function registerAccount(input: {
  uid: string;
  body: Record<string, any>;
  req?: AuthenticatedRequest;
  phone?: { raw?: string | null; verified: boolean } | null;
}) {
  const uid = input.uid;
  const body = input.body || {};

  if (clientUidConflicts(uid, body.uid)) {
    throw new RegistrationError(403, 'UID_MISMATCH', 'The account id must match the signed-in user.');
  }
  const protectedField = rejectProtectedClientFields(body);
  if (protectedField) {
    throw new RegistrationError(
      400,
      'PROTECTED_FIELD',
      `The client cannot set ${protectedField}. The Elite Go API owns that field.`
    );
  }

  const accountType = normalizeAccountType(body.accountType || body.role);
  if (!accountType) {
    throw new RegistrationError(
      400,
      'INVALID_ACCOUNT_TYPE',
      'Choose Passenger, Elite Driver, Taxi Driver, Fleet Owner, or Fleet Driver.'
    );
  }
  if (accountType === 'FLEET_DRIVER') {
    throw new RegistrationError(
      409,
      'USE_FLEET_ACTIVATION',
      'Fleet drivers join through a fleet invitation, not self-registration.'
    );
  }
  if (accountType === 'TAXI_DRIVER' || accountType === 'FLEET_OWNER') {
    throw new RegistrationError(
      409,
      'USE_TAXI_OPERATORS',
      'Taxi Driver and Fleet Owner applications are submitted through POST /api/v1/taxi/operators.'
    );
  }
  if (!isSelfRegisterAccountType(accountType)) {
    throw new RegistrationError(400, 'INVALID_ACCOUNT_TYPE', 'This account type cannot be self-registered here.');
  }

  const requestedRole = profileRoleFor(accountType);
  const authState = await loadTrustedEmailState(uid, input.req);
  if (authState.disabled) {
    throw new RegistrationError(403, 'ACCOUNT_DISABLED', 'Your account has been disabled or suspended. Please contact Elite Go support.');
  }

  const authEmail = String(authState.email || '')
    .trim()
    .toLowerCase();
  const submittedEmail = clipText(body.email, 120).toLowerCase();
  if (!authEmail) {
    throw new RegistrationError(400, 'EMAIL_MISSING', 'The signed-in account has no email address.');
  }
  if (submittedEmail && submittedEmail !== authEmail) {
    throw new RegistrationError(400, 'EMAIL_MISMATCH', 'The email address must match the signed-in account.');
  }

  if (body.termsAccepted !== true && body.isTermsAccepted !== true) {
    throw new RegistrationError(400, 'CONSENT_REQUIRED', 'You must accept the Terms of Service and acknowledge the Privacy Notice to register.');
  }
  if (body.privacyAcknowledged !== true && body.isPrivacyAcknowledged !== true) {
    throw new RegistrationError(400, 'CONSENT_REQUIRED', 'You must accept the Terms of Service and acknowledge the Privacy Notice to register.');
  }

  const legal = await getActiveLegalConfig();
  const termsVersion = clipText(body.termsVersion || legal.activeTermsVersion, 20);
  const privacyVersion = clipText(body.privacyVersion || legal.activePrivacyNoticeVersion, 20);
  if (termsVersion !== legal.activeTermsVersion || privacyVersion !== legal.activePrivacyNoticeVersion) {
    throw new RegistrationError(
      409,
      'LEGAL_VERSION_MISMATCH',
      `Legal document versions have updated (Terms v${legal.activeTermsVersion}, Privacy v${legal.activePrivacyNoticeVersion}). Refresh and review before accepting.`
    );
  }

  const firstName = clipText(body.firstName, 80);
  const surname = clipText(body.surname, 80);
  const fullName = clipText(body.fullName || `${firstName} ${surname}`.trim(), 160);
  const phone = clipText(body.phone, 20);
  const residentialAddress = clipText(body.residentialAddress, 200);
  if (!firstName || !surname) {
    throw new RegistrationError(400, 'NAME_REQUIRED', 'Enter a valid first name and surname.');
  }
  if (!phone) {
    throw new RegistrationError(400, 'PHONE_REQUIRED', 'Enter a valid mobile number.');
  }

  const userRef = db.collection('users').doc(uid);
  const existingSnap = await userRef.get();
  const existing = existingSnap.exists ? existingSnap.data() || {} : null;
  if (existing) {
    const existingRole = String(existing.role || '').toUpperCase();
    if (STAFF_ROLES.has(existingRole)) {
      throw new RegistrationError(409, 'ROLE_CONFLICT', 'This sign-in belongs to a staff account and cannot be re-registered.');
    }
    if (!rolesCompatible(existingRole, requestedRole)) {
      throw new RegistrationError(
        409,
        'ROLE_CONFLICT',
        `This account is already registered as ${existingRole}. The same sign-in cannot acquire an additional unauthorized role.`
      );
    }
  }

  let identityResult;
  try {
    identityResult = await recordOwnIdentity(uid, identityBody(accountType, body));
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw error;
  }

  let vehicleVerdict: Record<string, unknown> | null = null;
  if (accountType === 'ELITE_DRIVER') {
    const vehicle = body.vehicle && typeof body.vehicle === 'object' ? body.vehicle : body.vehicleInfo || {};
    try {
      vehicleVerdict = (await evaluateDeclaredVehicle('DRIVER', {
        make: vehicle.make,
        model: vehicle.model,
        year: vehicle.year,
        color: vehicle.color,
        passengerCapacity: vehicle.passengerCapacity,
        bodyType: vehicle.bodyType || vehicle.vehicleType,
        registrationNumber: vehicle.registrationNumber,
      })) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof VehicleEligibilityError) {
        throw new RegistrationError(error.status, error.code, error.message);
      }
      throw error;
    }
    if (String(vehicleVerdict?.outcome || '') === 'REJECTED') {
      throw new RegistrationError(
        400,
        'VEHICLE_REJECTED',
        String(vehicleVerdict?.message || 'This vehicle is not eligible for Elite Driver.')
      );
    }
  }

  const identityRecord = await firestoreIdentityStore().get(uid);
  const nowConsent = Date.now();
  const structuredAddress = structuredAddressFrom(body);

  const profile: Record<string, any> = {
    uid,
    fullName,
    firstName,
    surname,
    email: authEmail,
    phone,
    phoneCountryIso2: clipText(body.phoneCountryIso2 || 'ZA', 2) || 'ZA',
    phoneDialCode: clipText(body.phoneDialCode || '+27', 6) || '+27',
    residentialAddress,
    structuredAddress,
    role: requestedRole,
    createdAt: existing?.createdAt ?? FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    isTermsAccepted: true,
    termsConsent: existing?.termsConsent || { version: legal.activeTermsVersion, acceptedAt: nowConsent },
    privacyAcknowledgement:
      existing?.privacyAcknowledgement || { version: legal.activePrivacyNoticeVersion, acknowledgedAt: nowConsent },
    marketingConsent: existing?.marketingConsent || {
      optedIn: body.marketingOptedIn === true || body.isMarketingOptedIn === true,
      updatedAt: nowConsent,
    },
    identityVerificationStatus: existing?.identityVerificationStatus || 'PENDING_REVIEW',
    phoneVerificationStatus: existing?.phoneVerificationStatus || 'UNVERIFIED',
    emailVerificationStatus: authState.emailVerificationStatus,
    ...(identityRecord ? maskedProfileFields(identityRecord as any) : {}),
  };

  if (accountType === 'PASSENGER') {
    profile.passengerProfile = {
      firstName,
      surname,
      residentialAddress,
      structuredAddress,
    };
  } else {
    profile.verificationStatus = existing?.verificationStatus || 'PENDING';
    profile.complianceLegacyStatus = existing?.complianceLegacyStatus || 'NEW_APPLICATION';
    const vehicle = body.vehicle && typeof body.vehicle === 'object' ? body.vehicle : body.vehicleInfo || {};
    profile.vehicleInfo = {
      make: clipText(vehicle.make, 40),
      model: clipText(vehicle.model, 40),
      year: clipText(vehicle.year, 4),
      color: clipText(vehicle.color, 40),
      registrationNumber: clipText(vehicle.registrationNumber, 20).toUpperCase(),
      vehicleType: clipText(vehicle.vehicleType || vehicle.bodyType, 40),
      passengerCapacity: Number(vehicle.passengerCapacity || 0),
      licenceDiscPath: isAllowedDriverDocumentPath(uid, vehicle.licenceDiscPath)
        ? String(vehicle.licenceDiscPath)
        : existing?.vehicleInfo?.licenceDiscPath || '',
      vehicleApprovalStatus: existing?.vehicleInfo?.vehicleApprovalStatus || 'PENDING',
      eliteScanStatus: existing?.vehicleInfo?.eliteScanStatus || 'PENDING',
    };
    const licence = body.licence && typeof body.licence === 'object' ? body.licence : body.licenceInfo || {};
    profile.licenceInfo = {
      licenceNumber: clipText(licence.licenceNumber, 40),
      expiryDate: clipText(licence.expiryDate, 10),
      prdpNumber: clipText(licence.prdpNumber, 40),
      prdpExpiryDate: clipText(licence.prdpExpiryDate, 10),
      licenceCategories: Array.isArray(licence.licenceCategories) ? licence.licenceCategories.slice(0, 12) : [],
      licenceDocumentPath: isAllowedDriverDocumentPath(uid, licence.licenceDocumentPath)
        ? String(licence.licenceDocumentPath)
        : existing?.licenceInfo?.licenceDocumentPath || '',
      prdpDocumentPath: isAllowedDriverDocumentPath(uid, licence.prdpDocumentPath)
        ? String(licence.prdpDocumentPath)
        : existing?.licenceInfo?.prdpDocumentPath || '',
      licenceReviewStatus: existing?.licenceInfo?.licenceReviewStatus || 'PENDING',
      prdpReviewStatus: existing?.licenceInfo?.prdpReviewStatus || 'PENDING',
    };
    if (isAllowedDriverDocumentPath(uid, body.idDocumentPath)) profile.idDocumentPath = String(body.idDocumentPath);
    else if (existing?.idDocumentPath) profile.idDocumentPath = existing.idDocumentPath;
    if (isAllowedDriverDocumentPath(uid, body.selfiePath)) profile.selfiePath = String(body.selfiePath);
    else if (existing?.selfiePath) profile.selfiePath = existing.selfiePath;
    profile.eliteScanLedger = existing?.eliteScanLedger || {
      initialAttemptsUsed: 0,
      initialFreeAllowance: 2,
      paymentStatus: 'NOT_APPLICABLE',
    };
  }

  let replayed = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (snap.exists) {
      const current = snap.data() || {};
      const currentRole = String(current.role || '').toUpperCase();
      if (STAFF_ROLES.has(currentRole) || !rolesCompatible(currentRole, requestedRole)) {
        throw new RegistrationError(
          409,
          'ROLE_CONFLICT',
          `This account is already registered as ${currentRole || 'another role'}. The same sign-in cannot acquire an additional unauthorized role.`
        );
      }
      replayed = true;
      const patch: Record<string, unknown> = {
        updatedAt: FieldValue.serverTimestamp(),
        emailVerificationStatus: authState.emailVerificationStatus,
      };
      if (accountType === 'ELITE_DRIVER') {
        const currentVehicle = current.vehicleInfo || {};
        if (!currentVehicle.licenceDiscPath && profile.vehicleInfo?.licenceDiscPath) {
          patch.vehicleInfo = {
            ...currentVehicle,
            licenceDiscPath: profile.vehicleInfo.licenceDiscPath,
          };
        }
        if (!current.idDocumentPath && profile.idDocumentPath) patch.idDocumentPath = profile.idDocumentPath;
        if (!current.selfiePath && profile.selfiePath) patch.selfiePath = profile.selfiePath;
      }
      tx.set(userRef, patch, { merge: true });
      return;
    }
    tx.set(userRef, profile);
  });

  const saved = (await userRef.get()).data() || profile;
  dispatchRegistrationEmails({
    uid,
    accountType,
    replayed,
    emailVerified: authState.emailVerified,
  });
  return {
    replayed,
    created: !replayed,
    accountType,
    profile: publicProfile(uid, saved, authState),
    identity: identityResult.identity,
    vehicle: vehicleVerdict,
    registration: null,
  };
}

export async function attachDriverRegistrationDocuments(uid: string, body: Record<string, any>) {
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) {
    throw new RegistrationError(404, 'PROFILE_NOT_FOUND', 'Register the driver account before attaching documents.');
  }
  const user = snap.data() || {};
  if (String(user.role || '') !== 'DRIVER') {
    throw new RegistrationError(403, 'ROLE_MISMATCH', 'Only an Elite Driver account can attach these documents.');
  }
  const patch: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
  const { assertDriverDocumentPresent } = await import('./driverDocumentMediaStore');
  const requirePresent = async (path: unknown, message: string) => {
    if (!isAllowedDriverDocumentPath(uid, path)) {
      throw new RegistrationError(400, 'INVALID_DOCUMENT_PATH', message);
    }
    try {
      await assertDriverDocumentPresent(uid, String(path));
    } catch (error: any) {
      throw new RegistrationError(
        error?.status || 400,
        error?.code || 'DOCUMENT_OBJECT_MISSING',
        error?.message || 'The document did not reach Elite Go. Upload it again.'
      );
    }
  };
  if (body.idDocumentPath != null) {
    await requirePresent(body.idDocumentPath, 'Identity document path is not allowed.');
    patch.idDocumentPath = String(body.idDocumentPath);
  }
  if (body.selfiePath != null) {
    await requirePresent(body.selfiePath, 'Selfie path is not allowed.');
    patch.selfiePath = String(body.selfiePath);
  }
  if (body.licenceDocumentPath != null) {
    await requirePresent(body.licenceDocumentPath, 'Licence document path is not allowed.');
    patch['licenceInfo.licenceDocumentPath'] = String(body.licenceDocumentPath);
  }
  if (body.prdpDocumentPath != null) {
    await requirePresent(body.prdpDocumentPath, 'PrDP document path is not allowed.');
    patch['licenceInfo.prdpDocumentPath'] = String(body.prdpDocumentPath);
  }
  if (body.licenceDiscPath != null) {
    await requirePresent(body.licenceDiscPath, 'Licence disc path is not allowed.');
    patch['vehicleInfo.licenceDiscPath'] = String(body.licenceDiscPath);
  }
  const replacements: Array<[string, unknown, string, string]> = [
    ['idDocumentPath', user.idDocumentPath, 'identity', 'identityVerificationStatus'],
    ['licenceDocumentPath', user.licenceInfo?.licenceDocumentPath, 'licence', 'licenceInfo.licenceReviewStatus'],
    ['prdpDocumentPath', user.licenceInfo?.prdpDocumentPath, 'prdp', 'licenceInfo.prdpReviewStatus'],
    ['licenceDiscPath', user.vehicleInfo?.licenceDiscPath, 'vehicle', 'vehicleInfo.vehicleApprovalStatus'],
  ];
  for (const [field, previous, slot, statusField] of replacements) {
    if (body[field] == null || !previous || String(previous) === String(body[field])) continue;
    patch[statusField] = 'PENDING';
    if (user.documentReview?.[slot]) {
      patch[`documentReview.${slot}`] = { status: 'PENDING', storagePath: String(body[field]), replacedAt: Date.now() };
      patch['documentReview.overallStatus'] = 'PENDING_REVIEW';
    }
  }
  await userRef.update(patch);
  dispatchDriverDocumentsSubmitted(uid);
  const saved = (await userRef.get()).data() || {};
  return {
    uid,
    idDocumentPath: saved.idDocumentPath || null,
    selfiePath: saved.selfiePath || null,
    licenceDocumentPath: saved.licenceInfo?.licenceDocumentPath || null,
    prdpDocumentPath: saved.licenceInfo?.prdpDocumentPath || null,
    licenceDiscPath: saved.vehicleInfo?.licenceDiscPath || null,
    verificationStatus: saved.verificationStatus || 'PENDING',
  };
}

export async function getOwnAccountProfile(uid: string, req?: AuthenticatedRequest) {
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) {
    throw new RegistrationError(404, 'PROFILE_NOT_FOUND', 'No Elite Go account profile exists for this sign-in.');
  }
  const state = await loadTrustedEmailState(uid, req);
  return { profile: publicProfile(uid, snap.data() || {}, state) };
}

/** Used by tests and diagnostics. Does not create Auth users. */
export async function authUserExists(uid: string): Promise<boolean> {
  try {
    await admin.auth().getUser(uid);
    return true;
  } catch {
    return false;
  }
}
