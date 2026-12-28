/**
 * Admin tools for referral / reference codes.
 *
 * What the current architecture supports: every code is a PERSONAL code derived from one account. Admins can review,
 * switch off/on, set a start and an expiry, and investigate usage. They can also ISSUE an attribution-only reference code
 * (createReferralCode): it records where an account came from and never carries a reward. Rewards for Admin codes are NOT
 * created: that is an owner decision (see the owner decision list).
 *
 * Privacy: the list and export never contain phone numbers, e-mail addresses or ID numbers. Usage review shows account ids,
 * which Admins with growth permissions already see elsewhere. Every change is written to admin_audit_logs.
 */
import { randomInt } from 'crypto';
import { FieldValue } from '../../db/firestoreCompat';
import { db } from '../../config/firebase';
import { collectAll, countOf, scanAll } from '../firestoreScan';
import { normalizeReferralCode, isReferralCodeFormat, referralCodeHash, referralCodeState, type ReferralCodeState } from './growthProgramService';

const REF_CODES_COL = 'growthReferralCodes';
const LEGACY_CODES_COL = 'referralCodes';
const REFERRALS_COL = 'growthReferrals';
const ATTEMPTS_COL = 'growthReferralAttempts';

export class ReferralAdminError extends Error {
  constructor(public status: number, message: string, public code: string) {
    super(message);
  }
}

function epoch(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  const ts = v as { toMillis?: () => number } | null | undefined;
  return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null;
}

export interface ReferralCodeRow {
  code: string;
  role: 'DRIVER' | 'PASSENGER' | 'ADMIN_ISSUED';
  ownerUid: string;
  /** Admin-issued codes only: what the code is for and which account types may use it. They never carry a reward. */
  label: string | null;
  allowedTypes: string[];
  attributionOnly: boolean;
  state: ReferralCodeState;
  createdAt: number | null;
  startsAt: number | null;
  expiresAt: number | null;
  disabledAt: number | null;
  disabledReason: string | null;
  usageCount: number;
  flaggedCount: number;
}

async function rowFor(doc: FirebaseFirestore.QueryDocumentSnapshot | FirebaseFirestore.DocumentSnapshot, nowMs: number): Promise<ReferralCodeRow> {
  const d = doc.data() ?? {};
  const code = doc.id;
  const [usageCount, flaggedCount] = await Promise.all([
    countOf(db.collection(REFERRALS_COL).where('referralCode', '==', code)),
    countOf(db.collection(REFERRALS_COL).where('referralCode', '==', code).where('fraudFlagged', '==', true)),
  ]);
  return {
    code,
    role: d.attributionOnly === true ? 'ADMIN_ISSUED' : d.role === 'DRIVER' ? 'DRIVER' : 'PASSENGER',
    ownerUid: String(d.uid ?? ''),
    label: d.label ? String(d.label) : null,
    allowedTypes: Array.isArray(d.allowedTypes) ? d.allowedTypes.map((x: unknown) => String(x)) : [],
    attributionOnly: d.attributionOnly === true,
    state: referralCodeState(d, nowMs),
    createdAt: epoch(d.createdAt),
    startsAt: epoch(d.startsAt),
    expiresAt: epoch(d.expiresAt),
    disabledAt: epoch(d.disabledAt),
    disabledReason: d.disabledReason ? String(d.disabledReason) : null,
    usageCount,
    flaggedCount,
  };
}

export interface ListCodesFilter {
  state?: ReferralCodeState;
  role?: 'DRIVER' | 'PASSENGER' | 'ADMIN_ISSUED';
  /** Exact code (normalised). */
  code?: string;
  limit?: number;
  /** Document id of the last code of the previous page. */
  cursor?: string | null;
}

/**
 * One page of codes. The state is derived (disabled / dates), so a state filter may need to look through several raw pages;
 * the returned `nextCursor` always resumes exactly after the last code that was examined, so nothing is skipped or repeated.
 */
export async function listReferralCodes(filter: ListCodesFilter = {}, nowMs = Date.now()) {
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 25), 1), 100);
  if (filter.code) {
    const code = normalizeReferralCode(filter.code);
    const snap = await db.collection(REF_CODES_COL).doc(code).get();
    const rows = snap.exists ? [await rowFor(snap, nowMs)] : [];
    return { rows: rows.filter((r) => !filter.state || r.state === filter.state), nextCursor: null as string | null };
  }
  const rows: ReferralCodeRow[] = [];
  let cursor = filter.cursor ? await db.collection(REF_CODES_COL).doc(filter.cursor).get() : null;
  let nextCursor: string | null = null;
  let examined = 0;
  const EXAMINE_CEILING = 5000;
  for (;;) {
    let q: FirebaseFirestore.Query = db.collection(REF_CODES_COL);
    if (filter.role === 'ADMIN_ISSUED') q = q.where('attributionOnly', '==', true);
    else if (filter.role) q = q.where('role', '==', filter.role);
    q = q.orderBy('__name__').limit(100);
    if (cursor && cursor.exists) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) { nextCursor = null; break; }
    let stopped = false;
    for (const doc of page.docs) {
      examined += 1;
      const state = referralCodeState(doc.data(), nowMs);
      if (filter.state && state !== filter.state) continue;
      rows.push(await rowFor(doc, nowMs));
      if (rows.length >= limit) {
        nextCursor = doc.id;
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    if (page.docs.length < 100) { nextCursor = null; break; }
    cursor = page.docs[page.docs.length - 1];
    nextCursor = cursor.id;
    if (examined >= EXAMINE_CEILING) break; // resume from nextCursor on the next call
  }
  return { rows, nextCursor };
}

export interface SuspiciousSignal {
  signal: string;
  detail: string;
}

/** Detail: the code, its usage page and signals that deserve a human look. Signals are leads; nothing is blocked automatically. */
export async function getReferralCodeDetail(rawCode: string, opts: { limit?: number; cursor?: string | null } = {}, nowMs = Date.now()) {
  const code = normalizeReferralCode(rawCode);
  if (!isReferralCodeFormat(code)) throw new ReferralAdminError(400, 'Not a valid code format.', 'BAD_CODE');
  const snap = await db.collection(REF_CODES_COL).doc(code).get();
  if (!snap.exists) throw new ReferralAdminError(404, 'Code not found.', 'NOT_FOUND');
  const row = await rowFor(snap, nowMs);

  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 200);
  let q = db.collection(REFERRALS_COL).where('referralCode', '==', code).orderBy('__name__').limit(limit);
  if (opts.cursor) q = q.startAfter(await db.collection(REFERRALS_COL).doc(opts.cursor).get());
  const page = await q.get();
  const usage = page.docs
    .map((d) => {
      const r = d.data();
      return {
        referralId: d.id,
        referredUid: String(r.referredUid ?? ''),
        referredRole: r.referredRole ?? null,
        status: r.status ?? null,
        fraudFlagged: r.fraudFlagged === true,
        fraudReason: r.fraudReason ?? null,
        rewardUnlocked: r.rewardUnlocked === true,
        rewardPaid: r.rewardPaid === true,
        createdAt: epoch(r.createdAt),
      };
    })
    .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));

  // Signals are computed over ALL attributions of the code, not just the page shown.
  const times: number[] = [];
  let selfBlocked = 0;
  await scanAll(
    db.collection(REFERRALS_COL).where('referralCode', '==', code).select('referralCode', 'createdAt', 'fraudFlagged', 'fraudReason'),
    (d) => {
      const r = d.data();
      const t = epoch(r.createdAt);
      if (t != null) times.push(t);
      if (r.fraudFlagged === true) selfBlocked += 1;
    },
    { label: 'referralAdmin:signals' }
  );
  times.sort((a, b) => a - b);
  let burst = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i] - times[j] > 3_600_000) j++;
    burst = Math.max(burst, i - j + 1);
  }
  const attempts = await countOf(db.collection(ATTEMPTS_COL).where('codeHash', '==', referralCodeHash(code)));
  const signals: SuspiciousSignal[] = [];
  if (selfBlocked > 0) signals.push({ signal: 'FRAUD_FLAGGED_ATTRIBUTIONS', detail: `${selfBlocked} attribution(s) were blocked by the shared phone/device/e-mail check.` });
  if (burst >= 5) signals.push({ signal: 'ATTRIBUTION_BURST', detail: `${burst} accounts were attributed to this code within one hour.` });
  if (attempts >= 20) signals.push({ signal: 'MANY_FAILED_ATTEMPTS', detail: `${attempts} unsuccessful attempts were recorded against this code (expired, disabled or rejected).` });

  return { code: row, usage, nextCursor: page.size === limit ? page.docs[page.docs.length - 1].id : null, signals };
}

export const ADMIN_CODE_ACCOUNT_TYPES = ['PASSENGER', 'DRIVER', 'TAXI_DRIVER', 'FLEET_OWNER'] as const;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I: codes are read out and typed by people

function generateAdminCode(): string {
  let s = '';
  for (let i = 0; i < 8; i += 1) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `EG-${s}`;
}

/**
 * Issue an Admin reference code. It is ATTRIBUTION ONLY: it records where an account came from, belongs to no account,
 * and can never grant a discount, wallet credit or referrer reward (no reward programme for Admin codes is approved).
 * The code text is either generated or supplied; personal-code prefixes are reserved. A reason is mandatory; audited.
 */
export async function createReferralCode(
  adminUid: string,
  input: { code?: unknown; label?: unknown; allowedTypes?: unknown; startsAt?: unknown; expiresAt?: unknown; reason?: unknown },
  nowMs = Date.now()
) {
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new ReferralAdminError(400, 'A reason of at least 5 characters is required.', 'REASON_REQUIRED');
  const label = String(input.label ?? '').trim();
  if (label.length < 3 || label.length > 80) throw new ReferralAdminError(400, 'Give the code a label of 3 to 80 characters (what or who it is for).', 'LABEL_REQUIRED');
  const typesIn = Array.isArray(input.allowedTypes) ? input.allowedTypes.map((t) => String(t).toUpperCase()) : [];
  const types = Array.from(new Set(typesIn));
  if (types.length === 0 || types.some((t) => !(ADMIN_CODE_ACCOUNT_TYPES as readonly string[]).includes(t))) {
    throw new ReferralAdminError(400, 'Choose at least one account type: PASSENGER, DRIVER, TAXI_DRIVER or FLEET_OWNER.', 'BAD_TYPES');
  }
  let code: string;
  const supplied = input.code == null || String(input.code).trim() === '' ? null : normalizeReferralCode(input.code);
  if (supplied) {
    if (!isReferralCodeFormat(supplied)) {
      throw new ReferralAdminError(400, 'A code is 5 to 20 letters, digits or hyphens.', 'BAD_CODE');
    }
    if (/^ELITE[DP]-/.test(supplied)) throw new ReferralAdminError(400, 'That prefix is reserved for personal codes.', 'RESERVED_PREFIX');
    code = supplied;
  } else {
    code = generateAdminCode();
  }
  let startsAt: number | null = null;
  let expiresAt: number | null = null;
  if (input.startsAt != null && input.startsAt !== '') {
    startsAt = epoch(input.startsAt);
    if (startsAt == null) throw new ReferralAdminError(400, 'startsAt must be a date.', 'BAD_DATE');
  }
  if (input.expiresAt != null && input.expiresAt !== '') {
    expiresAt = epoch(input.expiresAt);
    if (expiresAt == null) throw new ReferralAdminError(400, 'expiresAt must be a date.', 'BAD_DATE');
    if (expiresAt <= nowMs) throw new ReferralAdminError(400, 'The expiry must be in the future.', 'EXPIRY_IN_PAST');
    if (startsAt != null && startsAt >= expiresAt) throw new ReferralAdminError(400, 'The start date must be before the expiry date.', 'DATE_ORDER');
  }
  const ref = db.collection(REF_CODES_COL).doc(code);
  const legacy = db.collection(LEGACY_CODES_COL).doc(code);
  await db.runTransaction(async (tx) => {
    const [existing, legacyExisting] = await Promise.all([tx.get(ref), tx.get(legacy)]);
    if (existing.exists || legacyExisting.exists) throw new ReferralAdminError(409, 'That code already exists.', 'CODE_EXISTS');
    tx.create(ref, {
      code,
      attributionOnly: true,
      kind: 'ADMIN_ISSUED',
      uid: null,
      label,
      allowedTypes: types,
      rewardEnabled: false,
      status: 'ACTIVE',
      disabled: false,
      createdAt: nowMs,
      createdBy: adminUid,
      ...(startsAt != null ? { startsAt } : {}),
      ...(expiresAt != null ? { expiresAt } : {}),
    });
  });
  await db.collection('admin_audit_logs').add({
    action: 'REFERRAL_CODE_CREATED',
    adminUid,
    code,
    reason: reason.slice(0, 300),
    label,
    allowedTypes: types,
    attributionOnly: true,
    timestamp: FieldValue.serverTimestamp(),
  });
  return rowFor(await ref.get(), nowMs);
}

export type ReferralCodeAction = 'DISABLE' | 'ENABLE' | 'SET_EXPIRY' | 'SET_START';

/** Switch a code off/on or change its dates. A written reason is mandatory and the change is audited. */
export async function changeReferralCode(
  adminUid: string,
  rawCode: string,
  input: { action: ReferralCodeAction; reason?: unknown; expiresAt?: unknown; startsAt?: unknown },
  nowMs = Date.now()
) {
  const code = normalizeReferralCode(rawCode);
  if (!isReferralCodeFormat(code)) throw new ReferralAdminError(400, 'Not a valid code format.', 'BAD_CODE');
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new ReferralAdminError(400, 'A reason of at least 5 characters is required.', 'REASON_REQUIRED');
  const ref = db.collection(REF_CODES_COL).doc(code);
  const snap = await ref.get();
  if (!snap.exists) throw new ReferralAdminError(404, 'Code not found.', 'NOT_FOUND');
  const before = snap.data() ?? {};
  const patch: Record<string, unknown> = { updatedAt: nowMs, updatedBy: adminUid };
  switch (input.action) {
    case 'DISABLE':
      patch.disabled = true;
      patch.status = 'DISABLED';
      patch.disabledAt = nowMs;
      patch.disabledBy = adminUid;
      patch.disabledReason = reason.slice(0, 300);
      break;
    case 'ENABLE':
      patch.disabled = false;
      patch.status = 'ACTIVE';
      patch.disabledReason = FieldValue.delete();
      patch.reenabledAt = nowMs;
      patch.reenabledBy = adminUid;
      break;
    case 'SET_EXPIRY':
    case 'SET_START': {
      const field = input.action === 'SET_EXPIRY' ? 'expiresAt' : 'startsAt';
      const raw = input.action === 'SET_EXPIRY' ? input.expiresAt : input.startsAt;
      if (raw === null) {
        patch[field] = FieldValue.delete();
      } else {
        const ms = epoch(raw);
        if (ms == null) throw new ReferralAdminError(400, `${field} must be a date (or null to clear it).`, 'BAD_DATE');
        if (field === 'expiresAt' && ms <= nowMs) {
          throw new ReferralAdminError(400, 'An expiry in the past would switch the code off immediately; use Disable and give a reason instead.', 'EXPIRY_IN_PAST');
        }
        const other = epoch(field === 'expiresAt' ? before.startsAt : before.expiresAt);
        if (other != null && (field === 'expiresAt' ? ms <= other : other <= ms)) {
          throw new ReferralAdminError(400, 'The start date must be before the expiry date.', 'DATE_ORDER');
        }
        patch[field] = ms;
      }
      break;
    }
    default:
      throw new ReferralAdminError(400, 'Unknown action.', 'BAD_ACTION');
  }
  await ref.set(patch, { merge: true });
  if (input.action === 'DISABLE' || input.action === 'ENABLE') {
    // Older driver codes also live in the legacy collection that registration validation falls back to.
    const legacy = db.collection(LEGACY_CODES_COL).doc(code);
    if ((await legacy.get()).exists) await legacy.set({ disabled: input.action === 'DISABLE', updatedAt: nowMs }, { merge: true });
  }
  await db.collection('admin_audit_logs').add({
    action: `REFERRAL_CODE_${input.action}`,
    adminUid,
    code,
    reason: reason.slice(0, 300),
    before: { disabled: before.disabled === true, expiresAt: epoch(before.expiresAt), startsAt: epoch(before.startsAt) },
    timestamp: FieldValue.serverTimestamp(),
  });
  return rowFor(await ref.get(), nowMs);
}

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;

/** CSV for authorised report access: no phone, e-mail, ID number or owner account id. */
export async function exportReferralCodesCsv(adminUid: string, nowMs = Date.now()): Promise<string> {
  const docs = await collectAll(db.collection(REF_CODES_COL), { label: 'referralAdmin:export', ceiling: 20000 });
  // One pass over attributions instead of two count queries per code (the export covers every code).
  const usage = new Map<string, { used: number; flagged: number }>();
  await scanAll(
    db.collection(REFERRALS_COL).select('referralCode', 'fraudFlagged'),
    (d) => {
      const r = d.data();
      const key = String(r.referralCode ?? '');
      const u = usage.get(key) ?? { used: 0, flagged: 0 };
      u.used += 1;
      if (r.fraudFlagged === true) u.flagged += 1;
      usage.set(key, u);
    },
    { label: 'referralAdmin:exportUsage' }
  );
  const header = ['code', 'role', 'state', 'createdAt', 'startsAt', 'expiresAt', 'usageCount', 'flaggedCount'];
  const lines: string[] = [];
  for (const doc of docs) {
    const d = doc.data();
    const u = usage.get(doc.id) ?? { used: 0, flagged: 0 };
    lines.push(
      [doc.id, d.attributionOnly === true ? 'ADMIN_ISSUED' : d.role === 'DRIVER' ? 'DRIVER' : 'PASSENGER', referralCodeState(d, nowMs), epoch(d.createdAt), epoch(d.startsAt), epoch(d.expiresAt), u.used, u.flagged].map(csvCell).join(',')
    );
  }  await db.collection('admin_audit_logs').add({ action: 'REFERRAL_CODES_EXPORTED', adminUid, rows: lines.length, timestamp: FieldValue.serverTimestamp() });
  return [header.join(','), ...lines].join('\n');
}
