import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { claimServiceRegistration, purposeToCategory, recordIdentityAudit, type ClaimResult } from './identityRegistry';
import {
  IdentityInput,
  IdentityPurpose,
  ValidIdentity,
  maskIdentityNumber,
  validateIdentity,
} from '../validation/identity';

/** Full identity numbers live only here. Client rules: owner read of own uid record, no writes. */
export const IDENTITY_COLLECTION = 'identity_private';

/** Roles that may reveal a full number (owner decision D2). Every reveal is audited. */
export const IDENTITY_REVEAL_ROLES = ['SUPER_ADMIN', 'FOUNDER'] as const;

/** Minimal key/value store so the taxi engine (TaxiDb) and Firestore share one code path. */
export interface IdentityStore {
  get(key: string): Promise<Record<string, any> | null>;
  set(key: string, data: Record<string, any>): Promise<void>;
}

export function firestoreIdentityStore(): IdentityStore {
  return {
    async get(key) {
      const snap = await db.collection(IDENTITY_COLLECTION).doc(key).get();
      return snap.exists ? (snap.data() as Record<string, any>) : null;
    },
    async set(key, data) {
      await db.collection(IDENTITY_COLLECTION).doc(key).set(data);
    },
  };
}

export class IdentityError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fieldErrors?: Record<string, string>
  ) {
    super(message);
  }
}

export interface PrivateIdentityRecord extends ValidIdentity {
  subjectUid: string | null;
  applicationId: string | null;
  source: string;
  createdAt: number;
  updatedAt: number;
  movedFrom?: string | null;
}

export function buildPrivateRecord(
  identity: ValidIdentity,
  meta: { subjectUid?: string | null; applicationId?: string | null; source: string; createdAt?: number }
): PrivateIdentityRecord {
  const at = Date.now();
  return {
    ...identity,
    subjectUid: meta.subjectUid ?? null,
    applicationId: meta.applicationId ?? null,
    source: meta.source,
    createdAt: meta.createdAt ?? at,
    updatedAt: at,
  };
}

/** Fields that may appear on a profile or staff screen. Never includes the full number. */
export function maskedIdentityView(record: Record<string, any> | null | undefined) {
  if (!record) return null;
  return {
    documentType: record.documentType ?? null,
    numberMasked: record.numberMasked || maskIdentityNumber(String(record.number || '')),
    numberLast4: record.numberLast4 ?? null,
    issuingCountryIso2: record.issuingCountryIso2 || null,
    nationalityIso2: record.nationalityIso2 || null,
    expiryDate: record.expiryDate || null,
    dateOfBirth: record.dateOfBirth || null,
    recordStatus: 'RECORDED',
  };
}

export function maskedProfileFields(identity: ValidIdentity) {
  return {
    idNumberMasked: identity.numberMasked,
    idNumberLast4: identity.numberLast4,
    identityDocumentType: identity.documentType,
    identityIssueCountryIso2: identity.issuingCountryIso2,
    identityNationalityIso2: identity.nationalityIso2,
    identityExpiryDate: identity.expiryDate,
    identityRecordStatus: 'RECORDED',
  };
}

export function validateOrThrow(input: IdentityInput, purpose: IdentityPurpose, today?: string): ValidIdentity {
  const result = validateIdentity(input, purpose, today);
  if (!result.ok) throw new IdentityError(400, 'IDENTITY_INVALID', result.message, result.fieldErrors);
  return result.identity;
}

function sameDocument(a: Record<string, any> | null, b: ValidIdentity): boolean {
  return !!a && a.documentType === b.documentType && a.number === b.number;
}

const USER_PURPOSES: Record<string, IdentityPurpose> = {
  PASSENGER: 'PASSENGER',
  ELITE_DRIVER: 'ELITE_DRIVER',
};

/**
 * Records the caller's own identity document (Passenger / Elite Driver).
 * Called after the Auth account exists and before the profile is written, or
 * later to correct an unapproved record. An approved identity cannot be
 * replaced from the client.
 */
export async function recordOwnIdentity(
  uid: string,
  body: Record<string, any>,
  ctx: { phone?: { raw?: string | null; verified: boolean } | null } = {}
) {
  const purpose = USER_PURPOSES[String(body.purpose || '').toUpperCase()];
  if (!purpose) {
    throw new IdentityError(400, 'IDENTITY_INVALID', 'purpose must be PASSENGER or ELITE_DRIVER.', { purpose: 'PURPOSE' });
  }
  const identity = validateOrThrow(body, purpose);
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  const user = userSnap.exists ? userSnap.data() ?? {} : null;
  if (user && user.role && user.role !== (purpose === 'PASSENGER' ? 'PASSENGER' : 'DRIVER')) {
    throw new IdentityError(409, 'ROLE_MISMATCH', 'This identity purpose does not match the account role.');
  }

  // Backend-authoritative uniqueness: one registration per service category per verified identity,
  // surviving account deletion. Throws IdentityRegistryError (friendly message + next step) on a duplicate.
  const category = purposeToCategory(purpose);
  const registration: ClaimResult | null = category
    ? await claimServiceRegistration({
        uid,
        category,
        identity,
        phone: ctx.phone ?? null,
        source: `POST /identity (${purpose})`,
      })
    : null;

  const store = firestoreIdentityStore();
  const existing = await store.get(uid);
  if (sameDocument(existing, identity)) {
    if (user && user.identityRecordStatus !== 'RECORDED') {
      await userRef.set({ ...maskedProfileFields(identity), idNumber: FieldValue.delete() }, { merge: true });
    }
    return { identity: maskedIdentityView(existing), replayed: true, registration };
  }
  if (existing && user?.identityVerificationStatus === 'APPROVED') {
    throw new IdentityError(
      409,
      'IDENTITY_LOCKED',
      'Your identity document is already verified. Contact Elite Go support to change it.'
    );
  }

  const record = buildPrivateRecord(identity, {
    subjectUid: uid,
    source: purpose,
    createdAt: existing?.createdAt,
  });
  await store.set(uid, record);
  if (user) {
    const patch: Record<string, unknown> = {
      ...maskedProfileFields(identity),
      idNumber: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (existing && user.identityVerificationStatus !== 'APPROVED') {
      patch.identityVerificationStatus = 'PENDING_REVIEW';
    }
    await userRef.set(patch, { merge: true });
  }
  return { identity: maskedIdentityView(record), replayed: false, registration };
}

export async function getOwnIdentity(uid: string) {
  return { identity: maskedIdentityView(await firestoreIdentityStore().get(uid)) };
}

/** Masked identity for staff screens. Never returns the full number. */
export async function adminIdentityView(uid: string, viewerUid?: string) {
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) throw new IdentityError(404, 'NOT_FOUND', 'User not found.');
  // Sensitive identity access by staff is logged (masked view only; no identity value is ever logged).
  if (viewerUid) {
    await recordIdentityAudit({ type: 'STAFF_VIEWED_IDENTITY', actor: viewerUid, uid, detail: { view: 'MASKED' } });
  }
  const user = userSnap.data() ?? {};
  const record = await firestoreIdentityStore().get(uid);
  const review = user.documentReview ?? {};
  return {
    uid,
    role: user.role ?? null,
    identity: maskedIdentityView(record) ?? (user.idNumberLast4
      ? {
          documentType: user.identityDocumentType ?? null,
          numberMasked: user.idNumberMasked || `•••• ${user.idNumberLast4}`,
          numberLast4: user.idNumberLast4,
          issuingCountryIso2: user.identityIssueCountryIso2 ?? null,
          nationalityIso2: user.identityNationalityIso2 ?? null,
          expiryDate: user.identityExpiryDate ?? null,
          dateOfBirth: null,
          recordStatus: 'PROFILE_ONLY',
        }
      : null),
    identityVerificationStatus: user.identityVerificationStatus ?? null,
    documents: {
      identity: review.identity ?? { status: user.identityVerificationStatus ?? 'PENDING_REVIEW' },
      licence: review.licence ?? { status: user.licenceInfo?.licenceReviewStatus ?? 'PENDING' },
      prdp: review.prdp ?? { status: user.licenceInfo?.prdpReviewStatus ?? 'PENDING' },
      vehicle: review.vehicle ?? { status: user.vehicleInfo?.vehicleApprovalStatus ?? 'PENDING' },
    },
    reviewHistory: Array.isArray(review.history) ? review.history.slice(-50) : [],
    canRevealFullNumber: false,
  };
}

/**
 * Audited full-number reveal. Callers must already be authorised for
 * IDENTITY_REVEAL_ROLES at the route. The number is never written to the log.
 */
export async function revealIdentity(adminUid: string, key: string, reason: unknown) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < 10) {
    throw new IdentityError(400, 'REASON_REQUIRED', 'Give a reason of at least 10 characters for revealing an identity number.');
  }
  const record = await firestoreIdentityStore().get(key);
  if (!record) throw new IdentityError(404, 'NOT_FOUND', 'No identity record exists for this person.');
  // Must not swallow failures: no audit entry, no reveal.
  const auditRef = db.collection('admin_audit_logs').doc();
  await auditRef.set({
    logId: auditRef.id,
    adminUid,
    action: 'IDENTITY_REVEALED',
    targetCollection: IDENTITY_COLLECTION,
    targetId: key,
    timestamp: FieldValue.serverTimestamp(),
    details: {
      reason: why.slice(0, 500),
      documentType: record.documentType,
      numberLast4: record.numberLast4,
    },
  });
  return {
    documentType: record.documentType,
    number: record.number,
    issuingCountryIso2: record.issuingCountryIso2 || null,
    nationalityIso2: record.nationalityIso2 || null,
    expiryDate: record.expiryDate || null,
    notice: 'This reveal was recorded in the admin audit log with your reason.',
  };
}
