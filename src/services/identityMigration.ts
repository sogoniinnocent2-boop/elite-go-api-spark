import { FieldPath, FieldValue, Firestore } from 'firebase-admin/firestore';
import {
  IdentityDocumentType,
  maskIdentityNumber,
  normalisePassportNumber,
  validateIdentity,
} from '../validation/identity';
import { IDENTITY_COLLECTION } from './identityService';
import {
  clampIdentityMigrationPageSize,
  isLastMigrationPage,
} from './firestoreReadBounds';

/**
 * Moves full identity numbers out of profile documents into identity_private.
 * Copy first, read back and compare, and only then replace the profile value with
 * a masked one. A conflicting restricted record is never overwritten and the
 * profile is left untouched. Never log the values handled here.
 */

export const MIGRATION_RUNS_COLLECTION = 'identity_migration_runs';
export const MIGRATION_SOURCE = 'PHASE3_MIGRATION';

export type MigrationSource = 'users' | 'taxi_operators' | 'taxi_sponsored_drivers';

export type MigrationOutcome =
  | 'MIGRATED'
  | 'ALREADY_RESTRICTED'
  | 'CONFLICT'
  | 'NO_FULL_NUMBER'
  | 'VERIFY_FAILED';

export interface MigrationCandidate {
  source: MigrationSource;
  docId: string;
  key: string;
  documentType: IdentityDocumentType;
  number: string;
  record: Record<string, any>;
  profilePatch: Record<string, any>;
}

function isMasked(value: string): boolean {
  return value.startsWith('•') || value.includes('•');
}

function fullValue(raw: unknown): string {
  const value = String(raw ?? '').trim();
  return value && !isMasked(value) ? value : '';
}

function inferType(declared: unknown, number: string): IdentityDocumentType {
  const type = String(declared ?? '').toUpperCase();
  if (type === 'PASSPORT' || type === 'SA_ID') return type;
  return /^\d{13}$/.test(number.replace(/[\s-]/g, '')) ? 'SA_ID' : 'PASSPORT';
}

function canonicalNumber(type: IdentityDocumentType, raw: string): string {
  return type === 'SA_ID' ? raw.replace(/[\s-]/g, '') : normalisePassportNumber(raw);
}

/**
 * Builds the restricted record for a legacy value. Legacy values that fail today's
 * validation are still preserved (deleting them would lose identity information)
 * and are marked for review instead.
 */
function restrictedRecord(
  source: MigrationSource,
  docId: string,
  type: IdentityDocumentType,
  number: string,
  extra: { issuingCountryIso2?: unknown; nationalityIso2?: unknown; expiryDate?: unknown; dateOfBirth?: unknown },
  subjectUid: string | null,
  applicationId: string | null,
  today?: string
) {
  const check = validateIdentity(
    {
      documentType: type,
      number,
      issuingCountryIso2: extra.issuingCountryIso2,
      nationalityIso2: extra.nationalityIso2,
      expiryDate: extra.expiryDate,
      dateOfBirth: extra.dateOfBirth,
    },
    'PASSENGER',
    today
  );
  const at = Date.now();
  const base = check.ok
    ? check.identity
    : {
        documentType: type,
        number,
        numberLast4: number.slice(-4),
        numberMasked: maskIdentityNumber(number),
        issuingCountryIso2: type === 'SA_ID' ? 'ZA' : String(extra.issuingCountryIso2 || '').toUpperCase(),
        nationalityIso2: String(extra.nationalityIso2 || '').toUpperCase(),
        expiryDate: String(extra.expiryDate || ''),
        dateOfBirth: String(extra.dateOfBirth || ''),
        citizenship: '' as const,
      };
  return {
    ...base,
    subjectUid,
    applicationId,
    source: MIGRATION_SOURCE,
    migratedFrom: `${source}/${docId}`,
    legacyValidation: check.ok ? 'VALID' : 'NEEDS_REVIEW',
    legacyValidationCodes: check.ok ? [] : Object.values(check.fieldErrors),
    createdAt: at,
    updatedAt: at,
  };
}

export function planUserMigration(docId: string, data: Record<string, any>, today?: string): MigrationCandidate | null {
  const raw = fullValue(data.idNumber);
  if (!raw) return null;
  const type = inferType(data.identityDocumentType, raw);
  const number = canonicalNumber(type, raw);
  const record = restrictedRecord(
    'users',
    docId,
    type,
    number,
    {
      issuingCountryIso2: data.identityIssueCountryIso2,
      nationalityIso2: data.identityNationalityIso2,
      expiryDate: data.identityExpiryDate,
      dateOfBirth: data.dateOfBirth,
    },
    docId,
    null,
    today
  );
  return {
    source: 'users',
    docId,
    key: docId,
    documentType: type,
    number,
    record,
    profilePatch: {
      idNumber: FieldValue.delete(),
      idNumberMasked: record.numberMasked,
      idNumberLast4: record.numberLast4,
      identityDocumentType: type,
      identityRecordStatus: 'RECORDED',
      ...(record.issuingCountryIso2 ? { identityIssueCountryIso2: record.issuingCountryIso2 } : {}),
      ...(record.nationalityIso2 ? { identityNationalityIso2: record.nationalityIso2 } : {}),
      ...(record.expiryDate ? { identityExpiryDate: record.expiryDate } : {}),
    },
  };
}

export function planTaxiMigration(
  source: 'taxi_operators' | 'taxi_sponsored_drivers',
  docId: string,
  data: Record<string, any>,
  today?: string
): MigrationCandidate | null {
  const passport = fullValue(data.passportNumber);
  const saId = fullValue(data.saIdNumber);
  const raw = passport || saId;
  if (!raw) return null;
  const type: IdentityDocumentType = passport ? 'PASSPORT' : 'SA_ID';
  const number = canonicalNumber(type, raw);
  const isOperator = source === 'taxi_operators';
  const key = data.identityRef || (isOperator ? docId : `app_${docId}`);
  const record = restrictedRecord(
    source,
    docId,
    type,
    number,
    {
      issuingCountryIso2: data.passportIssueCountry,
      nationalityIso2: data.nationality,
      expiryDate: data.passportExpiry,
      dateOfBirth: data.dateOfBirth,
    },
    isOperator ? docId : data.linkedUid || null,
    isOperator ? null : docId,
    today
  );
  const masked = `••••${number.slice(-4)}`;
  return {
    source,
    docId,
    key,
    documentType: type,
    number,
    record,
    profilePatch: {
      identityDocumentType: type,
      saIdNumber: type === 'SA_ID' ? masked : '',
      passportNumber: type === 'PASSPORT' ? masked : '',
      idNumberLast4: record.numberLast4,
      identityRef: key,
    },
  };
}

export interface MigrationSummary {
  mode: 'DRY_RUN' | 'APPLY';
  scanned: Record<MigrationSource, number>;
  outcomes: Record<MigrationOutcome, number>;
  needsReview: number;
}

function emptySummary(mode: MigrationSummary['mode']): MigrationSummary {
  return {
    mode,
    scanned: { users: 0, taxi_operators: 0, taxi_sponsored_drivers: 0 },
    outcomes: { MIGRATED: 0, ALREADY_RESTRICTED: 0, CONFLICT: 0, NO_FULL_NUMBER: 0, VERIFY_FAILED: 0 },
    needsReview: 0,
  };
}

async function migrateOne(db: Firestore, c: MigrationCandidate, apply: boolean): Promise<MigrationOutcome> {
  const privateRef = db.collection(IDENTITY_COLLECTION).doc(c.key);
  const existing = await privateRef.get();
  if (existing.exists) {
    const current = existing.data() ?? {};
    if (current.documentType !== c.documentType || current.number !== c.number) return 'CONFLICT';
    if (apply) await db.collection(c.source).doc(c.docId).set(c.profilePatch, { merge: true });
    return 'ALREADY_RESTRICTED';
  }
  if (!apply) return 'MIGRATED';
  await privateRef.create(c.record);
  const check = (await privateRef.get()).data() ?? {};
  if (check.number !== c.number || check.documentType !== c.documentType) return 'VERIFY_FAILED';
  await db.collection(c.source).doc(c.docId).set(c.profilePatch, { merge: true });
  return 'MIGRATED';
}

/**
 * Ops-only identity migration. Complete enumeration is required for correctness, so
 * sources are scanned in ordered checkpointed pages (not a single unbounded .get()).
 * migrateOne remains idempotent — safe to re-run / resume after interruption.
 * Never execute against staging/production from agent workflows.
 */
export async function runIdentityMigration(
  db: Firestore,
  options: {
    apply: boolean;
    today?: string;
    include?: (source: MigrationSource, docId: string) => boolean;
    /** Controlled page size for restartable batch scans (default 200, max 500). */
    pageSize?: number;
  }
): Promise<MigrationSummary> {
  const summary = emptySummary(options.apply ? 'APPLY' : 'DRY_RUN');
  const pageSize = clampIdentityMigrationPageSize(options.pageSize);
  const sources: MigrationSource[] = ['users', 'taxi_operators', 'taxi_sponsored_drivers'];
  for (const source of sources) {
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
    for (;;) {
      let query: FirebaseFirestore.Query = db
        .collection(source)
        .orderBy(FieldPath.documentId())
        .limit(pageSize);
      if (cursor) query = query.startAfter(cursor);
      const snap = await query.get();
      if (snap.empty) break;

      for (const doc of snap.docs) {
        if (options.include && !options.include(source, doc.id)) continue;
        summary.scanned[source] += 1;
        const data = doc.data();
        const candidate =
          source === 'users'
            ? planUserMigration(doc.id, data, options.today)
            : planTaxiMigration(source, doc.id, data, options.today);
        if (!candidate) {
          summary.outcomes.NO_FULL_NUMBER += 1;
          continue;
        }
        if (candidate.record.legacyValidation === 'NEEDS_REVIEW') summary.needsReview += 1;
        summary.outcomes[await migrateOne(db, candidate, options.apply)] += 1;
      }

      cursor = snap.docs[snap.docs.length - 1];
      if (isLastMigrationPage(pageSize, snap.size)) break;
    }
  }
  if (options.apply) {
    const runRef = db.collection(MIGRATION_RUNS_COLLECTION).doc();
    await runRef.set({
      runId: runRef.id,
      ...summary,
      pageSize,
      finishedAt: FieldValue.serverTimestamp(),
    });
  }
  return summary;
}
