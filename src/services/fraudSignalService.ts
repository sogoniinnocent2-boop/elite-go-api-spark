/**
 * ELITE SHIELD — fraud signal detection (investigation signals, never punishments).
 *
 * Detectors are pure functions over small, privacy-minimised records so they are unit-testable.
 * `runFraudSignalScan` reads bounded slices of existing data and upserts findings into the Elite
 * Shield findings collection, where the Admin reviews them.
 *
 * Hard rules:
 * - A signal NEVER changes an account, a vehicle, an approval or an online state. It only writes
 *   a finding for a human. Uncertain indicators stay MEDIUM or below.
 * - Evidence holds counts, timestamps and opaque references only: no raw ID numbers, phone numbers,
 *   OTP codes, selfie bytes or exact coordinates.
 * - Re-running is idempotent (one finding per fingerprint). A finding an Admin already decided is
 *   only re-opened when the evidence score has clearly escalated, and that is written to history.
 */

import { createHash } from 'crypto';
import { db } from '../config/firebase';
import { logAdminAction } from '../audit/auditLogger';
import { SHIELD_FINDINGS, type ShieldSeverity } from './eliteShieldService';
import { OTP_EVENTS, OTP_SESSIONS } from './driverOtpService';
import { IDENTITY_CHALLENGES } from './identityChallengeService';
import { VEHICLE_CHANGE_COLLECTION } from './vehicleChangeService';
import { collectAll } from './firestoreScan';

export const GPS_INTEGRITY_EVENTS = 'gps_integrity_events';

export const FRAUD_CATEGORIES = [
  'DUPLICATE_VEHICLE',
  'DUPLICATE_IDENTITY',
  'REUSED_DOCUMENT',
  'SUSPICIOUS_OTP',
  'REPEATED_SELFIE_FAILURES',
  'SUSPICIOUS_VEHICLE_CHANGES',
  'GPS_SPOOFING_INDICATOR',
  'ACCOUNT_ABUSE',
  'UNUSUAL_VERIFICATION_ACTIVITY',
] as const;
export type FraudCategory = (typeof FRAUD_CATEGORIES)[number];

export const FRAUD_THRESHOLDS = {
  otpWindowMs: 24 * 3_600_000,
  otpFailedMedium: 5,
  otpFailedHigh: 10,
  otpIssuedMedium: 6,
  otpLockedHigh: 2,
  selfieWindowMs: 7 * 24 * 3_600_000,
  selfieFailuresMedium: 3,
  selfieFailuresHigh: 5,
  vehicleChangeWindowMs: 30 * 24 * 3_600_000,
  vehicleChangesMedium: 3,
  registrationChangesHigh: 2,
  gpsWindowMs: 7 * 24 * 3_600_000,
  gpsRejectionsMedium: 3,
  gpsRejectionsHigh: 8,
  accountGroupMedium: 3,
  accountGroupHigh: 5,
  activityWindowMs: 24 * 3_600_000,
  activityMedium: 12,
  activityHigh: 25,
} as const;

export interface FraudSignal {
  category: FraudCategory;
  severity: ShieldSeverity;
  subjectUid: string | null;
  fingerprint: string;
  reason: string;
  /** Opaque, privacy-minimised facts. Counts, windows and references only. */
  evidence: Record<string, string | number | boolean | string[]>;
  /** Monotonic strength of the evidence; used to decide whether a decided finding is re-opened. */
  score: number;
}

export interface OtpEventLite {
  type: string;
  uid?: string | null;
  createdAt: number;
}
export interface SelfieChallengeLite {
  challengeId: string;
  driverUid: string;
  status: string;
  failureCount?: number;
  createdAt: number;
}
export interface VehicleChangeLite {
  id: string;
  driverUid: string;
  status: string;
  changes: Record<string, unknown>;
  createdAt: number;
}
export interface GpsIntegrityEventLite {
  driverUid: string;
  code: string;
  createdAt: number;
  tripId?: string | null;
}
export interface AccountLite {
  uid: string;
  /** Salted hash of the phone number, never the number itself. */
  phoneHash?: string | null;
  deviceId?: string | null;
  createdAt?: number;
}
export interface DocumentRefLite {
  ownerUid: string;
  /** Storage path or content hash of the stored file. */
  contentRef: string;
  category: string;
}
export interface VerificationActivityLite {
  uid: string;
  kind: string;
  createdAt: number;
}

export const GPS_SPOOF_CODES = ['GPS_JUMP_REJECTED', 'GPS_SPEED_REJECTED', 'INVALID_COORDINATES'] as const;

function short(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

function fp(category: FraudCategory, key: string): string {
  return `fs-${category.slice(0, 8).toLowerCase()}-${short(`${category}:${key}`)}`;
}

function within(ts: number, now: number, windowMs: number): boolean {
  return Number.isFinite(ts) && ts <= now + 60_000 && now - ts <= windowMs;
}

function groupBy<T>(items: T[], key: (item: T) => string | null | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    const list = map.get(k) ?? [];
    list.push(item);
    map.set(k, list);
  }
  return map;
}

export function detectSuspiciousOtp(events: OtpEventLite[], now = Date.now()): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const recent = events.filter((e) => e.uid && within(e.createdAt, now, t.otpWindowMs));
  const out: FraudSignal[] = [];
  for (const [uid, list] of groupBy(recent, (e) => e.uid)) {
    const count = (type: string) => list.filter((e) => e.type === type).length;
    const failed = count('OTP_VERIFY_FAILED');
    const locked = count('OTP_LOCKED');
    const issued = count('OTP_ISSUED');
    const deviceChange = count('SUSPICIOUS_DEVICE_CHANGE');
    let severity: ShieldSeverity | null = null;
    if (failed >= t.otpFailedHigh || locked >= t.otpLockedHigh || (deviceChange > 0 && failed >= 3)) severity = 'HIGH';
    else if (failed >= t.otpFailedMedium || issued >= t.otpIssuedMedium) severity = 'MEDIUM';
    else if (deviceChange > 0) severity = 'LOW';
    if (!severity) continue;
    out.push({
      category: 'SUSPICIOUS_OTP',
      severity,
      subjectUid: uid,
      fingerprint: fp('SUSPICIOUS_OTP', uid),
      reason:
        'Unusual one-time-PIN activity in the last 24 hours. This can be a forgotten PIN or a lost phone; ' +
        'it is a signal for review, not a finding of fraud.',
      evidence: { windowHours: t.otpWindowMs / 3_600_000, failedAttempts: failed, lockouts: locked, issued, deviceChanges: deviceChange },
      score: failed + locked * 3 + deviceChange * 2 + Math.max(0, issued - 3),
    });
  }
  return out;
}

export function detectRepeatedSelfieFailures(challenges: SelfieChallengeLite[], now = Date.now()): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const recent = challenges.filter((c) => within(c.createdAt, now, t.selfieWindowMs));
  const out: FraudSignal[] = [];
  for (const [uid, list] of groupBy(recent, (c) => c.driverUid)) {
    const failed = list.filter((c) => c.status === 'FAILED' || c.status === 'RETRY_REQUIRED').length;
    const attempts = list.reduce((sum, c) => sum + Math.max(0, Number(c.failureCount ?? 0)), 0);
    const failures = Math.max(failed, attempts);
    if (failures < t.selfieFailuresMedium) continue;
    out.push({
      category: 'REPEATED_SELFIE_FAILURES',
      severity: failures >= t.selfieFailuresHigh ? 'HIGH' : 'MEDIUM',
      subjectUid: uid,
      fingerprint: fp('REPEATED_SELFIE_FAILURES', uid),
      reason:
        'Several selfie challenges failed or needed a retry in 7 days. Poor lighting or a faulty camera can cause ' +
        'this; compare the captures before acting. No liveness provider is active, so this is review-only.',
      evidence: {
        windowDays: t.selfieWindowMs / 86_400_000,
        challengesInWindow: list.length,
        failedOrRetry: failed,
        failedAttempts: attempts,
        challengeRefs: list.slice(0, 5).map((c) => c.challengeId),
      },
      score: failures,
    });
  }
  return out;
}

export function detectSuspiciousVehicleChanges(requests: VehicleChangeLite[], now = Date.now()): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const recent = requests.filter((r) => within(r.createdAt, now, t.vehicleChangeWindowMs));
  const out: FraudSignal[] = [];
  for (const [uid, list] of groupBy(recent, (r) => r.driverUid)) {
    const regChanges = list.filter((r) => r.changes && r.changes.registrationNumber !== undefined).length;
    const rejected = list.filter((r) => r.status === 'REJECTED').length;
    let severity: ShieldSeverity | null = null;
    if (regChanges >= t.registrationChangesHigh) severity = 'HIGH';
    else if (list.length >= t.vehicleChangesMedium || rejected >= 2) severity = 'MEDIUM';
    if (!severity) continue;
    out.push({
      category: 'SUSPICIOUS_VEHICLE_CHANGES',
      severity,
      subjectUid: uid,
      fingerprint: fp('SUSPICIOUS_VEHICLE_CHANGES', uid),
      reason:
        'Frequent vehicle change requests in 30 days. A driver can legitimately replace a vehicle; ' +
        'review whether the registration changes match supporting documents.',
      evidence: {
        windowDays: t.vehicleChangeWindowMs / 86_400_000,
        requests: list.length,
        registrationChanges: regChanges,
        rejected,
        requestRefs: list.slice(0, 5).map((r) => r.id),
      },
      score: list.length + regChanges * 3 + rejected,
    });
  }
  return out;
}

export function detectGpsSpoofingIndicators(events: GpsIntegrityEventLite[], now = Date.now()): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const spoof = new Set<string>(GPS_SPOOF_CODES);
  const recent = events.filter((e) => spoof.has(e.code) && within(e.createdAt, now, t.gpsWindowMs));
  const out: FraudSignal[] = [];
  for (const [uid, list] of groupBy(recent, (e) => e.driverUid)) {
    if (list.length < t.gpsRejectionsMedium) continue;
    const trips = new Set(list.map((e) => e.tripId).filter(Boolean) as string[]);
    out.push({
      category: 'GPS_SPOOFING_INDICATOR',
      severity: list.length >= t.gpsRejectionsHigh ? 'HIGH' : 'MEDIUM',
      subjectUid: uid,
      fingerprint: fp('GPS_SPOOFING_INDICATOR', uid),
      reason:
        'The server rejected several location updates as physically implausible (teleport jump, impossible speed or ' +
        'invalid position). Tunnel recovery and device faults can look similar; the trips were not cancelled.',
      evidence: {
        windowDays: t.gpsWindowMs / 86_400_000,
        rejectedUpdates: list.length,
        distinctTrips: trips.size,
        jumpRejections: list.filter((e) => e.code === 'GPS_JUMP_REJECTED').length,
        speedRejections: list.filter((e) => e.code === 'GPS_SPEED_REJECTED').length,
        invalidPositions: list.filter((e) => e.code === 'INVALID_COORDINATES').length,
      },
      score: list.length,
    });
  }
  return out;
}

export function detectAccountAbuse(accounts: AccountLite[]): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const out: FraudSignal[] = [];
  const emit = (kind: 'phone' | 'device', key: string, list: AccountLite[]) => {
    const uids = [...new Set(list.map((a) => a.uid))];
    if (uids.length < t.accountGroupMedium) return;
    const oldest = [...list].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))[0];
    out.push({
      category: 'ACCOUNT_ABUSE',
      severity: uids.length >= t.accountGroupHigh ? 'HIGH' : 'MEDIUM',
      subjectUid: oldest?.uid ?? uids[0],
      fingerprint: fp('ACCOUNT_ABUSE', `${kind}:${key}`),
      reason:
        `Several accounts share one ${kind === 'phone' ? 'phone number' : 'device'}. Families and shared vehicles ` +
        'do this legitimately; no account was restricted.',
      evidence: { sharedBy: kind, accounts: uids.length, accountRefs: uids.slice(0, 10) },
      score: uids.length,
    });
  };
  for (const [key, list] of groupBy(accounts, (a) => a.phoneHash)) emit('phone', key, list);
  for (const [key, list] of groupBy(accounts, (a) => a.deviceId)) emit('device', key, list);
  return out;
}

export function detectReusedDocuments(docs: DocumentRefLite[]): FraudSignal[] {
  const out: FraudSignal[] = [];
  for (const [ref, list] of groupBy(docs, (d) => d.contentRef)) {
    const owners = [...new Set(list.map((d) => d.ownerUid))];
    if (owners.length < 2) continue;
    out.push({
      category: 'REUSED_DOCUMENT',
      severity: 'HIGH',
      subjectUid: owners[0],
      fingerprint: fp('REUSED_DOCUMENT', ref),
      reason:
        'The same stored document file is attached to more than one account. Compare the owners before acting; ' +
        'one account may have been created from a copy of another.',
      evidence: {
        owners: owners.length,
        ownerRefs: owners.slice(0, 10),
        categories: [...new Set(list.map((d) => d.category))],
        fileRef: short(ref),
      },
      score: owners.length * 5,
    });
  }
  return out;
}

export function detectUnusualVerificationActivity(
  activity: VerificationActivityLite[],
  now = Date.now()
): FraudSignal[] {
  const t = FRAUD_THRESHOLDS;
  const recent = activity.filter((a) => within(a.createdAt, now, t.activityWindowMs));
  const out: FraudSignal[] = [];
  for (const [uid, list] of groupBy(recent, (a) => a.uid)) {
    if (list.length < t.activityMedium) continue;
    const kinds: Record<string, number> = {};
    for (const a of list) kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
    out.push({
      category: 'UNUSUAL_VERIFICATION_ACTIVITY',
      severity: list.length >= t.activityHigh ? 'HIGH' : 'MEDIUM',
      subjectUid: uid,
      fingerprint: fp('UNUSUAL_VERIFICATION_ACTIVITY', uid),
      reason: 'An unusually high number of verification actions from one account in 24 hours.',
      evidence: {
        windowHours: t.activityWindowMs / 3_600_000,
        actions: list.length,
        ...Object.fromEntries(Object.entries(kinds).map(([k, v]) => [`kind_${k}`, v])),
      },
      score: list.length,
    });
  }
  return out;
}

/** Best-effort record of a server-side GPS rejection. Never throws and never blocks the request. */
export async function recordGpsIntegrityEvent(event: {
  driverUid: string;
  tripId: string;
  code: string;
}): Promise<void> {
  try {
    if (!(GPS_SPOOF_CODES as readonly string[]).includes(event.code)) return;
    await db.collection(GPS_INTEGRITY_EVENTS).add({
      driverUid: event.driverUid,
      tripId: event.tripId,
      code: event.code,
      createdAt: Date.now(),
    });
  } catch {
    /* observability only */
  }
}

function saltedHash(value: string): string {
  return createHash('sha256').update(`fraud-salt:${value}`).digest('hex').slice(0, 24);
}

export async function collectFraudInputs(now = Date.now()) {
  const sinceOtp = now - FRAUD_THRESHOLDS.otpWindowMs;
  // Every event inside each detection window and every account (a duplicate-phone / shared-device scan is meaningless on a
  // capped sample). Paged complete scans with a loud ceiling; nothing here retries after a Firestore error.
  const since = (windowMs: number) => now - windowMs;
  const T = FRAUD_THRESHOLDS;
  const scan = async (label: string, q: import('firebase-admin/firestore').Query, ceiling = 100_000) => {
    const docs = await collectAll(q, { label, ceiling });
    return { docs };
  };
  const [otp, challenges, changes, gps, users, sessions] = await Promise.all([
    scan('fraud-otp-events', db.collection(OTP_EVENTS).where('createdAt', '>=', sinceOtp)),
    scan('fraud-identity-challenges', db.collection(IDENTITY_CHALLENGES).where('createdAt', '>=', since(T.selfieWindowMs))),
    scan('fraud-vehicle-changes', db.collection(VEHICLE_CHANGE_COLLECTION).where('createdAt', '>=', since(T.vehicleChangeWindowMs))),
    scan('fraud-gps-events', db.collection(GPS_INTEGRITY_EVENTS).where('createdAt', '>=', since(T.gpsWindowMs))),
    scan(
      'fraud-accounts',
      db
        .collection('users')
        .where('role', 'in', ['DRIVER', 'PASSENGER'])
        .select('role', 'phone', 'phoneNumber', 'createdAt', 'licenceInfo'),
      500_000
    ),
    scan('fraud-otp-sessions', db.collection(OTP_SESSIONS).select('uid', 'deviceId'), 500_000),
  ]);
  const deviceByUid = new Map<string, string>();
  for (const s of sessions?.docs ?? []) {
    const x = s.data();
    const uid = String(x.uid || s.id.split(':')[0] || '');
    if (uid && typeof x.deviceId === 'string' && x.deviceId) deviceByUid.set(uid, saltedHash(x.deviceId));
  }

  const otpEvents: OtpEventLite[] = (otp?.docs ?? []).map((d) => {
    const x = d.data();
    return { type: String(x.type || ''), uid: x.uid ?? null, createdAt: Number(x.createdAt || 0) };
  });
  const selfies: SelfieChallengeLite[] = (challenges?.docs ?? []).map((d) => {
    const x = d.data();
    return {
      challengeId: d.id,
      driverUid: String(x.driverUid || ''),
      status: String(x.status || ''),
      failureCount: Number(x.failureCount || 0),
      createdAt: Number(x.createdAt || 0),
    };
  });
  const vehicleChanges: VehicleChangeLite[] = (changes?.docs ?? []).map((d) => {
    const x = d.data();
    return {
      id: d.id,
      driverUid: String(x.driverUid || ''),
      status: String(x.status || ''),
      changes: (x.changes as Record<string, unknown>) ?? {},
      createdAt: Number(x.createdAt || 0),
    };
  });
  const gpsEvents: GpsIntegrityEventLite[] = (gps?.docs ?? []).map((d) => {
    const x = d.data();
    return {
      driverUid: String(x.driverUid || ''),
      code: String(x.code || ''),
      createdAt: Number(x.createdAt || 0),
      tripId: x.tripId ?? null,
    };
  });

  const accounts: AccountLite[] = [];
  const docRefs: DocumentRefLite[] = [];
  for (const d of users?.docs ?? []) {
    const x = d.data();
    const phone = String(x.phone || x.phoneNumber || '').replace(/\D/g, '');
    accounts.push({
      uid: d.id,
      phoneHash: phone.length >= 7 ? saltedHash(phone) : null,
      deviceId: deviceByUid.get(d.id) ?? null,
      createdAt: typeof x.createdAt === 'number' ? x.createdAt : undefined,
    });
    const urls: Array<[string, unknown]> = [
      ['LICENCE', x.licenceInfo?.licenceDocumentPath],
      ['PRDP', x.licenceInfo?.prdpDocumentPath],
    ];
    for (const [category, ref] of urls) {
      if (typeof ref === 'string' && ref.trim()) docRefs.push({ ownerUid: d.id, contentRef: ref.trim(), category });
    }
  }

  const activity: VerificationActivityLite[] = [
    ...otpEvents.filter((e) => e.type === 'OTP_ISSUED' && e.uid).map((e) => ({ uid: String(e.uid), kind: 'otp', createdAt: e.createdAt })),
    ...selfies.map((c) => ({ uid: c.driverUid, kind: 'selfie', createdAt: c.createdAt })),
    ...vehicleChanges.map((r) => ({ uid: r.driverUid, kind: 'vehicle_change', createdAt: r.createdAt })),
  ];

  return { otpEvents, selfies, vehicleChanges, gpsEvents, accounts, docRefs, activity };
}

export function detectAllFraudSignals(inputs: Awaited<ReturnType<typeof collectFraudInputs>>, now = Date.now()): FraudSignal[] {
  return [
    ...detectSuspiciousOtp(inputs.otpEvents, now),
    ...detectRepeatedSelfieFailures(inputs.selfies, now),
    ...detectSuspiciousVehicleChanges(inputs.vehicleChanges, now),
    ...detectGpsSpoofingIndicators(inputs.gpsEvents, now),
    ...detectAccountAbuse(inputs.accounts),
    ...detectReusedDocuments(inputs.docRefs),
    ...detectUnusualVerificationActivity(inputs.activity, now),
  ];
}

/** Writes one finding per signal. Returns what happened so the Admin and tests can see it. */
export async function upsertFraudSignal(signal: FraudSignal, now = Date.now()) {
  const id = signal.fingerprint.slice(0, 40);
  const ref = db.collection(SHIELD_FINDINGS).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      tx.set(ref, {
        findingId: id,
        category: signal.category,
        severity: signal.severity,
        status: 'REVIEW_REQUIRED',
        resolutionStatus: 'OPEN',
        reason: signal.reason,
        subjectUid: signal.subjectUid,
        subjectRole: null,
        vehicleId: null,
        evidenceRefs: signal.subjectUid ? [`users/${signal.subjectUid}`] : [],
        evidence: signal.evidence,
        evidenceScore: signal.score,
        source: 'FRAUD_SIGNAL',
        detectedAt: now,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
        reviewerUid: null,
        reviewerDecision: null,
        fingerprint: signal.fingerprint,
        actionHistory: [{ action: 'DETECTED', actor: 'system', at: now, note: `severity=${signal.severity} score=${signal.score}` }],
      });
      return 'CREATED' as const;
    }
    const prev = snap.data() || {};
    const decided = String(prev.resolutionStatus || 'OPEN') !== 'OPEN';
    const prevScore = Number(prev.evidenceScore || 0);
    const escalated = decided && signal.score >= prevScore * 2 && signal.score - prevScore >= 3;
    const patch: Record<string, unknown> = {
      evidence: signal.evidence,
      evidenceScore: signal.score,
      lastSeenAt: now,
      updatedAt: now,
    };
    const history = Array.isArray(prev.actionHistory) ? [...prev.actionHistory] : [];
    if (!decided) {
      patch.severity = signal.severity;
      tx.set(ref, patch, { merge: true });
      return 'UPDATED' as const;
    }
    if (escalated) {
      patch.severity = signal.severity;
      patch.status = 'REVIEW_REQUIRED';
      patch.resolutionStatus = 'OPEN';
      history.push({ action: 'REOPENED', actor: 'system', at: now, note: `evidence score ${prevScore} -> ${signal.score}` });
      patch.actionHistory = history.slice(-100);
      tx.set(ref, patch, { merge: true });
      return 'REOPENED' as const;
    }
    tx.set(ref, patch, { merge: true });
    return 'UNCHANGED' as const;
  });
}

export async function runFraudSignalScan(params: { adminUid: string; now?: number }) {
  const now = params.now ?? Date.now();
  const inputs = await collectFraudInputs(now);
  const signals = detectAllFraudSignals(inputs, now);
  const outcomes: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const s of signals) {
    const r = await upsertFraudSignal(s, now);
    outcomes[r] = (outcomes[r] ?? 0) + 1;
    byCategory[s.category] = (byCategory[s.category] ?? 0) + 1;
  }
  await logAdminAction(params.adminUid, 'FRAUD_SIGNAL_SCAN', SHIELD_FINDINGS, 'batch', {
    signals: signals.length,
    outcomes,
    byCategory,
  });
  return {
    scannedAt: now,
    signals: signals.length,
    outcomes,
    byCategory,
    notice: 'Signals are investigation leads. No account, vehicle or approval was changed.',
  };
}

/** Consolidated Admin view: every finding in a fraud category (system scan or existing Shield scan). */
export async function listFraudAlerts(filters: { category?: string; severity?: string; status?: string; limit?: number }) {
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 300);
  // Only fraud-category findings, ALL of them (the open-by-severity/category totals must be exact, not a sample).
  const findingDocs = await collectAll(db.collection(SHIELD_FINDINGS).where('category', 'in', [...FRAUD_CATEGORIES]), { label: 'fraud:alerts' });
  const cats = new Set<string>(FRAUD_CATEGORIES);
  let items = findingDocs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((f) => cats.has(String(f.category)));
  const bySeverity: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const f of items) {
    if (String(f.resolutionStatus || 'OPEN') !== 'OPEN') continue;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
  }
  if (filters.category) items = items.filter((f) => f.category === filters.category);
  if (filters.severity) items = items.filter((f) => f.severity === filters.severity);
  if (filters.status) items = items.filter((f) => String(f.resolutionStatus || 'OPEN') === filters.status);
  const rank: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
  items.sort((a, b) => (rank[b.severity] ?? 0) - (rank[a.severity] ?? 0) || Number(b.detectedAt ?? b.createdAt ?? 0) - Number(a.detectedAt ?? a.createdAt ?? 0));
  return {
    items: items.slice(0, limit).map((f) => ({
      id: f.id,
      category: f.category,
      severity: f.severity,
      subjectUid: f.subjectUid ?? null,
      reason: f.reason,
      evidence: f.evidence ?? null,
      evidenceRefs: f.evidenceRefs ?? [],
      detectedAt: f.detectedAt ?? f.createdAt ?? null,
      reviewStatus: f.resolutionStatus ?? 'OPEN',
      actionHistory: Array.isArray(f.actionHistory) ? f.actionHistory : [],
    })),
    openBySeverity: bySeverity,
    openByCategory: byCategory,
    categories: [...FRAUD_CATEGORIES],
    notice: 'Fraud alerts are investigation leads. Nothing here suspends or blocks an account automatically.',
  };
}
