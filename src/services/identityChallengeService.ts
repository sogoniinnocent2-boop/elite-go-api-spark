/**
 * M26 — Identity Shield selfie challenges (runtime liveness while online).
 *
 * Honest comparator: when no biometric/liveness provider is configured, submissions
 * are stored for human review (REVIEW_REQUIRED) — never invent provider success.
 * Optional EMULATOR_PILOT auto-pass only when IDENTITY_CHALLENGE_AUTO_PASS=true
 * and evidence.autoPassMode is recorded explicitly.
 *
 * Restrictions when overdue: block go-online / accept new trips.
 * NEVER cancel active trips.
 */

import { createHash } from 'crypto';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { logAdminAction } from '../audit/auditLogger';
import { resolveEliteEnv } from '../platform/eliteEnvironment';
import type { EligibilityReason } from './driverOnlineEligibility';

export const IDENTITY_CHALLENGES = 'identity_challenges';
export const IDENTITY_CHALLENGE_APPEALS = 'identity_challenge_appeals';

export type IdentityChallengeStatus =
  | 'VERIFIED'
  | 'PENDING'
  | 'RETRY_REQUIRED'
  | 'REVIEW_REQUIRED'
  | 'FAILED';

export type IdentityChallengeTrigger =
  | 'RANDOM_ONLINE'
  | 'DEVICE_CHANGE'
  | 'SUSPICIOUS_ACTIVITY'
  | 'INTERVAL'
  | 'PRE_TRIP'
  | 'REPEATED_FAILURES';

export interface IdentityChallengeConfig {
  /** Max age before a pending challenge becomes overdue (default 15 min). */
  dueWithinMs: number;
  /** Minimum gap between completed challenges before INTERVAL/RANDOM may re-issue. */
  intervalMs: number;
  /** Soft window after dueAt before hard block (same as dueWithin for now). */
  overdueGraceMs: number;
  /** Allow optional pre-trip challenge issuance (still never interrupts ACTIVE trip). */
  preTripEnabled: boolean;
}

export const DEFAULT_IDENTITY_CHALLENGE_CONFIG: IdentityChallengeConfig = {
  dueWithinMs: 15 * 60_000,
  intervalMs: 24 * 60 * 60_000,
  overdueGraceMs: 0,
  preTripEnabled: false,
};

export interface IdentityChallengeRecord {
  challengeId: string;
  driverUid: string;
  status: IdentityChallengeStatus;
  trigger: IdentityChallengeTrigger;
  createdAt: number;
  updatedAt: number;
  dueAt: number;
  completedAt: number | null;
  registrationSelfiePath: string | null;
  /** Storage path of submitted selfie — never logged as raw image bytes. */
  submittedSelfiePath: string | null;
  captureSource: string | null;
  deviceFingerprint: string | null;
  evidence: Record<string, unknown>;
  reviewerUid: string | null;
  reviewerDecision: string | null;
  decisionReason: string | null;
  failureCount: number;
  activeTripAtIssue: boolean;
}

const OPEN_STATUSES: IdentityChallengeStatus[] = ['PENDING', 'RETRY_REQUIRED', 'REVIEW_REQUIRED'];
const BLOCKING_STATUSES: IdentityChallengeStatus[] = ['PENDING', 'RETRY_REQUIRED', 'REVIEW_REQUIRED', 'FAILED'];

const ACTIVE_TRIP_STATUSES = ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'] as const;

export function getIdentityChallengeConfig(
  overrides?: Partial<IdentityChallengeConfig>
): IdentityChallengeConfig {
  return { ...DEFAULT_IDENTITY_CHALLENGE_CONFIG, ...(overrides || {}) };
}

function hashPathRef(path: string | null | undefined): string | null {
  if (!path) return null;
  return createHash('sha256').update(String(path)).digest('hex').slice(0, 16);
}

/**
 * Pure — open/failed Identity Shield challenges block go-online and new accepts.
 * M18: PENDING / RETRY_REQUIRED are hard blocks (not soft notices). Active trips are
 * never cancelled by this gate; only new matching / Online / Accept are blocked.
 */
export function identityChallengeBlocksOnline(
  challenge: Pick<IdentityChallengeRecord, 'status' | 'dueAt'> | null | undefined,
  nowMs = Date.now(),
  config: IdentityChallengeConfig = DEFAULT_IDENTITY_CHALLENGE_CONFIG
): EligibilityReason | null {
  if (!challenge) return null;
  const status = challenge.status;
  if (!BLOCKING_STATUSES.includes(status)) return null;

  if (status === 'FAILED') {
    return {
      requirement: 'IDENTITY',
      code: 'IDENTITY_CHALLENGE_FAILED',
      status: 'FAILED',
      message: 'Identity Shield selfie verification failed. Complete a new challenge or appeal for review.',
    };
  }

  if (status === 'REVIEW_REQUIRED') {
    return {
      requirement: 'IDENTITY',
      code: 'IDENTITY_CHALLENGE_REVIEW_REQUIRED',
      status: 'REVIEW_REQUIRED',
      message: 'Your Identity Shield selfie is waiting for human review. You cannot go online until it is cleared.',
    };
  }

  const overdueAt = Number(challenge.dueAt || 0) + Number(config.overdueGraceMs || 0);
  const overdue = Number.isFinite(overdueAt) && overdueAt > 0 && nowMs >= overdueAt;

  if (status === 'RETRY_REQUIRED') {
    return {
      requirement: 'IDENTITY',
      code: overdue ? 'IDENTITY_CHALLENGE_OVERDUE' : 'IDENTITY_CHALLENGE_RETRY_REQUIRED',
      status: 'RETRY_REQUIRED',
      message: overdue
        ? 'Identity Shield selfie challenge is overdue. Complete verification before going online or accepting trips.'
        : 'Identity Shield requires a new selfie. Complete verification before going online or accepting trips.',
    };
  }

  // PENDING — hard block for new work (M18). Overdue keeps dedicated code for ops clarity.
  return {
    requirement: 'IDENTITY',
    code: overdue ? 'IDENTITY_CHALLENGE_OVERDUE' : 'IDENTITY_CHALLENGE_PENDING',
    status: 'PENDING',
    message: overdue
      ? 'Identity Shield selfie challenge is overdue. Complete verification before going online or accepting trips.'
      : 'Identity verification is still pending. You cannot receive or accept new ride requests until Identity Shield is completed.',
  };
}

/**
 * Restriction policy when a challenge is overdue.
 * Active trips are never cancelled; go-online / new accepts are blocked.
 */
export function restrictionForOverdueChallenge(hasActiveTrip: boolean): {
  blockGoOnline: boolean;
  blockAcceptNewTrips: boolean;
  cancelActiveTrip: false;
  forceOfflineMatching: boolean;
  note: string;
} {
  return {
    blockGoOnline: true,
    blockAcceptNewTrips: true,
    cancelActiveTrip: false,
    // Matching can go offline; the active trip itself must remain untouched.
    forceOfflineMatching: true,
    note: hasActiveTrip
      ? 'Overdue Identity Shield challenge blocks new work; active trip continues until completion.'
      : 'Overdue Identity Shield challenge blocks go-online and accepting new trips.',
  };
}

/** Pure duplicate / re-issue gate. */
export function shouldIssueNewChallenge(params: {
  openChallenge: Pick<IdentityChallengeRecord, 'status' | 'challengeId'> | null;
  lastVerifiedAt: number | null;
  trigger: IdentityChallengeTrigger;
  nowMs?: number;
  config?: IdentityChallengeConfig;
  hasActiveTrip?: boolean;
}): { issue: boolean; reason: string } {
  const now = params.nowMs ?? Date.now();
  const config = params.config ?? DEFAULT_IDENTITY_CHALLENGE_CONFIG;

  if (params.openChallenge && OPEN_STATUSES.includes(params.openChallenge.status)) {
    return {
      issue: false,
      reason: `Duplicate prevented — open challenge ${params.openChallenge.challengeId} (${params.openChallenge.status}).`,
    };
  }

  if (params.trigger === 'PRE_TRIP') {
    if (!config.preTripEnabled) {
      return { issue: false, reason: 'Pre-trip challenges disabled by config.' };
    }
    if (params.hasActiveTrip) {
      return {
        issue: false,
        reason: 'Pre-trip challenge deferred — driver already has an active trip (never interrupt).',
      };
    }
  }

  if (params.trigger === 'INTERVAL' || params.trigger === 'RANDOM_ONLINE') {
    if (params.lastVerifiedAt != null && now - params.lastVerifiedAt < config.intervalMs) {
      return {
        issue: false,
        reason: `Interval not elapsed since last verified challenge (${config.intervalMs}ms).`,
      };
    }
  }

  return { issue: true, reason: 'Eligible to issue.' };
}

export function applyReviewDecision(params: {
  current: Pick<IdentityChallengeRecord, 'status'>;
  decision: 'VERIFIED' | 'FAILED' | 'RETRY_REQUIRED' | 'REVIEW_REQUIRED';
  reason: string;
  reviewerUid: string;
  nowMs?: number;
}): {
  status: IdentityChallengeStatus;
  reviewerUid: string;
  reviewerDecision: string;
  decisionReason: string;
  completedAt: number | null;
  updatedAt: number;
} {
  const why = params.reason.trim();
  if (why.length < 5) {
    throw Object.assign(new Error('A decision reason of at least 5 characters is required.'), {
      status: 400,
      code: 'REASON_REQUIRED',
    });
  }
  const now = params.nowMs ?? Date.now();
  const terminal = params.decision === 'VERIFIED' || params.decision === 'FAILED';
  return {
    status: params.decision,
    reviewerUid: params.reviewerUid,
    reviewerDecision: params.decision,
    decisionReason: why.slice(0, 1000),
    completedAt: terminal ? now : null,
    updatedAt: now,
  };
}

function livenessProviderConfigured(): boolean {
  return Boolean(
    process.env.IDENTITY_LIVENESS_PROVIDER_KEY ||
      process.env.FACE_MATCH_PROVIDER_KEY ||
      process.env.LIVENESS_API_KEY
  );
}

function emulatorAutoPassEnabled(): boolean {
  try {
    if (resolveEliteEnv() !== 'EMULATOR_PILOT') return false;
  } catch {
    return false;
  }
  return process.env.IDENTITY_CHALLENGE_AUTO_PASS === 'true';
}

/** Honest stub comparator — never invents biometric success outside explicit pilot flag. */
export function compareSelfieStub(params: {
  registrationSelfiePath: string | null;
  submittedSelfiePath: string;
  captureSource?: string | null;
}): {
  status: IdentityChallengeStatus;
  evidence: Record<string, unknown>;
} {
  const source = String(params.captureSource || '').toUpperCase();
  if (source === 'GALLERY' || source === 'PICKER' || source === 'FILE') {
    return {
      status: 'RETRY_REQUIRED',
      evidence: {
        comparator: 'STUB',
        rejectedReason: 'GALLERY_CAPTURE_REJECTED',
        notice: 'Fresh camera selfie required. Gallery uploads are rejected.',
        registrationSelfieRef: hashPathRef(params.registrationSelfiePath),
        submittedSelfieRef: hashPathRef(params.submittedSelfiePath),
      },
    };
  }

  if (!params.registrationSelfiePath) {
    return {
      status: 'REVIEW_REQUIRED',
      evidence: {
        comparator: 'STUB',
        provider: 'UNAVAILABLE',
        notice: 'No registration selfie on file — queued for human review.',
        submittedSelfieRef: hashPathRef(params.submittedSelfiePath),
      },
    };
  }

  if (livenessProviderConfigured()) {
    // Async provider call is handled in submitIdentityChallengeSelfie via compareLivenessWithProvider.
    // Sync stub path remains REVIEW_REQUIRED unless LIVE_LIVENESS webhook is used there.
    return {
      status: 'REVIEW_REQUIRED',
      evidence: {
        comparator: 'PROVIDER_PENDING_ASYNC',
        provider: 'REVIEW_REQUIRED',
        notice:
          'Liveness credentials detected. Live match runs only when LIVE_LIVENESS=1 and webhook URL are set; otherwise human review.',
        registrationSelfieRef: hashPathRef(params.registrationSelfiePath),
        submittedSelfieRef: hashPathRef(params.submittedSelfiePath),
      },
    };
  }

  if (emulatorAutoPassEnabled()) {
    return {
      status: 'VERIFIED',
      evidence: {
        comparator: 'STUB',
        autoPassMode: 'EMULATOR_PILOT',
        notice: 'EMULATOR_PILOT auto-pass enabled via IDENTITY_CHALLENGE_AUTO_PASS=true. Not production evidence.',
        registrationSelfieRef: hashPathRef(params.registrationSelfiePath),
        submittedSelfieRef: hashPathRef(params.submittedSelfiePath),
      },
    };
  }

  return {
    status: 'REVIEW_REQUIRED',
    evidence: {
      comparator: 'STUB',
      provider: 'UNAVAILABLE',
      notice: 'No biometric/liveness provider configured — selfie stored for human review.',
      registrationSelfieRef: hashPathRef(params.registrationSelfiePath),
      submittedSelfieRef: hashPathRef(params.submittedSelfiePath),
    },
  };
}

export async function driverHasActiveTrip(driverUid: string): Promise<boolean> {
  const snap = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', 'in', [...ACTIVE_TRIP_STATUSES])
    .limit(1)
    .get()
    .catch(async () => {
      // Fallback without composite index: scan recent driver trips.
      const recent = { docs: await collectAll(db.collection('trips').where('driverUid', '==', driverUid), { label: 'active-trip-fallback', ceiling: 50_000 }) };
      return {
        empty: !recent.docs.some((d) =>
          ACTIVE_TRIP_STATUSES.includes(String(d.data().status || '') as (typeof ACTIVE_TRIP_STATUSES)[number])
        ),
        docs: recent.docs.filter((d) =>
          ACTIVE_TRIP_STATUSES.includes(String(d.data().status || '') as (typeof ACTIVE_TRIP_STATUSES)[number])
        ),
      } as FirebaseFirestore.QuerySnapshot;
    });
  return !snap.empty;
}

async function loadOpenChallenge(driverUid: string): Promise<IdentityChallengeRecord | null> {
  const snap = await db
    .collection(IDENTITY_CHALLENGES)
    .where('driverUid', '==', driverUid)
    .where('status', 'in', OPEN_STATUSES)
    .limit(5)
    .get()
    .catch(async () => {
      const all = { docs: await collectAll(db.collection(IDENTITY_CHALLENGES).where('driverUid', '==', driverUid), { label: 'open-challenge-fallback', ceiling: 20_000 }) };
      const open = all.docs
        .map((d) => ({ ...(d.data() as IdentityChallengeRecord), challengeId: d.id }))
        .filter((c) => OPEN_STATUSES.includes(c.status))
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      return { empty: open.length === 0, docs: open.map((c) => ({ id: c.challengeId, data: () => c })) } as any;
    });

  if (snap.empty) return null;
  const docs = snap.docs
    .map((d: any) => {
      const data = typeof d.data === 'function' ? d.data() : d.data;
      return { ...(data as IdentityChallengeRecord), challengeId: d.id || data.challengeId };
    })
    .sort((a: IdentityChallengeRecord, b: IdentityChallengeRecord) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return docs[0] || null;
}

async function loadLatestVerifiedAt(driverUid: string): Promise<number | null> {
  // Every VERIFIED challenge of the driver, then the newest completedAt — the old limit(10) with no ordering could
  // return ten OLD verifications and miss the latest, wrongly making a recently verified driver look due for re-check.
  const snap = {
    docs: await collectAll(
      db.collection(IDENTITY_CHALLENGES).where('driverUid', '==', driverUid).where('status', '==', 'VERIFIED'),
      { label: 'latest-verified-challenges', ceiling: 20_000 }
    ),
  };
  let latest: number | null = null;
  for (const d of snap.docs) {
    const row = d.data() as IdentityChallengeRecord;
    if (String(row.status) !== 'VERIFIED') continue;
    const t = Number(row.completedAt || row.updatedAt || 0);
    if (!latest || t > latest) latest = t;
  }
  return latest;
}

/**
 * The challenge that currently governs this driver: their MOST RECENT challenge, if it is still blocking
 * (PENDING / RETRY_REQUIRED / REVIEW_REQUIRED / FAILED). A FAILED challenge is not "open" for re-issue purposes,
 * but it MUST keep blocking go-online until a newer challenge is VERIFIED — a failure never silently clears.
 */
async function loadBlockingChallenge(driverUid: string): Promise<IdentityChallengeRecord | null> {
  const snap = { docs: await collectAll(db.collection(IDENTITY_CHALLENGES).where('driverUid', '==', driverUid), { label: 'identity-challenges-of-driver', ceiling: 20000 }) };
  if (snap.docs.length === 0) return null;
  const latest = snap.docs
    .map((d) => ({ ...(d.data() as IdentityChallengeRecord), challengeId: d.id }))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
  return latest && BLOCKING_STATUSES.includes(latest.status) ? latest : null;
}

export async function getDriverIdentityChallengeState(driverUid: string, nowMs = Date.now()) {
  const open = await loadBlockingChallenge(driverUid);
  const hasActiveTrip = await driverHasActiveTrip(driverUid);
  const blockReason = identityChallengeBlocksOnline(open, nowMs);
  const restriction = blockReason ? restrictionForOverdueChallenge(hasActiveTrip) : null;
  return {
    challenge: open,
    hasActiveTrip,
    blockReason,
    restriction,
    cancelActiveTrip: false as const,
  };
}

export async function maybeIssueIdentityChallenge(params: {
  driverUid: string;
  trigger: IdentityChallengeTrigger;
  deviceFingerprint?: string | null;
  config?: Partial<IdentityChallengeConfig>;
  nowMs?: number;
}): Promise<{ issued: boolean; challenge: IdentityChallengeRecord | null; reason: string }> {
  const now = params.nowMs ?? Date.now();
  const config = getIdentityChallengeConfig(params.config);
  const open = await loadOpenChallenge(params.driverUid);
  const lastVerifiedAt = await loadLatestVerifiedAt(params.driverUid);
  const hasActiveTrip = await driverHasActiveTrip(params.driverUid);

  const gate = shouldIssueNewChallenge({
    openChallenge: open,
    lastVerifiedAt,
    trigger: params.trigger,
    nowMs: now,
    config,
    hasActiveTrip,
  });

  if (!gate.issue) {
    return { issued: false, challenge: open, reason: gate.reason };
  }

  // Avoid interrupting ACTIVE trips for random/interval prompts — defer issuance.
  if (
    hasActiveTrip &&
    (params.trigger === 'RANDOM_ONLINE' || params.trigger === 'INTERVAL' || params.trigger === 'PRE_TRIP')
  ) {
    return {
      issued: false,
      challenge: open,
      reason: 'Deferred — driver has an active trip (Identity Shield never interrupts ACTIVE trips).',
    };
  }

  const userSnap = await db.collection('users').doc(params.driverUid).get();
  const user = userSnap.data() || {};
  const registrationSelfiePath = String(user.selfiePath || '').trim() || null;

  const ref = db.collection(IDENTITY_CHALLENGES).doc();
  const row: IdentityChallengeRecord = {
    challengeId: ref.id,
    driverUid: params.driverUid,
    status: 'PENDING',
    trigger: params.trigger,
    createdAt: now,
    updatedAt: now,
    dueAt: now + config.dueWithinMs,
    completedAt: null,
    registrationSelfiePath,
    submittedSelfiePath: null,
    captureSource: null,
    deviceFingerprint: params.deviceFingerprint ? String(params.deviceFingerprint).slice(0, 128) : null,
    evidence: {
      issuedWithActiveTrip: hasActiveTrip,
      registrationSelfieRef: hashPathRef(registrationSelfiePath),
    },
    reviewerUid: null,
    reviewerDecision: null,
    decisionReason: null,
    failureCount: 0,
    activeTripAtIssue: hasActiveTrip,
  };
  await ref.set(row);

  // M18/FINAL — issuing PENDING immediately ends new-work dispatch eligibility.
  // Active trips continue via trip docs; isOnline/matching pin must not keep feeding offers.
  try {
    const { FieldValue } = await import('firebase-admin/firestore');
    await db.collection('users').doc(params.driverUid).set(
      {
        isOnline: false,
        onlineBlockedAt: now,
        onlineBlockedReasons: ['IDENTITY_CHALLENGE_PENDING'],
        matchingLocation: FieldValue.delete(),
      },
      { merge: true }
    );
  } catch {
    /* best-effort force offline — challenge doc remains authoritative */
  }

  // Audit without biometric image payloads.
  console.info('[IdentityShield] challenge_issued', {
    challengeId: row.challengeId,
    driverUid: params.driverUid,
    trigger: params.trigger,
    registrationSelfieRef: hashPathRef(registrationSelfiePath),
  });

  return { issued: true, challenge: row, reason: 'Issued.' };
}

export async function submitIdentityChallengeSelfie(params: {
  driverUid: string;
  challengeId: string;
  selfiePath: string;
  captureSource?: string | null;
  nowMs?: number;
}): Promise<IdentityChallengeRecord> {
  const path = String(params.selfiePath || '').trim();
  if (!path) {
    throw Object.assign(new Error('selfiePath is required.'), { status: 400, code: 'SELFIE_REQUIRED' });
  }
  const ref = db.collection(IDENTITY_CHALLENGES).doc(params.challengeId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Challenge not found.'), { status: 404, code: 'NOT_FOUND' });
  }
  const prev = snap.data() as IdentityChallengeRecord;
  if (prev.driverUid !== params.driverUid) {
    throw Object.assign(new Error('Challenge does not belong to this driver.'), {
      status: 403,
      code: 'FORBIDDEN',
    });
  }
  if (!OPEN_STATUSES.includes(prev.status) && prev.status !== 'FAILED') {
    throw Object.assign(new Error(`Challenge is not open for submission (status=${prev.status}).`), {
      status: 409,
      code: 'NOT_OPEN',
    });
  }
  // Already with a human reviewer: re-submitting would only re-roll the comparison. The driver can appeal instead.
  if (prev.status === 'REVIEW_REQUIRED') {
    throw Object.assign(new Error('This selfie is already waiting for human review. You can add an appeal message instead.'), {
      status: 409,
      code: 'IN_REVIEW',
    });
  }

  // The selfie must be an upload into THIS driver's own Identity Shield folder (matches storage.rules). Anything
  // else could be another person's photo, the registration selfie, or a path traversal.
  if (!/^identity_shield\/[^/]+\/[A-Za-z0-9._-]+$/.test(path) || path.split('/')[1] !== params.driverUid || path.includes('..')) {
    throw Object.assign(new Error('The selfie must be a fresh photo taken in the app for your own account.'), {
      status: 400,
      code: 'SELFIE_PATH_INVALID',
    });
  }
  // Replay protection: a photo that was already used for any of this driver's challenges can never be reused.
  const reused = await db
    .collection(IDENTITY_CHALLENGES)
    .where('driverUid', '==', params.driverUid)
    .where('submittedSelfiePath', '==', path)
    .limit(1)
    .get();
  if (!reused.empty) {
    throw Object.assign(new Error('That photo was already used. Take a new selfie with the camera.'), {
      status: 409,
      code: 'SELFIE_REPLAY',
    });
  }

  let comparison = compareSelfieStub({
    registrationSelfiePath: prev.registrationSelfiePath,
    submittedSelfiePath: path,
    captureSource: params.captureSource,
  });

  // Live provider path — never invent VERIFIED when webhook is unavailable.
  if (
    comparison.status === 'REVIEW_REQUIRED' &&
    prev.registrationSelfiePath &&
    livenessProviderConfigured()
  ) {
    const { compareLivenessWithProvider, toIdentityChallengeStatus } = await import('./livenessProvider');
    const live = await compareLivenessWithProvider({
      registrationSelfiePath: prev.registrationSelfiePath,
      submittedSelfiePath: path,
      driverUid: params.driverUid,
      challengeId: params.challengeId,
    });
    comparison = {
      status: toIdentityChallengeStatus(live.decision) as IdentityChallengeStatus,
      evidence: {
        ...comparison.evidence,
        ...live.evidence,
        comparator: 'LIVENESS_PROVIDER',
        provider: live.provider,
        providerDecision: live.decision,
        providerConfirmation: live.providerConfirmation,
        score: live.score,
      },
    };
  }

  const now = params.nowMs ?? Date.now();
  const nextFailure =
    comparison.status === 'RETRY_REQUIRED' || comparison.status === 'FAILED'
      ? Number(prev.failureCount || 0) + 1
      : Number(prev.failureCount || 0);

  // Repeated rejected attempts go to a human instead of looping forever (the challenge itself is already open,
  // so issuing "another" one would be a no-op).
  const escalate = nextFailure >= 3 && comparison.status === 'RETRY_REQUIRED';
  const update: Partial<IdentityChallengeRecord> = {
    status: escalate ? 'REVIEW_REQUIRED' : comparison.status,
    submittedSelfiePath: path,
    captureSource: params.captureSource ? String(params.captureSource).slice(0, 32) : null,
    evidence: {
      ...(prev.evidence || {}),
      ...comparison.evidence,
      ...(escalate ? { escalatedReason: 'REPEATED_FAILURES', escalatedAt: now } : {}),
      submittedAt: now,
    },
    failureCount: nextFailure,
    updatedAt: now,
    completedAt: comparison.status === 'VERIFIED' ? now : null,
  };

  await ref.set(update, { merge: true });

  console.info('[IdentityShield] challenge_submitted', {
    challengeId: params.challengeId,
    driverUid: params.driverUid,
    status: comparison.status,
    submittedSelfieRef: hashPathRef(path),
    // Never log raw image bytes or full storage URLs with tokens.
  });

  return { ...prev, ...update, challengeId: params.challengeId } as IdentityChallengeRecord;
}

export async function listIdentityChallenges(filters: {
  status?: string;
  driverUid?: string;
  limit?: number;
}) {
  const limit = Math.min(Math.max(filters.limit ?? 80, 1), 200);
  let query: FirebaseFirestore.Query = db.collection(IDENTITY_CHALLENGES);
  if (filters.driverUid) query = query.where('driverUid', '==', filters.driverUid);
  else if (filters.status) query = query.where('status', '==', filters.status);

  // Every matching challenge, newest first, then cut (was: any N rows, sorted afterwards, so the newest could be hidden).
  const snap = { docs: await collectAll(query, { label: 'admin-identity-challenges', ceiling: 50_000 }) };
  let items = snap.docs.map((d) => ({ id: d.id, ...(d.data() as IdentityChallengeRecord) }));
  if (filters.status && filters.driverUid) {
    items = items.filter((i) => String(i.status) === filters.status);
  }
  items.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const total = items.length;
  items = items.slice(0, limit);
  return { items, count: items.length, total, truncated: total > items.length };
}

export async function decideIdentityChallenge(params: {
  adminUid: string;
  challengeId: string;
  decision: 'VERIFIED' | 'FAILED' | 'RETRY_REQUIRED' | 'REVIEW_REQUIRED';
  reason: string;
}): Promise<{ success: true; challengeId: string; decision: string }> {
  const ref = db.collection(IDENTITY_CHALLENGES).doc(params.challengeId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Challenge not found.'), { status: 404, code: 'NOT_FOUND' });
  }
  const prev = snap.data() as IdentityChallengeRecord;
  // A human can only judge a selfie that exists: an empty challenge can never be marked VERIFIED.
  if (params.decision === 'VERIFIED' && !prev.submittedSelfiePath) {
    throw Object.assign(new Error('No selfie has been submitted for this challenge, so it cannot be verified.'), {
      status: 409,
      code: 'NO_SUBMISSION',
    });
  }
  const decision = applyReviewDecision({
    current: prev,
    decision: params.decision,
    reason: params.reason,
    reviewerUid: params.adminUid,
  });
  await ref.set(decision, { merge: true });
  await logAdminAction(
    params.adminUid,
    `IDENTITY_CHALLENGE_${params.decision}`,
    IDENTITY_CHALLENGES,
    params.challengeId,
    {
      reason: decision.decisionReason?.slice(0, 500),
      driverUid: prev.driverUid,
      previousStatus: prev.status,
      submittedSelfieRef: hashPathRef(prev.submittedSelfiePath),
    }
  );
  return { success: true, challengeId: params.challengeId, decision: params.decision };
}

/**
 * Apply a signature-verified provider callback.
 * PROVIDER_UNAVAILABLE / PENDING / EXPIRED never become VERIFIED.
 */
export async function applyLivenessProviderCallback(params: {
  challengeId: string;
  decision: IdentityChallengeStatus;
  providerDecision: string;
  providerConfirmation: string | null;
  score: number | null;
  callbackId: string;
}): Promise<{ success: boolean; challengeId: string; status: string; reason?: string }> {
  const allowed: IdentityChallengeStatus[] = [
    'VERIFIED',
    'FAILED',
    'RETRY_REQUIRED',
    'REVIEW_REQUIRED',
    'PENDING',
  ];
  if (!allowed.includes(params.decision)) {
    return {
      success: false,
      challengeId: params.challengeId,
      status: 'REJECTED_MAPPING',
      reason: 'Unsupported mapped status',
    };
  }
  const pd = String(params.providerDecision || '').toUpperCase();
  if (
    params.decision === 'VERIFIED' &&
    (pd.includes('UNAVAILABLE') || pd === 'EXPIRED' || pd === 'PENDING')
  ) {
    return {
      success: false,
      challengeId: params.challengeId,
      status: 'REJECTED_UNSAFE_MAPPING',
      reason: 'Unavailable/expired/pending provider outcomes cannot verify identity.',
    };
  }

  const ref = db.collection(IDENTITY_CHALLENGES).doc(params.challengeId);
  const snap = await ref.get();
  if (!snap.exists) {
    return { success: false, challengeId: params.challengeId, status: 'NOT_FOUND' };
  }
  const prev = snap.data() as IdentityChallengeRecord;
  if (prev.status === 'VERIFIED' || prev.status === 'FAILED') {
    return {
      success: true,
      challengeId: params.challengeId,
      status: prev.status,
      reason: 'Already terminal — callback ignored',
    };
  }

  const now = Date.now();
  await ref.set(
    {
      status: params.decision,
      updatedAt: now,
      decidedAt: params.decision === 'PENDING' ? null : now,
      decisionReason: `Provider callback ${params.providerDecision}`,
      reviewerUid: 'liveness-provider',
      evidence: {
        ...(prev.evidence || {}),
        comparator: 'LIVENESS_PROVIDER_WEBHOOK',
        providerDecision: params.providerDecision,
        providerConfirmation: params.providerConfirmation,
        score: params.score,
        callbackId: params.callbackId,
      },
    },
    { merge: true }
  );
  return { success: true, challengeId: params.challengeId, status: params.decision };
}

export async function createIdentityChallengeAppeal(params: {
  driverUid: string;
  challengeId?: string;
  message: string;
}) {
  const message = params.message.trim();
  if (message.length < 10) {
    throw Object.assign(new Error('Appeal message must be at least 10 characters.'), {
      status: 400,
      code: 'MESSAGE_REQUIRED',
    });
  }
  if (params.challengeId) {
    const target = await db.collection(IDENTITY_CHALLENGES).doc(params.challengeId).get();
    if (!target.exists) {
      throw Object.assign(new Error('Challenge not found.'), { status: 404, code: 'NOT_FOUND' });
    }
    if ((target.data() as IdentityChallengeRecord).driverUid !== params.driverUid) {
      throw Object.assign(new Error('Challenge does not belong to this driver.'), { status: 403, code: 'FORBIDDEN' });
    }
  }
  const ref = db.collection(IDENTITY_CHALLENGE_APPEALS).doc();
  const row = {
    appealId: ref.id,
    driverUid: params.driverUid,
    challengeId: params.challengeId || null,
    message: message.slice(0, 2000),
    status: 'OPEN',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    reviewerUid: null,
    resolution: null,
  };
  await ref.set(row);
  return row;
}

/**
 * Secure Admin evidence access for Identity Shield.
 * Returns hashed path refs + optional short-lived signed URLs.
 * Never returns raw bytes or permanent public URLs; never invents VERIFIED evidence.
 */
export async function getIdentityChallengeEvidenceForAdmin(params: {
  adminUid: string;
  challengeId: string;
  ttlSeconds?: number;
}): Promise<{
  challengeId: string;
  driverUid: string;
  status: IdentityChallengeStatus;
  trigger: IdentityChallengeTrigger;
  evidence: Record<string, unknown>;
  registrationSelfieRef: string | null;
  submittedSelfieRef: string | null;
  registrationSelfieUrl: string | null;
  submittedSelfieUrl: string | null;
  urlsExpireAtMs: number | null;
  notice: string;
}> {
  const snap = await db.collection(IDENTITY_CHALLENGES).doc(params.challengeId).get();
  if (!snap.exists) {
    throw Object.assign(new Error('Identity challenge not found.'), { status: 404 });
  }
  const row = { ...(snap.data() as IdentityChallengeRecord), challengeId: snap.id };
  const ttl = Math.min(900, Math.max(60, Math.floor(params.ttlSeconds ?? 300)));
  const expiresAt = Date.now() + ttl * 1000;

  const signPath = async (storagePath: string | null): Promise<string | null> => {
    if (!storagePath) return null;
    if (storagePath.startsWith('http://') || storagePath.startsWith('https://')) {
      // Never re-expose arbitrary remote URLs as signed Elite evidence.
      return null;
    }
    try {
      const admin = await import('firebase-admin');
      const projectId = process.env.FIREBASE_PROJECT_ID;
      if (!projectId) {
        return null;
      }
      let objectPath = storagePath;
      if (objectPath.startsWith('gs://')) {
        const withoutScheme = objectPath.slice('gs://'.length);
        const slash = withoutScheme.indexOf('/');
        objectPath = slash >= 0 ? withoutScheme.slice(slash + 1) : withoutScheme;
      }
      const bucketName =
        process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com`;
      const file = admin.storage().bucket(bucketName).file(objectPath);
      const [url] = await file.getSignedUrl({
        action: 'read',
        expires: expiresAt,
      });
      return url;
    } catch {
      return null;
    }
  };

  const registrationSelfieUrl = await signPath(row.registrationSelfiePath);
  const submittedSelfieUrl = await signPath(row.submittedSelfiePath);

  await logAdminAction(
    params.adminUid,
    'IDENTITY_CHALLENGE_EVIDENCE_ACCESS',
    IDENTITY_CHALLENGES,
    params.challengeId,
    {
      driverUid: row.driverUid,
      status: row.status,
      registrationSelfieRef: hashPathRef(row.registrationSelfiePath),
      submittedSelfieRef: hashPathRef(row.submittedSelfiePath),
      urlsIssued: Boolean(registrationSelfieUrl || submittedSelfieUrl),
      ttlSeconds: ttl,
    }
  );

  // Strip any accidental raw path leakage from evidence blob.
  const safeEvidence: Record<string, unknown> = { ...(row.evidence || {}) };
  delete safeEvidence.registrationSelfiePath;
  delete safeEvidence.submittedSelfiePath;
  delete safeEvidence.rawImage;
  delete safeEvidence.imageBytes;

  return {
    challengeId: row.challengeId,
    driverUid: row.driverUid,
    status: row.status,
    trigger: row.trigger,
    evidence: safeEvidence,
    registrationSelfieRef: hashPathRef(row.registrationSelfiePath),
    submittedSelfieRef: hashPathRef(row.submittedSelfiePath),
    registrationSelfieUrl,
    submittedSelfieUrl,
    urlsExpireAtMs: registrationSelfieUrl || submittedSelfieUrl ? expiresAt : null,
    notice:
      registrationSelfieUrl || submittedSelfieUrl
        ? 'Short-lived signed URLs issued for authorised Admin review only.'
        : 'Metadata only — signed media URLs unavailable (missing storage path, project config, or emulator).',
  };
}

export async function listIdentityChallengeAppeals(limit = 50) {
  const snap = await db
    .collection(IDENTITY_CHALLENGE_APPEALS)
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get()
    .catch(async () => db.collection(IDENTITY_CHALLENGE_APPEALS).limit(limit).get());
  return { items: snap.docs.map((d) => d.data()), count: snap.size };
}

/** Eligibility helper used by driverOnlineEligibility. */
export async function loadIdentityChallengeEligibilityReason(
  driverUid: string,
  nowMs = Date.now()
): Promise<EligibilityReason | null> {
  const governing = await loadBlockingChallenge(driverUid);
  return identityChallengeBlocksOnline(governing, nowMs);
}
