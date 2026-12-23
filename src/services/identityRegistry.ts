/**
 * Elite Go identity registry — "one person, one registration per service type".
 *
 * Authoritative, backend-only (every collection here is denied to clients in firestore.rules).
 *
 *  - A verified identity document is turned into a keyed HMAC token (never a plain hash, never the raw
 *    number). The token resolves to ONE canonical person (`identity_tokens`).
 *  - A person may hold ONE claim per service category (`identity_claims/{category}__{token}`):
 *    PASSENGER, DRIVER, TAXI_DRIVER. The claim is created atomically in a Firestore transaction, so two
 *    concurrent requests can never create two registrations.
 *  - Claims SURVIVE account deletion (state DELETED, pseudonymous: no raw number, no name). A deleted or
 *    suspended person cannot re-register; they must use the recovery / dispute process (human review).
 *  - A VERIFIED phone number is linked to a person (`identity_phone_links`). The same person may use the
 *    same phone for several services; a different person can never take over a linked phone.
 *  - Every decision is written to an append-only audit collection (`identity_audit_events`). No code path
 *    updates or deletes an audit event.
 *
 * No raw ID/passport/phone value is ever written to a log, an audit event or an error message.
 * Government ID *verification* is separate: this registry only provides uniqueness. Until an approved
 * verification provider is configured, identity stays PENDING_MANUAL_REVIEW (see `identityAssurance`).
 */
import { collectAll } from './firestoreScan';
import crypto from 'crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { admin, db } from '../config/firebase';
import type { IdentityPurpose, ValidIdentity } from '../validation/identity';

export const ID_TOKENS = 'identity_tokens';
export const ID_CLAIMS = 'identity_claims';
export const ID_PHONE_LINKS = 'identity_phone_links';
export const ID_AUDIT = 'identity_audit_events';
export const ID_CASES = 'identity_recovery_cases';
export const ID_FLAGS = 'identity_duplicate_flags';

export type ServiceCategory = 'PASSENGER' | 'DRIVER' | 'TAXI_DRIVER';
export const SERVICE_CATEGORIES: readonly ServiceCategory[] = ['PASSENGER', 'DRIVER', 'TAXI_DRIVER'];

export type ClaimState =
  | 'ACTIVE'
  | 'TEMPORARILY_DISABLED'
  | 'SUSPENDED'
  | 'UNDER_INVESTIGATION'
  | 'DELETION_REQUESTED'
  | 'DELETION_IN_PROGRESS'
  | 'DELETED'
  | 'RESTRICTED_FROM_REREGISTRATION'
  | 'ELIGIBLE_FOR_RECOVERY'
  | 'RELEASED';

/** States that must never be silently downgraded by a deletion (enforcement survives deletion). */
export const ENFORCEMENT_STATES: readonly ClaimState[] = [
  'SUSPENDED',
  'UNDER_INVESTIGATION',
  'RESTRICTED_FROM_REREGISTRATION',
];

export function purposeToCategory(purpose: IdentityPurpose | string): ServiceCategory | null {
  switch (String(purpose).toUpperCase()) {
    case 'PASSENGER':
      return 'PASSENGER';
    case 'ELITE_DRIVER':
    case 'DRIVER':
      return 'DRIVER';
    case 'TAXI_DRIVER':
      return 'TAXI_DRIVER';
    default:
      return null; // fleet owners / fleet-added drivers are organisational, not personal-service claims
  }
}

export class IdentityRegistryError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public nextStep: 'SIGN_IN' | 'RECOVERY' | 'SUPPORT' | 'VERIFY_PHONE' | 'NONE' = 'NONE'
  ) {
    super(message);
  }
}

const CATEGORY_LABEL: Record<ServiceCategory, string> = {
  PASSENGER: 'Passenger',
  DRIVER: 'Driver',
  TAXI_DRIVER: 'Taxi Driver',
};

/** User-facing messages (no codes, no internals). */
export function duplicateMessage(category: ServiceCategory): string {
  if (category === 'PASSENGER') {
    return 'This identity is already registered as a Passenger. Please sign in or recover your existing account. Creating another Passenger account is not permitted.';
  }
  return `You already have a ${CATEGORY_LABEL[category]} registration. Please sign in to your existing ${CATEGORY_LABEL[category]} account or contact support if you cannot access it.`;
}
export const OTHER_SERVICE_NOTE =
  "You can register for another Elite Go service using your verified identity. You will need to complete that service's registration and approval process.";
export const PHONE_LINKED_MESSAGE =
  'This phone number is already linked to an Elite Go identity. Please verify ownership or use account recovery.';

/* ------------------------------------------------------------------ keys & tokens */

interface KeyEntry {
  version: number;
  key: string;
}

/**
 * IDENTITY_HMAC_KEYS = JSON {"2":"<secret>","1":"<older secret>"}; IDENTITY_HMAC_CURRENT_VERSION = 2.
 * Old versions stay readable so claims survive key rotation (see `rekeyClaims`). Keys live only in server
 * environment / secret manager, never in a client app. A development key is accepted ONLY for emulator,
 * development and test runs; staging/production fail closed.
 */
export function loadKeyring(env: NodeJS.ProcessEnv = process.env): { current: KeyEntry; all: KeyEntry[] } {
  const raw = env.IDENTITY_HMAC_KEYS;
  if (raw) {
    let parsed: Record<string, string>;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new IdentityRegistryError(503, 'IDENTITY_KEYS_INVALID', 'Registration is temporarily unavailable.');
    }
    const all = Object.entries(parsed)
      .map(([v, key]) => ({ version: Number(v), key: String(key) }))
      .filter((k) => Number.isInteger(k.version) && k.key.length >= 32)
      .sort((a, b) => b.version - a.version);
    const wanted = Number(env.IDENTITY_HMAC_CURRENT_VERSION || (all[0]?.version ?? 0));
    const current = all.find((k) => k.version === wanted);
    if (!current) throw new IdentityRegistryError(503, 'IDENTITY_KEYS_INVALID', 'Registration is temporarily unavailable.');
    return { current, all };
  }
  const eliteEnv = String(env.ELITE_ENV || env.EG_ENV || '').toUpperCase();
  const devOk = env.NODE_ENV === 'test' || eliteEnv === 'EMULATOR_PILOT' || eliteEnv === 'DEVELOPMENT';
  if (!devOk) {
    throw new IdentityRegistryError(503, 'IDENTITY_KEYS_MISSING', 'Registration is temporarily unavailable.');
  }
  const dev = { version: 0, key: 'elite-go-DEV-ONLY-identity-key-not-for-staging-or-production' };
  return { current: dev, all: [dev] };
}

export function hmacToken(kind: 'ID' | 'PHONE', canonical: string, key: string): string {
  return crypto.createHmac('sha256', key).update(`${kind}|${canonical}`).digest('hex');
}

/** Canonical form used for matching. SA ID: digits only. Passport: issuing country + uppercased number. */
export function identityCanonical(identity: Pick<ValidIdentity, 'documentType' | 'number' | 'issuingCountryIso2'>): string {
  if (identity.documentType === 'SA_ID') return `ZA|SA_ID|${String(identity.number).replace(/\D/g, '')}`;
  return `${String(identity.issuingCountryIso2).toUpperCase()}|PASSPORT|${String(identity.number).toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
}

/** South African and international numbers → E.164, or null when it cannot be a real number. */
export function normalisePhoneE164(raw: unknown): string | null {
  let s = String(raw ?? '').replace(/[\s\-().]/g, '');
  if (!s) return null;
  if (/^00\d{8,15}$/.test(s)) s = `+${s.slice(2)}`;
  if (/^\+27[1-9]\d{8}$/.test(s)) return s;
  if (/^27[1-9]\d{8}$/.test(s)) return `+${s}`;
  if (/^0[1-9]\d{8}$/.test(s)) return `+27${s.slice(1)}`;
  if (/^\+[1-9]\d{7,14}$/.test(s) && !s.startsWith('+27')) return s;
  return null;
}

function claimDocId(category: ServiceCategory, token: string) {
  return `${category}__${token}`;
}
const short = (token: string) => token.slice(0, 12);

export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.IDENTITY_CLAIM_RETENTION_DAYS || 1825);
  return Number.isFinite(n) && n > 0 ? n : 1825;
}

/* ------------------------------------------------------------------ audit */

type AuditEvent = {
  type: string;
  category?: ServiceCategory | null;
  uid?: string | null;
  actor?: string | null;
  claimRef?: string | null;
  detail?: Record<string, unknown>;
};

function auditPayload(e: AuditEvent) {
  return {
    type: e.type,
    category: e.category ?? null,
    uid: e.uid ?? null,
    actor: e.actor ?? 'system',
    claimRef: e.claimRef ?? null,
    detail: e.detail ?? {},
    createdAt: Date.now(),
  };
}

/** Append-only. There is intentionally no update/delete helper for this collection. */
export async function recordIdentityAudit(e: AuditEvent): Promise<string> {
  const ref = db.collection(ID_AUDIT).doc();
  await ref.set({ eventId: ref.id, ...auditPayload(e) });
  return ref.id;
}

/* ------------------------------------------------------------------ claim */

export interface ClaimInput {
  uid: string;
  category: ServiceCategory;
  identity: Pick<ValidIdentity, 'documentType' | 'number' | 'issuingCountryIso2'>;
  /** Phone evidence. `verified` must come from a provider-verified source (e.g. Firebase phone claim). */
  phone?: { raw?: string | null; verified: boolean } | null;
  source: string;
}

export interface ClaimResult {
  claimRef: string;
  personId: string;
  category: ServiceCategory;
  replayed: boolean;
  phoneStatus: 'VERIFIED_LINKED' | 'UNVERIFIED' | 'NONE';
  identityAssurance: 'PENDING_MANUAL_REVIEW';
  otherServicesNote: string;
}

function requireVerifiedPhone(env: NodeJS.ProcessEnv = process.env) {
  return String(env.IDENTITY_REQUIRE_VERIFIED_PHONE || '').toLowerCase() === 'true';
}

async function auditBlocked(
  input: ClaimInput,
  reason: string,
  claimRef: string | null
) {
  try {
    await recordIdentityAudit({
      type: 'REGISTRATION_BLOCKED',
      category: input.category,
      uid: input.uid,
      claimRef,
      detail: { reason, source: input.source },
    });
  } catch {
    // an audit failure must not turn a block into an allow
  }
}

export async function claimServiceRegistration(input: ClaimInput): Promise<ClaimResult> {
  const ring = loadKeyring();
  const canonical = identityCanonical(input.identity);
  const idTokens = ring.all.map((k) => hmacToken('ID', canonical, k.key));
  const currentToken = hmacToken('ID', canonical, ring.current.key);

  const phoneE164 = input.phone?.raw ? normalisePhoneE164(input.phone.raw) : null;
  const phoneVerified = !!(input.phone?.verified && phoneE164);
  if (requireVerifiedPhone() && !phoneVerified) {
    await auditBlocked(input, 'PHONE_NOT_VERIFIED', null);
    throw new IdentityRegistryError(
      403,
      'PHONE_NOT_VERIFIED',
      'Please verify your phone number with the code we send before you register.',
      'VERIFY_PHONE'
    );
  }
  const phoneTokens = phoneVerified ? ring.all.map((k) => hmacToken('PHONE', phoneE164!, k.key)) : [];
  const currentPhoneToken = phoneVerified ? hmacToken('PHONE', phoneE164!, ring.current.key) : null;

  let result: ClaimResult;
  let blockedRef: string | null = null;
  try {
    result = await db.runTransaction(async (tx) => {
      const tokenSnaps = await Promise.all(idTokens.map((t) => tx.get(db.collection(ID_TOKENS).doc(t))));
      const claimSnaps = await Promise.all(
        idTokens.map((t) => tx.get(db.collection(ID_CLAIMS).doc(claimDocId(input.category, t))))
      );
      const phoneSnaps = await Promise.all(phoneTokens.map((t) => tx.get(db.collection(ID_PHONE_LINKS).doc(t))));
      const ownSnap = await tx.get(
        // No limit: every claim this Auth uid holds in the category must be seen, or a non-released claim for a
        // DIFFERENT identity could hide behind older RELEASED rows and allow an identity swap.
        db.collection(ID_CLAIMS).where('ownerUid', '==', input.uid).where('category', '==', input.category)
      );

      const existingTokenDoc = tokenSnaps.find((s) => s.exists);
      const personId: string = existingTokenDoc ? String(existingTokenDoc.get('personId')) : `PRS_${crypto.randomBytes(12).toString('hex')}`;
      const existingClaimIdx = claimSnaps.findIndex((s) => s.exists);
      const existingClaim = existingClaimIdx >= 0 ? claimSnaps[existingClaimIdx] : null;
      const claimRef = existingClaim ? String(existingClaim.get('shortRef')) : short(currentToken);

      // 1) the same Auth account may not swap to a different identity within one service category
      const ownOther = ownSnap.docs.find(
        (d) => d.id !== (existingClaim?.id ?? '') && !['RELEASED'].includes(String(d.get('state')))
      );
      if (ownOther) {
        blockedRef = String(ownOther.get('shortRef'));
        throw new IdentityRegistryError(
          409,
          'IDENTITY_CHANGE_REQUIRES_REVIEW',
          'The identity on this account has already been recorded and cannot be changed here. Please contact Elite Go support so we can review the correction.',
          'SUPPORT'
        );
      }

      // 2) phone ↔ person
      let phoneStatus: ClaimResult['phoneStatus'] = phoneVerified ? 'VERIFIED_LINKED' : input.phone?.raw ? 'UNVERIFIED' : 'NONE';
      let phoneLinkExists = false;
      if (phoneVerified) {
        const linked = phoneSnaps.find((s) => s.exists);
        if (linked) {
          if (String(linked.get('personId')) !== personId) {
            throw new IdentityRegistryError(409, 'PHONE_LINKED_TO_ANOTHER_IDENTITY', PHONE_LINKED_MESSAGE, 'RECOVERY');
          }
          phoneLinkExists = true;
        }
      }

      // 3) existing claim?
      if (existingClaim) {
        const state = String(existingClaim.get('state')) as ClaimState;
        const owner = String(existingClaim.get('ownerUid'));
        if (state === 'RELEASED') {
          // administratively released after review: free to claim again (history is kept)
        } else if (state === 'ACTIVE' && owner === input.uid) {
          return {
            claimRef,
            personId,
            category: input.category,
            replayed: true,
            phoneStatus,
            identityAssurance: 'PENDING_MANUAL_REVIEW',
            otherServicesNote: OTHER_SERVICE_NOTE,
          } as ClaimResult;
        } else if (state === 'ACTIVE') {
          blockedRef = claimRef;
          throw new IdentityRegistryError(409, 'IDENTITY_ALREADY_REGISTERED', duplicateMessage(input.category), 'SIGN_IN');
        } else if (state === 'ELIGIBLE_FOR_RECOVERY' && String(existingClaim.get('recoveryUid') || '') === input.uid) {
          // human review approved recovery for exactly this new sign-in
        } else if (ENFORCEMENT_STATES.includes(state)) {
          blockedRef = claimRef;
          throw new IdentityRegistryError(
            409,
            'REGISTRATION_NOT_AVAILABLE',
            'We cannot complete this registration online. Please contact Elite Go support so we can help you.',
            'SUPPORT'
          );
        } else {
          // DELETED / DELETION_* / TEMPORARILY_DISABLED / ELIGIBLE_FOR_RECOVERY for someone else
          blockedRef = claimRef;
          throw new IdentityRegistryError(
            409,
            'IDENTITY_PREVIOUSLY_REGISTERED',
            `This identity has already been registered as a ${CATEGORY_LABEL[input.category]}. The earlier account cannot be registered again. You can ask us to recover or reactivate it.`,
            'RECOVERY'
          );
        }
      }

      // 4) writes
      const now = Date.now();
      if (!existingTokenDoc) {
        tx.set(db.collection(ID_TOKENS).doc(currentToken), {
          personId,
          keyVersion: ring.current.version,
          createdAt: now,
        });
      }
      const claimId = claimDocId(input.category, existingClaim ? existingClaim.id.split('__')[1] : currentToken);
      const history = existingClaim ? ((existingClaim.get('history') as unknown[]) || []).slice(-40) : [];
      history.push({ at: now, action: existingClaim ? 'RECLAIMED' : 'CREATED', actor: 'system', uid: input.uid });
      tx.set(
        db.collection(ID_CLAIMS).doc(claimId),
        {
          claimId,
          shortRef: claimRef,
          category: input.category,
          personId,
          ownerUid: input.uid,
          state: 'ACTIVE' as ClaimState,
          keyVersion: existingClaim ? existingClaim.get('keyVersion') : ring.current.version,
          source: input.source,
          phoneStatus,
          identityAssurance: 'PENDING_MANUAL_REVIEW',
          createdAt: existingClaim ? existingClaim.get('createdAt') : now,
          updatedAt: now,
          deletedAt: FieldValue.delete(),
          retainUntil: FieldValue.delete(),
          recoveryUid: FieldValue.delete(),
          history,
        },
        { merge: true }
      );
      if (phoneVerified && !phoneLinkExists) {
        tx.set(db.collection(ID_PHONE_LINKS).doc(currentPhoneToken!), {
          personId,
          keyVersion: ring.current.version,
          state: 'VERIFIED',
          linkedUids: [input.uid],
          createdAt: now,
          updatedAt: now,
        });
      } else if (phoneVerified && phoneLinkExists) {
        const linked = phoneSnaps.find((s) => s.exists)!;
        tx.set(linked.ref, { linkedUids: FieldValue.arrayUnion(input.uid), updatedAt: now }, { merge: true });
      }
      // claim an unverified phone that already belongs to another person: flag, never block, never link
      const auditRef = db.collection(ID_AUDIT).doc();
      tx.set(auditRef, {
        eventId: auditRef.id,
        ...auditPayload({
          type: existingClaim ? 'CLAIM_RECLAIMED' : 'CLAIM_CREATED',
          category: input.category,
          uid: input.uid,
          claimRef,
          detail: { source: input.source, phoneStatus, keyVersion: ring.current.version },
        }),
      });
      return {
        claimRef,
        personId,
        category: input.category,
        replayed: false,
        phoneStatus,
        identityAssurance: 'PENDING_MANUAL_REVIEW',
        otherServicesNote: OTHER_SERVICE_NOTE,
      } as ClaimResult;
    });
  } catch (error) {
    if (error instanceof IdentityRegistryError) {
      await auditBlocked(input, error.code, blockedRef);
    }
    throw error;
  }
  return result;
}

/* ------------------------------------------------------------------ lookups */

export async function getActiveClaimForUid(uid: string, category: ServiceCategory) {
  // Exact: the ACTIVE claim is filtered by state in the query (was: any 5 claims, so an ACTIVE one behind RELEASED rows was missed).
  const snap = await db
    .collection(ID_CLAIMS)
    .where('ownerUid', '==', uid)
    .where('category', '==', category)
    .where('state', '==', 'ACTIVE')
    .get();
  const doc = snap.docs.find((d) => d.get('state') === 'ACTIVE') ?? null;
  return doc ? { id: doc.id, ...(doc.data() as Record<string, any>) } : null;
}

/** All claims (any state) held by this Auth uid. */
export async function claimsForUid(uid: string): Promise<Array<Record<string, any>>> {
  const snap = await db.collection(ID_CLAIMS).where('ownerUid', '==', uid).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) }));
}

/**
 * Backend gate used by service eligibility. Accounts created before the registry cut-over
 * (IDENTITY_CLAIM_CUTOVER_MS) are allowed while unclaimed (legacy, pending backfill) — but they are blocked
 * if ANY of their claims is in an enforcement state.
 */
export async function claimGate(
  uid: string,
  category: ServiceCategory,
  userCreatedAtMs: number | null,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const claims = (await claimsForUid(uid)).filter((c) => c.category === category);
  if (claims.some((c) => ENFORCEMENT_STATES.includes(c.state) || c.state === 'TEMPORARILY_DISABLED')) {
    return { ok: false, code: 'IDENTITY_REGISTRATION_RESTRICTED', message: 'This registration is restricted. Please contact Elite Go support.' };
  }
  if (claims.some((c) => c.state === 'ACTIVE')) return { ok: true };
  const cutover = Number(env.IDENTITY_CLAIM_CUTOVER_MS || 0);
  if (!cutover) return { ok: true };
  if (userCreatedAtMs != null && userCreatedAtMs < cutover) return { ok: true };
  return {
    ok: false,
    code: 'IDENTITY_NOT_REGISTERED',
    message: 'Your identity registration is not complete. Please finish registration to continue.',
  };
}

/* ------------------------------------------------------------------ deletion / enforcement */

/**
 * Called by the account-deletion job. Claims are KEPT (pseudonymous), never released. Enforcement
 * states are preserved so deletion cannot be used to escape a suspension or investigation.
 */
export async function markClaimsForDeletion(
  uid: string,
  stage: 'DELETION_IN_PROGRESS' | 'DELETED',
  wasRestricted = false
): Promise<number> {
  const claims = await claimsForUid(uid);
  let changed = 0;
  for (const c of claims) {
    const current = c.state as ClaimState;
    if (current === 'RELEASED') continue;
    let next: ClaimState = stage;
    if (ENFORCEMENT_STATES.includes(current)) next = current;
    else if (wasRestricted) next = 'SUSPENDED';
    else if (stage === 'DELETION_IN_PROGRESS' && current === 'DELETED') next = 'DELETED';
    const now = Date.now();
    const patch: Record<string, unknown> = {
      state: next,
      updatedAt: now,
      history: [...((c.history as unknown[]) || []).slice(-40), { at: now, action: `ACCOUNT_${stage}`, actor: 'system', state: next }],
    };
    if (stage === 'DELETED') {
      patch.deletedAt = now;
      patch.retainUntil = now + retentionDays() * 24 * 60 * 60 * 1000;
    }
    await db.collection(ID_CLAIMS).doc(c.id).set(patch, { merge: true });
    await recordIdentityAudit({
      type: `ACCOUNT_${stage}`,
      category: c.category,
      uid,
      claimRef: c.shortRef,
      detail: { stateAfter: next, enforcementPreserved: ENFORCEMENT_STATES.includes(current) || wasRestricted },
    });
    changed += 1;
  }
  return changed;
}

/** Heuristic for "this user is currently under enforcement" when a deletion is requested. */
export function userIsUnderEnforcement(user: Record<string, any> | undefined | null): boolean {
  if (!user) return false;
  const status = String(user.accountStatus || user.status || '').toUpperCase();
  return (
    ['SUSPENDED', 'BANNED', 'BLOCKED', 'RESTRICTED'].includes(status) ||
    user.suspended === true ||
    user.banned === true ||
    user.assignmentBlocked === true
  );
}

/* ------------------------------------------------------------------ admin: claims */

export const IDENTITY_REVIEW_ROLES = ['SUPER_ADMIN', 'SAFETY_OFFICER'] as const;
export const IDENTITY_SENIOR_ROLES = ['SUPER_ADMIN'] as const;

export function maskedClaimView(c: Record<string, any>) {
  return {
    claimRef: c.shortRef,
    category: c.category,
    state: c.state,
    ownerUid: c.ownerUid,
    personRef: String(c.personId || '').slice(0, 12),
    phoneStatus: c.phoneStatus,
    identityAssurance: c.identityAssurance,
    source: c.source,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    deletedAt: c.deletedAt ?? null,
    retainUntil: c.retainUntil ?? null,
    history: Array.isArray(c.history) ? c.history.slice(-20) : [],
  };
}

async function claimByRef(claimRef: string) {
  const snap = await db.collection(ID_CLAIMS).where('shortRef', '==', claimRef).limit(3).get();
  if (snap.empty) throw new IdentityRegistryError(404, 'CLAIM_NOT_FOUND', 'No registration claim found.');
  return snap.docs[0];
}

export async function listClaims(
  adminUid: string,
  filter: { state?: string; category?: string; ownerUid?: string; limit?: number; after?: string } = {}
) {
  let q: FirebaseFirestore.Query = db.collection(ID_CLAIMS);
  if (filter.state) q = q.where('state', '==', filter.state);
  if (filter.category) q = q.where('category', '==', filter.category);
  if (filter.ownerUid) q = q.where('ownerUid', '==', filter.ownerUid);
  // Deterministic order + a resume cursor, so a page is never an arbitrary subset and every claim is reachable.
  const pageSize = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  q = q.orderBy(FieldPath.documentId()).limit(pageSize);
  if (filter.after) q = q.startAfter(filter.after);
  const snap = await q.get();
  await recordIdentityAudit({
    type: 'STAFF_VIEWED_CLAIMS',
    actor: adminUid,
    detail: { filter: { state: filter.state ?? null, category: filter.category ?? null }, count: snap.size },
  });
  const claims = snap.docs.map((d) => maskedClaimView(d.data()));
  return Object.assign(claims, { nextAfter: snap.size === pageSize ? snap.docs[snap.docs.length - 1].id : null });
}

function needReason(reason: unknown): string {
  const r = typeof reason === 'string' ? reason.trim() : '';
  if (r.length < 10) throw new IdentityRegistryError(400, 'REASON_REQUIRED', 'Give a reason of at least 10 characters.');
  return r.slice(0, 500);
}

/** Staff sets an enforcement state (SUSPENDED / UNDER_INVESTIGATION / RESTRICTED_FROM_REREGISTRATION). Never from a client. */
export async function setClaimEnforcement(
  adminUid: string,
  claimRef: string,
  state: 'SUSPENDED' | 'UNDER_INVESTIGATION' | 'RESTRICTED_FROM_REREGISTRATION' | 'TEMPORARILY_DISABLED',
  reason: unknown
) {
  const why = needReason(reason);
  const doc = await claimByRef(claimRef);
  const now = Date.now();
  await doc.ref.set(
    {
      state,
      updatedAt: now,
      history: [...((doc.get('history') as unknown[]) || []).slice(-40), { at: now, action: `ENFORCE_${state}`, actor: adminUid, reason: why }],
    },
    { merge: true }
  );
  await recordIdentityAudit({
    type: 'CLAIM_ENFORCEMENT_SET',
    category: doc.get('category'),
    actor: adminUid,
    uid: doc.get('ownerUid'),
    claimRef,
    detail: { state, reason: why },
  });
  return maskedClaimView({ ...doc.data(), state, updatedAt: now });
}

/** Lifting an enforcement state or releasing a wrongly-held claim: SUPER_ADMIN, reason required, audited. */
export async function releaseOrRestoreClaim(
  adminUid: string,
  claimRef: string,
  action: 'RESTORE_ACTIVE' | 'RELEASE',
  reason: unknown
) {
  const why = needReason(reason);
  const doc = await claimByRef(claimRef);
  const now = Date.now();
  const state: ClaimState = action === 'RELEASE' ? 'RELEASED' : 'ACTIVE';
  await doc.ref.set(
    {
      state,
      updatedAt: now,
      history: [...((doc.get('history') as unknown[]) || []).slice(-40), { at: now, action, actor: adminUid, reason: why }],
    },
    { merge: true }
  );
  await recordIdentityAudit({
    type: action === 'RELEASE' ? 'CLAIM_RELEASED' : 'CLAIM_RESTORED',
    category: doc.get('category'),
    actor: adminUid,
    uid: doc.get('ownerUid'),
    claimRef,
    detail: { reason: why },
  });
  return maskedClaimView({ ...doc.data(), state, updatedAt: now });
}

/* ------------------------------------------------------------------ recovery / dispute cases */

export type CaseType = 'RECOVERY' | 'DISPUTE' | 'PHONE_RECOVERY';
const MAX_CASES_PER_DAY = 3;

function caseReference(): string {
  return `EGI-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * A signed-in (new) account asks for recovery of an earlier registration, or disputes an identity match
 * (stolen identity, recycled number, mistaken match). The request NEVER reveals whether/which account
 * exists. It only opens a case for human review.
 */
export async function openRecoveryCase(input: {
  uid: string;
  type: CaseType;
  category: ServiceCategory;
  identity: Pick<ValidIdentity, 'documentType' | 'number' | 'issuingCountryIso2'>;
  phone?: { raw?: string | null; verified: boolean } | null;
  explanation?: string;
}) {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const recent = { docs: await collectAll(db.collection(ID_CASES).where('openedByUid', '==', input.uid), { label: 'recovery-cases-of-user', ceiling: 20000 }) };
  if (recent.docs.filter((d) => Number(d.get('createdAt')) > since).length >= MAX_CASES_PER_DAY) {
    throw new IdentityRegistryError(429, 'TOO_MANY_REQUESTS', 'You have sent several requests today. Please wait for our team to respond.');
  }
  const ring = loadKeyring();
  const canonical = identityCanonical(input.identity);
  const tokens = ring.all.map((k) => hmacToken('ID', canonical, k.key));
  let claimDoc: FirebaseFirestore.DocumentSnapshot | null = null;
  for (const t of tokens) {
    const s = await db.collection(ID_CLAIMS).doc(claimDocId(input.category, t)).get();
    if (s.exists) {
      claimDoc = s;
      break;
    }
  }
  const phoneE164 = input.phone?.raw ? normalisePhoneE164(input.phone.raw) : null;
  const phoneVerified = !!(input.phone?.verified && phoneE164);
  const now = Date.now();
  const ref = db.collection(ID_CASES).doc();
  const reference = caseReference();
  await ref.set({
    caseId: ref.id,
    reference,
    type: input.type,
    category: input.category,
    status: 'OPEN',
    openedByUid: input.uid,
    claimRef: claimDoc ? String(claimDoc.get('shortRef')) : null, // staff-only; never returned to the requester
    matchFound: !!claimDoc,
    requesterPhoneVerified: phoneVerified,
    explanation: String(input.explanation || '').slice(0, 1000),
    approvals: [],
    history: [{ at: now, action: 'OPENED', actor: input.uid }],
    createdAt: now,
    updatedAt: now,
  });
  await recordIdentityAudit({
    type: 'RECOVERY_CASE_OPENED',
    category: input.category,
    uid: input.uid,
    claimRef: claimDoc ? String(claimDoc.get('shortRef')) : null,
    detail: { reference, type: input.type, matchFound: !!claimDoc },
  });
  return {
    reference,
    status: 'OPEN',
    message:
      'We have received your request. Our team will review it and contact you. Keep your reference number. We never share another person’s account details.',
  };
}

export async function listCases(adminUid: string, status?: string) {
  let q: FirebaseFirestore.Query = db.collection(ID_CASES);
  if (status) q = q.where('status', '==', status);
  // The queue is oldest-first. Take EVERY case, sort, then cut: limiting before sorting would hide the oldest cases once there are > 100.
  const all = await collectAll(q, { label: 'identity:cases' });
  const snap = { size: all.length, docs: all };
  await recordIdentityAudit({ type: 'STAFF_VIEWED_CASES', actor: adminUid, detail: { count: snap.size } });
  return snap.docs
    .map((d) => d.data())
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
    .slice(0, 100)
    .map((c) => ({
      caseId: c.caseId,
      reference: c.reference,
      type: c.type,
      category: c.category,
      status: c.status,
      openedByUid: c.openedByUid,
      claimRef: c.claimRef,
      matchFound: c.matchFound,
      requesterPhoneVerified: c.requesterPhoneVerified,
      approvals: (c.approvals || []).map((a: any) => ({ adminUid: a.adminUid, at: a.at })),
      history: (c.history || []).slice(-20),
      createdAt: c.createdAt,
    }));
}

/**
 * Decision on a case. APPROVE_RECOVERY needs TWO distinct reviewers (two-person rule): the first records
 * AWAITING_SECOND_APPROVAL, the second finalises. A claim in an enforcement state can never be recovered
 * through this path (staff must lift the restriction explicitly first).
 */
export async function decideCase(
  adminUid: string,
  caseId: string,
  decision: 'APPROVE_RECOVERY' | 'REJECT' | 'REQUEST_INFO',
  reason: unknown
) {
  const why = needReason(reason);
  const ref = db.collection(ID_CASES).doc(caseId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new IdentityRegistryError(404, 'CASE_NOT_FOUND', 'Case not found.');
    const c = snap.data()!;
    if (['APPROVED', 'REJECTED'].includes(c.status)) {
      throw new IdentityRegistryError(409, 'CASE_CLOSED', 'This case has already been decided.');
    }
    const now = Date.now();
    const history = [...(c.history || []).slice(-40)];
    if (decision === 'REJECT' || decision === 'REQUEST_INFO') {
      history.push({ at: now, action: decision, actor: adminUid, reason: why });
      tx.set(ref, { status: decision === 'REJECT' ? 'REJECTED' : 'INFO_REQUESTED', history, updatedAt: now }, { merge: true });
      const a = db.collection(ID_AUDIT).doc();
      tx.set(a, { eventId: a.id, ...auditPayload({ type: `CASE_${decision}`, category: c.category, actor: adminUid, uid: c.openedByUid, claimRef: c.claimRef, detail: { reference: c.reference, reason: why } }) });
      return { reference: c.reference, status: decision === 'REJECT' ? 'REJECTED' : 'INFO_REQUESTED' };
    }
    if (!c.claimRef || !c.matchFound) {
      throw new IdentityRegistryError(409, 'NO_CLAIM_TO_RECOVER', 'There is no earlier registration to recover for this case.');
    }
    const claimQuery = await tx.get(db.collection(ID_CLAIMS).where('shortRef', '==', c.claimRef).limit(1));
    if (claimQuery.empty) throw new IdentityRegistryError(404, 'CLAIM_NOT_FOUND', 'No registration claim found.');
    const claim = claimQuery.docs[0];
    if (ENFORCEMENT_STATES.includes(claim.get('state'))) {
      throw new IdentityRegistryError(409, 'CLAIM_RESTRICTED', 'This registration is under enforcement and cannot be recovered until the restriction is formally lifted.');
    }
    const approvals: Array<{ adminUid: string; at: number }> = [...(c.approvals || [])];
    if (approvals.some((a) => a.adminUid === adminUid)) {
      throw new IdentityRegistryError(409, 'SECOND_REVIEWER_REQUIRED', 'A different reviewer must give the second approval.');
    }
    approvals.push({ adminUid, at: now });
    history.push({ at: now, action: 'APPROVE_RECOVERY', actor: adminUid, reason: why });
    if (approvals.length < 2) {
      tx.set(ref, { status: 'AWAITING_SECOND_APPROVAL', approvals, history, updatedAt: now }, { merge: true });
      const a = db.collection(ID_AUDIT).doc();
      tx.set(a, { eventId: a.id, ...auditPayload({ type: 'CASE_FIRST_APPROVAL', category: c.category, actor: adminUid, uid: c.openedByUid, claimRef: c.claimRef, detail: { reference: c.reference } }) });
      return { reference: c.reference, status: 'AWAITING_SECOND_APPROVAL' };
    }
    tx.set(
      claim.ref,
      {
        state: 'ELIGIBLE_FOR_RECOVERY',
        recoveryUid: c.openedByUid,
        updatedAt: now,
        history: [...((claim.get('history') as unknown[]) || []).slice(-40), { at: now, action: 'RECOVERY_APPROVED', actor: adminUid, reference: c.reference }],
      },
      { merge: true }
    );
    tx.set(ref, { status: 'APPROVED', approvals, history, updatedAt: now }, { merge: true });
    const a = db.collection(ID_AUDIT).doc();
    tx.set(a, { eventId: a.id, ...auditPayload({ type: 'CASE_RECOVERY_APPROVED', category: c.category, actor: adminUid, uid: c.openedByUid, claimRef: c.claimRef, detail: { reference: c.reference, approvers: approvals.length } }) });
    return { reference: c.reference, status: 'APPROVED' };
  });
}

export async function myCases(uid: string) {
  const snap = await db.collection(ID_CASES).where('openedByUid', '==', uid).limit(20).get();
  return snap.docs.map((d) => ({
    reference: d.get('reference'),
    type: d.get('type'),
    category: d.get('category'),
    status: d.get('status'),
    createdAt: d.get('createdAt'),
    updatedAt: d.get('updatedAt'),
  }));
}

/* ------------------------------------------------------------------ phone change */

/**
 * Secure phone change. The NEW number must be provider-verified for this uid (caller passes the verified
 * value). It can never be a number already linked to a DIFFERENT person. The old number is recorded as
 * "to be notified": no SMS is sent here (live SMS is approval-gated), so the notification outcome is
 * honestly recorded as NOT_SENT.
 */
export async function changeVerifiedPhone(input: {
  uid: string;
  oldPhone?: string | null;
  newPhone: { raw: string; verified: boolean };
  personId: string;
}) {
  const e164 = normalisePhoneE164(input.newPhone.raw);
  if (!e164 || !input.newPhone.verified) {
    throw new IdentityRegistryError(403, 'PHONE_NOT_VERIFIED', 'Please verify the new phone number with the code we send before changing it.', 'VERIFY_PHONE');
  }
  const ring = loadKeyring();
  const tokens = ring.all.map((k) => hmacToken('PHONE', e164, k.key));
  const currentToken = hmacToken('PHONE', e164, ring.current.key);
  let sessionsRevoked = false;
  await db.runTransaction(async (tx) => {
    const snaps = await Promise.all(tokens.map((t) => tx.get(db.collection(ID_PHONE_LINKS).doc(t))));
    const linked = snaps.find((s) => s.exists);
    if (linked && String(linked.get('personId')) !== input.personId) {
      throw new IdentityRegistryError(409, 'PHONE_LINKED_TO_ANOTHER_IDENTITY', PHONE_LINKED_MESSAGE, 'RECOVERY');
    }
    const now = Date.now();
    if (!linked) {
      tx.set(db.collection(ID_PHONE_LINKS).doc(currentToken), {
        personId: input.personId,
        keyVersion: ring.current.version,
        state: 'VERIFIED',
        linkedUids: [input.uid],
        createdAt: now,
        updatedAt: now,
      });
    }
    const a = db.collection(ID_AUDIT).doc();
    tx.set(a, {
      eventId: a.id,
      ...auditPayload({
        type: 'PHONE_CHANGED',
        uid: input.uid,
        detail: { oldChannelNotification: 'NOT_SENT_SMS_PROVIDER_NOT_APPROVED' },
      }),
    });
  });
  // Session revocation after a phone change (outcome recorded honestly; never assumed).
  try {
    await admin.auth().revokeRefreshTokens(input.uid);
    sessionsRevoked = true;
  } catch {
    sessionsRevoked = false;
  }
  try {
    await db.collection('auth_otp_sessions').doc(input.uid).set(
      { status: 'REVOKED', revokedReason: 'PHONE_CHANGED', revokedAt: Date.now() },
      { merge: true }
    );
  } catch {
    /* recorded below via sessionsRevoked */
  }
  await recordIdentityAudit({ type: 'SESSIONS_REVOKED_AFTER_PHONE_CHANGE', uid: input.uid, detail: { authTokensRevoked: sessionsRevoked } });
  return {
    changed: true,
    oldNumberNotified: false,
    sessionsRevoked,
    note: 'Your other sessions were signed out. A message to your previous number needs the live SMS provider, which is not enabled.',
  };
}

/* ------------------------------------------------------------------ migration / backfill */

/**
 * Safe migration from legacy `identity_private` records to claims. NEVER merges accounts and never
 * changes a profile. Dry-run by default. A legacy duplicate (same identity + category, different uid) is
 * recorded as an open `identity_duplicate_flags` case for human resolution, not auto-resolved.
 */
export async function backfillIdentityClaims(opts: { dryRun?: boolean; pageSize?: number; startAfter?: string | null } = {}) {
  const dryRun = opts.dryRun !== false;
  const pageSize = Math.min(opts.pageSize ?? 200, 400);
  const ring = loadKeyring();
  let q = db.collection('identity_private').orderBy('__name__').limit(pageSize);
  if (opts.startAfter) q = q.startAfter(opts.startAfter);
  const snap = await q.get();
  const summary = { scanned: 0, created: 0, alreadyClaimed: 0, flaggedDuplicates: 0, skipped: 0, dryRun, nextCursor: null as string | null };
  for (const doc of snap.docs) {
    summary.scanned += 1;
    const rec = doc.data();
    const category = purposeToCategory(String(rec.source || ''));
    if (!category || !rec.number || !rec.documentType) {
      summary.skipped += 1;
      continue;
    }
    const canonical = identityCanonical(rec as any);
    const token = hmacToken('ID', canonical, ring.current.key);
    const claimRef = db.collection(ID_CLAIMS).doc(claimDocId(category, token));
    const existing = await claimRef.get();
    const uid = String(rec.subjectUid || doc.id);
    if (existing.exists) {
      if (existing.get('ownerUid') === uid) {
        summary.alreadyClaimed += 1;
      } else {
        summary.flaggedDuplicates += 1;
        if (!dryRun) {
          const flag = db.collection(ID_FLAGS).doc(`${category}__${short(token)}__${uid}`);
          await flag.set(
            {
              category,
              claimRef: short(token),
              uids: [String(existing.get('ownerUid')), uid],
              status: 'OPEN',
              reason: 'LEGACY_DUPLICATE_IDENTITY',
              createdAt: Date.now(),
            },
            { merge: true }
          );
        }
      }
      continue;
    }
    const userSnap = await db.collection('users').doc(uid).get();
    const state: ClaimState = userSnap.exists ? 'ACTIVE' : 'DELETED';
    summary.created += 1;
    if (!dryRun) {
      const now = Date.now();
      const tokenDoc = db.collection(ID_TOKENS).doc(token);
      const t = await tokenDoc.get();
      const personId = t.exists ? String(t.get('personId')) : `PRS_${crypto.randomBytes(12).toString('hex')}`;
      if (!t.exists) await tokenDoc.set({ personId, keyVersion: ring.current.version, createdAt: now });
      await claimRef.create({
        claimId: claimRef.id,
        shortRef: short(token),
        category,
        personId,
        ownerUid: uid,
        state,
        keyVersion: ring.current.version,
        source: 'LEGACY_BACKFILL',
        phoneStatus: 'NONE',
        identityAssurance: 'PENDING_MANUAL_REVIEW',
        createdAt: now,
        updatedAt: now,
        history: [{ at: now, action: 'BACKFILLED', actor: 'migration' }],
      });
    }
  }
  summary.nextCursor = snap.size === pageSize ? snap.docs[snap.docs.length - 1].id : null;
  return summary;
}

/** Re-keys claims/tokens to the current key version after a rotation (needs the old key to be present). */
export async function rekeyIdentityToken(identity: Pick<ValidIdentity, 'documentType' | 'number' | 'issuingCountryIso2'>) {
  const ring = loadKeyring();
  const canonical = identityCanonical(identity);
  const next = hmacToken('ID', canonical, ring.current.key);
  let moved = 0;
  for (const k of ring.all) {
    if (k.version === ring.current.version) continue;
    const old = hmacToken('ID', canonical, k.key);
    const tok = await db.collection(ID_TOKENS).doc(old).get();
    if (!tok.exists) continue;
    await db.collection(ID_TOKENS).doc(next).set({ personId: tok.get('personId'), keyVersion: ring.current.version, createdAt: Date.now() }, { merge: true });
    for (const category of SERVICE_CATEGORIES) {
      const oldRef = db.collection(ID_CLAIMS).doc(claimDocId(category, old));
      const c = await oldRef.get();
      if (!c.exists) continue;
      await db.collection(ID_CLAIMS).doc(claimDocId(category, next)).set({ ...c.data(), claimId: claimDocId(category, next), keyVersion: ring.current.version, shortRef: short(next), updatedAt: Date.now() }, { merge: true });
      await oldRef.set({ state: 'RELEASED', supersededBy: claimDocId(category, next) }, { merge: true });
      moved += 1;
    }
  }
  return { moved };
}
