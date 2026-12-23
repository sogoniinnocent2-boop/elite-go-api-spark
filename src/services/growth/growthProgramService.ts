/**
 * Elite Go — Integrated Growth, Rewards, Referrals & Loyalty Service
 *
 * M29 directive alignment (server-authoritative):
 *  - Card Payment Champion: 50 card trips → +4% (DRIVER_NET default)
 *  - Elite Pay Champion: 50 Elite Pay trips → +5%
 *  - Refer a Driver: flat R250 after 50 verified trips (+ optional %)
 *  - Mid-Month Momentum + passenger welcome channels with cash protection
 * Campaign bonuses are separate ledger entries; commission 10%/15% untouched.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import { isExcludedFromBusinessReporting } from '../ledgerReporting';
import { deferNotificationForDriving, isDriverActivelyDriving, sendNotificationToUser } from '../notificationService';
import { getWorkSessionSummary } from '../driverExperienceService';
import { referralPaymentEligibility } from './referralPaymentEligibility';
import { getGrowthConfig, listGrowthCampaigns } from './growthConfigService';
import { collectAll, countOf, scanAll, ScanCeilingExceeded } from '../firestoreScan';
import {
  computeBoundedPercentCents,
  computeDriverLoyaltyTier,
  computeMidMonthMomentumLevel,
  DriverLoyaltyTier,
  evaluatePassengerBestDiscount,
  GrowthCampaign,
  GrowthPaymentChannel,
  GrowthProgramConfig,
  isEligibleCardRewardTrip,
  isEligibleElitePayRewardTrip,
  isGrowthCampaignEligibleForTrip,
  isPassengerCashWelcomeActive,
  midMonthNewlyUnlockedLevels,
  midMonthRewardCentsForLevel,
  midMonthWindowKey,
  MidMonthMomentumLevel,
  PassengerDiscountEvaluation,
  resolveBonusBaseCents,
  resolveGrowthPaymentChannel,
} from './growthPolicy';

const WALLETS_COL = 'growthDriverWallets';
const PAX_PROFILES_COL = 'growthPassengerProfiles';
const REF_CODES_COL = 'growthReferralCodes';
const REFERRALS_COL = 'growthReferrals';
const TX_COL = 'growthTransactions';
const TRIP_CLAIMS_COL = 'growthDriverTripClaims';
const PROMO_RESERVATIONS_COL = 'growthPromoReservations';
const IDENTITY_FINGERPRINTS_COL = 'growthIdentityFingerprints';
const REFERRAL_ATTRIBUTIONS_COL = 'growthReferralAttributions';
const referrerBudgetRef = () => db.collection('growthConfig').doc('passengerReferrerBudget');

export type DriverReferralLifecycleStatus =
  | 'INVITED'
  | 'REGISTERED'
  | 'VERIFICATION_PENDING'
  | 'APPROVED'
  | 'COMPLETING_50_TRIPS'
  | 'REWARD_UNLOCKED'
  | 'REWARD_PAID'
  | 'BLOCKED_FRAUD';

export interface GrowthDriverWallet {
  driverUid: string;
  eligibleCompletedTrips: number;
  /** CARD trips counted toward Card Payment Champion unlock. */
  eligibleCardCompletedTrips?: number;
  /** Elite Pay / TOKENS trips counted toward Elite Pay Champion unlock. */
  elitePayCompletedTrips?: number;
  /** Africa/Johannesburg YYYY-MM window for Mid-Month Momentum. */
  midMonthWindowKey?: string | null;
  /** Eligible CARD/ELITE_PAY trips counted in the current mid-month window. */
  midMonthEligibleTrips?: number;
  midMonthHighestLevel?: MidMonthMomentumLevel;
  midMonthTotalRewardsCents?: number;
  newDriverRewardUnlocked: boolean;
  newDriverUnlockedAt: number | null;
  newDriverRewardExpiresAt: number | null;
  elitePayChampionUnlocked?: boolean;
  elitePayChampionUnlockedAt?: number | null;
  referralRewardUnlocked: boolean;
  referralUnlockedAt: number | null;
  loyaltyTier: DriverLoyaltyTier;
  rewardWalletBalanceCents: number;
  fuelWalletBalanceCents: number;
  totalNewDriverRewardsCents: number;
  totalElitePayChampionRewardsCents?: number;
  totalReferralRewardsCents: number;
  totalReferralFlatRewardsCents?: number;
  totalCampaignRewardsCents: number;
  totalFuelRewardsCents: number;
  totalCashPromoSubsidiesCents: number;
  nextRewardPayoutDate: string;
  fraudFlagged: boolean;
  fraudReason: string | null;
  updatedAt: number;
}

export interface GrowthPassengerProfile {
  passengerUid: string;
  welcomeElitePayLimit?: number;
  welcomeElitePayUsed?: number;
  welcomeElitePayHeld?: number;
  welcomeCardLimit: number;
  welcomeCardUsed: number;
  welcomeCardHeld: number;
  welcomeCashLimit: number;
  welcomeCashUsed: number;
  welcomeCashHeld: number;
  welcomeBlockedReason: string | null;
  welcomeExpiresAtMs: number | null;
  referralTripsLimit: number;
  referralTripsUsed: number;
  referralTripsHeld: number;
  referredByUid: string | null;
  loyaltyPoints: number;
  completedEligibleTrips: number;
  availableVoucherCents: number;
  availableVoucherCount: number;
  /** How many passenger-referrer ride credits this account has already been paid. */
  referrerRewardsPaidCount?: number;
  loyaltyTier: 'MEMBER' | 'SILVER' | 'GOLD' | 'PLATINUM';
  totalSavingsCents: number;
  lastCompletedTripAt: number | null;
  cancelAbuseCount: number;
  fraudFlagged: boolean;
  fraudReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface GrowthTransaction {
  transactionId: string;
  transactionRef: string;
  uid: string;
  role: 'DRIVER' | 'PASSENGER';
  type:
    | 'NEW_DRIVER_5_PERCENT'
    | 'CARD_PAYMENT_CHAMPION'
    | 'ELITE_PAY_CHAMPION'
    | 'DRIVER_REFERRAL_2_PERCENT'
    | 'DRIVER_REFERRAL_FLAT'
    | 'CAMPAIGN_BONUS'
    | 'MID_MONTH_MOMENTUM'
    | 'FUEL_ASSISTANCE_CREDIT'
    | 'MONTH_END_CASHBACK'
    | 'EMERGENCY_ASSISTANCE_GRANT'
    | 'PASSENGER_WELCOME_ELITE_PAY'
    | 'PASSENGER_WELCOME_CARD'
    | 'PASSENGER_WELCOME_CASH'
    | 'PASSENGER_REFERRAL_DISCOUNT'
    | 'PASSENGER_LOYALTY_DISCOUNT'
    | 'PASSENGER_REFERRER_REWARD'
    | 'CASH_PROMO_DRIVER_SUBSIDY'
    | 'REVERSAL';
  amountCents: number;
  currency: 'ZAR';
  fundingSource: string;
  paymentStatus: 'CREDITED_WALLET' | 'APPLIED_TO_FARE' | 'PENDING_REVIEW' | 'REVERSED';
  tripId: string | null;
  campaignId: string | null;
  relatedTransactionId: string | null;
  calculation: Record<string, unknown>;
  auditNote: string;
  createdAt: number;
  reversedAt: number | null;
}

function sha256Short(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24);
}

function nextMondayIso(nowMs = Date.now()): string {
  const offset = 2 * 60 * 60 * 1000;
  const d = new Date(nowMs + offset);
  const day = d.getUTCDay();
  const addDays = ((1 - day + 7) % 7) || 7;
  const next = new Date(nowMs + offset + addDays * 86_400_000);
  return next.toISOString().slice(0, 10);
}

export function buildReferralCode(uid: string, role: 'DRIVER' | 'PASSENGER'): string {
  const prefix = role === 'DRIVER' ? 'ELITED' : 'ELITEP';
  const suffix = crypto.createHash('sha256').update(`${role}:${uid}`).digest('hex').slice(0, 6).toUpperCase();
  return `${prefix}-${suffix}`;
}

export async function getOrCreateDriverGrowthWallet(driverUid: string, config?: GrowthProgramConfig): Promise<GrowthDriverWallet> {
  const cfg = config ?? (await getGrowthConfig());
  const ref = db.collection(WALLETS_COL).doc(driverUid);
  const snap = await ref.get();
  if (snap.exists) {
    return snap.data() as GrowthDriverWallet;
  }
  const tier = computeDriverLoyaltyTier(0, cfg.driverLoyaltyTiers);
  const fresh: GrowthDriverWallet = {
    driverUid,
    eligibleCompletedTrips: 0,
    eligibleCardCompletedTrips: 0,
    elitePayCompletedTrips: 0,
    midMonthWindowKey: null,
    midMonthEligibleTrips: 0,
    midMonthHighestLevel: 'NONE',
    midMonthTotalRewardsCents: 0,
    newDriverRewardUnlocked: false,
    newDriverUnlockedAt: null,
    newDriverRewardExpiresAt: null,
    elitePayChampionUnlocked: false,
    elitePayChampionUnlockedAt: null,
    referralRewardUnlocked: false,
    referralUnlockedAt: null,
    loyaltyTier: tier.tier,
    rewardWalletBalanceCents: 0,
    fuelWalletBalanceCents: 0,
    totalNewDriverRewardsCents: 0,
    totalElitePayChampionRewardsCents: 0,
    totalReferralRewardsCents: 0,
    totalReferralFlatRewardsCents: 0,
    totalCampaignRewardsCents: 0,
    totalFuelRewardsCents: 0,
    totalCashPromoSubsidiesCents: 0,
    nextRewardPayoutDate: nextMondayIso(),
    fraudFlagged: false,
    fraudReason: null,
    updatedAt: Date.now(),
  };
  await ref.set(fresh);
  return fresh;
}

export async function getOrCreatePassengerGrowthProfile(
  passengerUid: string,
  signals?: { deviceFingerprint?: string; phone?: string; email?: string },
  config?: GrowthProgramConfig
): Promise<GrowthPassengerProfile> {
  const cfg = config ?? (await getGrowthConfig());
  const ref = db.collection(PAX_PROFILES_COL).doc(passengerUid);
  const snap = await ref.get();
  if (snap.exists) return snap.data() as GrowthPassengerProfile;

  // Anti-multi-account check for welcome discounts when device/phone/email signals are provided
  let welcomeBlockedReason: string | null = null;
  const userSnap = await db.collection('users').doc(passengerUid).get();
  const userData = userSnap.data() ?? {};
  const device = (signals?.deviceFingerprint || userData.deviceFingerprint || '').trim();
  const phone = (signals?.phone || userData.phoneE164 || userData.phone || '').trim();
  const email = (signals?.email || userData.email || '').trim().toLowerCase();

  const hashes: Array<{ key: string; label: string }> = [];
  if (device.length >= 6) hashes.push({ key: `dev_${sha256Short(device)}`, label: 'device' });
  if (phone.length >= 7) hashes.push({ key: `phn_${sha256Short(phone)}`, label: 'phone' });
  if (email.includes('@')) hashes.push({ key: `eml_${sha256Short(email)}`, label: 'email' });

  for (const h of hashes) {
    const fRef = db.collection(IDENTITY_FINGERPRINTS_COL).doc(h.key);
    const fSnap = await fRef.get();
    if (fSnap.exists && fSnap.data()?.ownerUid && fSnap.data()?.ownerUid !== passengerUid) {
      welcomeBlockedReason = `Duplicate ${h.label} detected — welcome promotion limited to one account.`;
      break;
    }
  }
  if (!welcomeBlockedReason) {
    for (const h of hashes) {
      await db.collection(IDENTITY_FINGERPRINTS_COL).doc(h.key).set(
        {
          ownerUid: passengerUid,
          kind: h.label,
          createdAt: Date.now(),
        },
        { merge: true }
      );
    }
  }

  const now = Date.now();
  const welcomeExpiresAtMs =
    typeof cfg.passengerWelcomeExpiryDays === 'number' && cfg.passengerWelcomeExpiryDays > 0
      ? now + cfg.passengerWelcomeExpiryDays * 86_400_000
      : null;

  const cashLimit =
    welcomeBlockedReason || !isPassengerCashWelcomeActive(cfg) ? 0 : cfg.passengerWelcomeCashLimit;
  const fresh: GrowthPassengerProfile = {
    passengerUid,
    welcomeElitePayLimit: welcomeBlockedReason ? 0 : cfg.passengerWelcomeElitePayLimit,
    welcomeElitePayUsed: 0,
    welcomeElitePayHeld: 0,
    welcomeCardLimit: welcomeBlockedReason ? 0 : cfg.passengerWelcomeCardLimit,
    welcomeCardUsed: 0,
    welcomeCardHeld: 0,
    welcomeCashLimit: cashLimit,
    welcomeCashUsed: 0,
    welcomeCashHeld: 0,
    welcomeBlockedReason,
    welcomeExpiresAtMs,
    referralTripsLimit: 0,
    referralTripsUsed: 0,
    referralTripsHeld: 0,
    referredByUid: null,
    loyaltyPoints: 0,
    completedEligibleTrips: 0,
    availableVoucherCents: 0,
    availableVoucherCount: 0,
    loyaltyTier: 'MEMBER',
    totalSavingsCents: 0,
    lastCompletedTripAt: null,
    cancelAbuseCount: 0,
    fraudFlagged: false,
    fraudReason: null,
    createdAt: now,
    updatedAt: now,
  };
  await ref.set(fresh);
  return fresh;
}

// ─── Referrals (Driver 2% + Passenger 30% + Anti-Fraud) ──────────────────────

/** Upper-case, surrounding and inner whitespace removed: "elitep 1a2b3c" and "ELITEP1A2B3C" are the same code. */
export function normalizeReferralCode(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, '').toUpperCase().slice(0, 40);
}

/** Short hash used to record attempts without storing the code text. Shared with the Admin usage review. */
export function referralCodeHash(code: string): string {
  return sha256Short(normalizeReferralCode(code));
}

export function isReferralCodeFormat(code: string): boolean {
  return /^[A-Z0-9][A-Z0-9-]{4,19}$/.test(code);
}

function epochMsOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  const ts = v as { toMillis?: () => number } | null | undefined;
  return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null;
}

/** A passenger can be attributed to a referrer only as a new account: before any completed ride, within the window. */
async function passengerClaimWindow(uid: string, nowMs = Date.now()): Promise<{ ok: boolean; message: string }> {
  const cfg = await getGrowthConfig();
  const [userSnap, completedSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('trips').where('passengerUid', '==', uid).where('status', '==', 'COMPLETED').limit(1).get(),
  ]);
  if (!completedSnap.empty) {
    return { ok: false, message: 'Referral codes can only be added to a new account before its first ride.' };
  }
  const createdAt = epochMsOf(userSnap.data()?.createdAt);
  const windowMs = Math.max(1, cfg.passengerReferralClaimWindowDays) * 86_400_000;
  if (createdAt != null && nowMs - createdAt > windowMs) {
    return { ok: false, message: 'Referral codes can only be added when you create your account.' };
  }
  return { ok: true, message: '' };
}

export type ReferralCodeState = 'ACTIVE' | 'DISABLED' | 'EXPIRED' | 'NOT_STARTED';

/** Codes are multi-use; an Admin (or a future programme) can switch one off with `disabled`/`status: DISABLED` or give it an `expiresAt`. */
export function referralCodeState(data: Record<string, any> | undefined, nowMs = Date.now()): ReferralCodeState {
  if (!data) return 'ACTIVE';
  if (data.disabled === true || String(data.status || '').toUpperCase() === 'DISABLED') return 'DISABLED';
  const startsAt = epochMsOf(data.startsAt);
  if (startsAt != null && startsAt > nowMs) return 'NOT_STARTED';
  const expiresAt = epochMsOf(data.expiresAt);
  return expiresAt != null && expiresAt <= nowMs ? 'EXPIRED' : 'ACTIVE';
}

type CodeOwner = {
  uid: string;
  role: 'DRIVER' | 'PASSENGER';
  state: ReferralCodeState;
  /**
   * Admin-issued reference code: records where an account came from and NOTHING else. It has no owner account, never
   * grants a discount or reward, and is ignored by every reward processor. `allowedTypes` limits which account types may use it.
   */
  attributionOnly?: boolean;
  allowedTypes?: string[];
};

async function referrerOfCode(code: string): Promise<CodeOwner | null> {
  const snap = await db.collection(REF_CODES_COL).doc(code).get();
  if (snap.exists && snap.data()?.attributionOnly === true) {
    const types = Array.isArray(snap.data()!.allowedTypes) ? (snap.data()!.allowedTypes as unknown[]).map((t) => String(t)) : [];
    return { uid: '', role: 'PASSENGER', state: referralCodeState(snap.data()), attributionOnly: true, allowedTypes: types };
  }
  if (snap.exists && snap.data()?.uid) {
    return { uid: String(snap.data()!.uid), role: snap.data()!.role === 'DRIVER' ? 'DRIVER' : 'PASSENGER', state: referralCodeState(snap.data()) };
  }
  const legacy = await db.collection('referralCodes').doc(code).get();
  return legacy.exists && legacy.data()?.driverUid
    ? { uid: String(legacy.data()!.driverUid), role: 'DRIVER', state: referralCodeState(legacy.data()) }
    : null;
}

const REFERRAL_ATTEMPT_AUDIT_COL = 'growthReferralAttempts';
const MAX_FAILED_CLAIMS_PER_HOUR = 10;

/** Records a failed or suspicious claim. Stores only a short hash of the code, never contact details. Best effort. */
async function auditReferralAttempt(uid: string, code: string, outcome: string): Promise<void> {
  await db
    .collection(REFERRAL_ATTEMPT_AUDIT_COL)
    .add({ uid, codeHash: sha256Short(code), outcome, at: Date.now() })
    .catch(() => undefined);
}

/** Too many failed claims from one account in the last hour: stop guessing codes. */
async function tooManyFailedClaims(uid: string, nowMs = Date.now()): Promise<boolean> {
  // Every attempt of this account (was: any 60, so an account with more than 60 attempts could hide its recent ones).
  let docs: FirebaseFirestore.QueryDocumentSnapshot[];
  try {
    docs = await collectAll(db.collection(REFERRAL_ATTEMPT_AUDIT_COL).where('uid', '==', uid), { label: 'referral-attempts-of-uid', ceiling: 5000 });
  } catch (err) {
    if (err instanceof ScanCeilingExceeded) return true; // a runaway number of attempts is abuse: block
    return false;
  }
  return docs.filter((d) => Number(d.data().at) > nowMs - 3_600_000).length >= MAX_FAILED_CLAIMS_PER_HOUR;
}

/** What a new passenger receives from a referral, phrased only from the live configuration. */
export function passengerReferralRewardSummary(cfg: GrowthProgramConfig): string | null {
  if (!cfg.passengerReferralEnabled || cfg.passengerReferralTripLimit <= 0 || cfg.passengerReferralPercent <= 0) return null;
  const methods = cfg.passengerReferralAllowedMethods.map((m) => (m === 'PAYSHAP' ? 'PayShap' : m === 'ELITE_PAY' ? 'Elite Pay' : m.toLowerCase().replace(/_/g, ' ')));
  const via = methods.length ? ` paid by ${methods.join(' or ')}` : '';
  const trips = cfg.passengerReferralTripLimit === 1 ? 'your first eligible ride' : `your first ${cfg.passengerReferralTripLimit} eligible rides`;
  return `${cfg.passengerReferralPercent}% off ${trips}${via}.`;
}

/**
 * Registration-time check. Says only whether the code exists and what the configured welcome reward is —
 * never who owns it. Attribution happens after sign-up through claimGrowthReferralCode.
 */
export async function validateReferralCodeForSignup(raw: unknown): Promise<{
  valid: boolean;
  code: string;
  reason?: string;
  message: string;
  rewardSummary: string | null;
}> {
  const code = normalizeReferralCode(raw);
  const invalid = { valid: false, code, reason: 'INVALID', message: "This code isn't valid. Check it, or continue without a code.", rewardSummary: null as string | null };
  if (!isReferralCodeFormat(code)) return invalid;
  const owner = await referrerOfCode(code);
  if (!owner) return invalid;
  if (owner.state === 'EXPIRED') return { ...invalid, reason: 'EXPIRED', message: 'This code has expired. You can continue without a code.' };
  if (owner.state === 'DISABLED') return { ...invalid, reason: 'DISABLED', message: 'This code is no longer active. You can continue without a code.' };
  if (owner.state === 'NOT_STARTED') return { ...invalid, reason: 'NOT_STARTED', message: 'This code is not active yet. You can continue without a code.' };
  // An Admin-issued reference code never carries a benefit, so never describe one.
  const rewardSummary = owner.attributionOnly ? null : passengerReferralRewardSummary(await getGrowthConfig());
  return {
    valid: true,
    code,
    message: rewardSummary ? `Code accepted. ${rewardSummary}` : 'Code accepted.',
    rewardSummary,
  };
}

export async function getOrCreateGrowthReferralCode(uid: string, role: 'DRIVER' | 'PASSENGER') {
  const code = buildReferralCode(uid, role);
  const ref = db.collection(REF_CODES_COL).doc(code);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      code,
      uid,
      role,
      link: `https://elitego.app/r/${code}`,
      appLink: `elitego://r/${code}`,
      createdAt: Date.now(),
    });
  }
  if (role === 'DRIVER') {
    await db.collection('referralCodes').doc(code).set({ driverUid: uid, code, createdAt: Date.now() }, { merge: true });
  }
  return {
    code,
    uid,
    role,
    referralLink: `https://elitego.app/r/${code}`,
    appLink: `elitego://r/${code}`,
  };
}

async function notifyDriverGrowthSafely(params: {
  uid: string;
  eventType: 'GROWTH_REWARD' | 'DRIVER_CARE_ALERT';
  idempotencyKey: string;
  title: string;
  body: string;
  nowMs?: number;
}) {
  const userSnap = await db.collection('users').doc(params.uid).get().catch(() => null);
  const userData = userSnap?.data() ?? {};
  const driving = await isDriverActivelyDriving(params.uid, userData).catch(() => false);
  if (driving) {
    return deferNotificationForDriving({
      uid: params.uid,
      recipientRole: 'DRIVER',
      payload: { title: params.title, body: params.body },
      options: {
        eventType: params.eventType,
        idempotencyKey: params.idempotencyKey,
        nowMs: params.nowMs,
      },
      reason: 'ACTIVE_DRIVING',
    });
  }
  return sendNotificationToUser(
    params.uid,
    'DRIVER',
    { title: params.title, body: params.body },
    {
      eventType: params.eventType,
      idempotencyKey: params.idempotencyKey,
      nowMs: params.nowMs,
    }
  );
}

/**
 * Claim of an Admin-issued reference code. Records the attribution (one per account, ever) and stops there: no wallet,
 * no passenger discount, no referrer reward, no notification about a reward. The referral row is marked `attributionOnly`
 * so every reward processor skips it.
 */
async function claimAttributionOnlyCode(args: {
  code: string;
  owner: CodeOwner;
  params: { newUserUid: string; newUserRole: 'DRIVER' | 'PASSENGER' | 'TAXI_DRIVER' | 'FLEET_OWNER' };
}): Promise<{ status: 'REGISTERED' | 'INELIGIBLE' | 'DUPLICATE'; message: string; referralId?: string }> {
  const { code, owner, params } = args;
  if (owner.allowedTypes && owner.allowedTypes.length > 0 && !owner.allowedTypes.includes(params.newUserRole)) {
    await auditReferralAttempt(params.newUserUid, code, 'TYPE_NOT_ALLOWED');
    return { status: 'INELIGIBLE', message: 'This code cannot be applied to this type of account.' };
  }
  const existing = await db.collection(REFERRALS_COL).where('referredUid', '==', params.newUserUid).limit(1).get();
  if (!existing.empty) return { status: 'DUPLICATE', message: 'This account already has a referral attribution.' };
  if (params.newUserRole === 'PASSENGER') {
    const windowCheck = await passengerClaimWindow(params.newUserUid);
    if (!windowCheck.ok) return { status: 'INELIGIBLE', message: windowCheck.message };
  }
  const now = Date.now();
  const referralId = sha256Short(`admin-code:${code}:${params.newUserUid}`);
  const attributionRef = db.collection(REFERRAL_ATTRIBUTIONS_COL).doc(params.newUserUid);
  const created = await db.runTransaction(async (tx) => {
    if ((await tx.get(attributionRef)).exists) return false;
    tx.create(attributionRef, {
      referredUid: params.newUserUid,
      referralId,
      referrerUid: null,
      referralCode: code,
      attributionOnly: true,
      source: 'REGISTRATION',
      createdAt: now,
    });
    tx.set(db.collection(REFERRALS_COL).doc(referralId), {
      referralId,
      referrerUid: null,
      referrerRole: 'ADMIN_ISSUED',
      referredUid: params.newUserUid,
      referredRole: params.newUserRole,
      referralCode: code,
      attributionOnly: true,
      status: 'ATTRIBUTION_ONLY',
      referredCompletedTrips: 0,
      targetTrips: 0,
      rewardUnlocked: false,
      rewardPaid: false,
      fraudFlagged: false,
      fraudReason: null,
      createdAt: now,
      updatedAt: now,
    });
    return true;
  });
  if (!created) return { status: 'DUPLICATE', message: 'This account already has a referral attribution.' };
  return { status: 'REGISTERED', referralId, message: 'Reference code recorded. It does not change your documents, fees or approval.' };
}

export async function claimGrowthReferralCode(params: {
  newUserUid: string;
  /** TAXI_DRIVER / FLEET_OWNER are recorded for attribution only: no reward programme exists for them. */
  newUserRole: 'DRIVER' | 'PASSENGER' | 'TAXI_DRIVER' | 'FLEET_OWNER';
  referralCode: string;
  deviceFingerprint?: string;
  phone?: string;
  email?: string;
}): Promise<{
  status: 'REGISTERED' | 'INVALID' | 'EXPIRED' | 'DISABLED' | 'NOT_STARTED' | 'REJECTED_SELF' | 'DUPLICATE' | 'BLOCKED_FRAUD' | 'INELIGIBLE' | 'TOO_MANY_ATTEMPTS';
  message: string;
  referralId?: string;
}> {
  const code = normalizeReferralCode(params.referralCode);
  if (await tooManyFailedClaims(params.newUserUid)) {
    return { status: 'TOO_MANY_ATTEMPTS', message: 'Too many unsuccessful code attempts. Please try again later or continue without a code.' };
  }
  if (!isReferralCodeFormat(code)) {
    await auditReferralAttempt(params.newUserUid, code, 'INVALID_FORMAT');
    return { status: 'INVALID', message: 'Referral code not found.' };
  }
  const owner = await referrerOfCode(code);
  if (!owner) {
    await auditReferralAttempt(params.newUserUid, code, 'INVALID');
    return { status: 'INVALID', message: 'Referral code not found.' };
  }
  if (owner.state === 'EXPIRED') {
    await auditReferralAttempt(params.newUserUid, code, 'EXPIRED');
    return { status: 'EXPIRED', message: 'This referral code has expired.' };
  }
  if (owner.state === 'DISABLED') {
    await auditReferralAttempt(params.newUserUid, code, 'DISABLED');
    return { status: 'DISABLED', message: 'This referral code is no longer active.' };
  }
  if (owner.state === 'NOT_STARTED') {
    await auditReferralAttempt(params.newUserUid, code, 'NOT_STARTED');
    return { status: 'NOT_STARTED', message: 'This referral code is not active yet.' };
  }
  if (owner.attributionOnly) {
    return claimAttributionOnlyCode({ code, owner, params });
  }
  const referrerUid = owner.uid;
  const referrerRole = owner.role;
  if (referrerUid === params.newUserUid) {
    await auditReferralAttempt(params.newUserUid, code, 'SELF_REFERRAL');
    return { status: 'REJECTED_SELF', message: 'Self-referrals are not permitted.' };
  }

  const existing = await db.collection(REFERRALS_COL).where('referredUid', '==', params.newUserUid).limit(1).get();
  if (!existing.empty) {
    return { status: 'DUPLICATE', message: 'This account already has a referral attribution.' };
  }
  if (params.newUserRole === 'PASSENGER') {
    const windowCheck = await passengerClaimWindow(params.newUserUid);
    if (!windowCheck.ok) return { status: 'INELIGIBLE', message: windowCheck.message };
  }

  // Fraud check: device/phone/email match with referrer or shared signal
  const [refUserSnap, newUserSnap] = await Promise.all([
    db.collection('users').doc(referrerUid).get(),
    db.collection('users').doc(params.newUserUid).get(),
  ]);
  const rUser = refUserSnap.data() ?? {};
  const nUser = newUserSnap.data() ?? {};

  // The client states which kind of account is claiming. The stored account type wins: a driver claiming as a passenger
  // (or the reverse) would be attributed to the wrong reward programme.
  const storedRole = String(nUser.role || '').toUpperCase();
  if ((storedRole === 'DRIVER' || storedRole === 'PASSENGER') && (params.newUserRole === 'DRIVER' || params.newUserRole === 'PASSENGER') && storedRole !== params.newUserRole) {
    await auditReferralAttempt(params.newUserUid, code, 'ROLE_MISMATCH');
    return { status: 'INELIGIBLE', message: 'This code cannot be applied to this type of account.' };
  }

  const rPhone = String(rUser.phoneE164 || rUser.phone || '').trim();
  const nPhone = String(params.phone || nUser.phoneE164 || nUser.phone || '').trim();
  const rDevice = String(rUser.deviceFingerprint || '').trim();
  const nDevice = String(params.deviceFingerprint || nUser.deviceFingerprint || '').trim();
  const rEmail = String(rUser.email || '').trim().toLowerCase();
  const nEmail = String(params.email || nUser.email || '').trim().toLowerCase();

  let fraudReason: string | null = null;
  if (rPhone && nPhone && rPhone === nPhone) fraudReason = 'Shared phone number with referrer';
  else if (rDevice && nDevice && rDevice === nDevice) fraudReason = 'Shared device fingerprint with referrer';
  else if (rEmail && nEmail && rEmail === nEmail) fraudReason = 'Shared email address with referrer';

  const cfg = await getGrowthConfig();
  const referralId = sha256Short(`${referrerUid}:${params.newUserUid}`);
  const now = Date.now();
  const isDriverApproved =
    params.newUserRole === 'DRIVER' && nUser.verificationStatus === 'APPROVED';

  const status: DriverReferralLifecycleStatus = fraudReason
    ? 'BLOCKED_FRAUD'
    : params.newUserRole === 'DRIVER'
      ? isDriverApproved
        ? 'APPROVED'
        : 'VERIFICATION_PENDING'
      : 'REGISTERED';

  // One attribution per account, ever: the lock document is created in the same transaction as the referral.
  const attributionRef = db.collection(REFERRAL_ATTRIBUTIONS_COL).doc(params.newUserUid);
  const attributed = await db.runTransaction(async (tx) => {
    if ((await tx.get(attributionRef)).exists) return false;
    tx.create(attributionRef, {
      referredUid: params.newUserUid,
      referralId,
      referrerUid,
      referralCode: code,
      source: 'REGISTRATION',
      createdAt: now,
    });
    tx.set(db.collection(REFERRALS_COL).doc(referralId), {
      referralId,
      referrerUid,
      referrerRole,
      referredUid: params.newUserUid,
      referredRole: params.newUserRole,
      referralCode: code,
      status,
      referredCompletedTrips: 0,
      targetTrips: params.newUserRole === 'DRIVER' ? cfg.driverReferralTripTarget : 1,
      rewardUnlocked: false,
      rewardPaid: false,
      fraudFlagged: !!fraudReason,
      fraudReason,
      createdAt: now,
      updatedAt: now,
    });
    return true;
  });
  if (!attributed) {
    return { status: 'DUPLICATE', message: 'This account already has a referral attribution.' };
  }

  if (fraudReason) {
    await db.collection('admin_audit_logs').add({
      action: 'GROWTH_REFERRAL_FRAUD_BLOCKED',
      referralId,
      referrerUid,
      referredUid: params.newUserUid,
      reason: fraudReason,
      timestamp: FieldValue.serverTimestamp(),
    });
    return {
      status: 'BLOCKED_FRAUD',
      referralId,
      message: 'Referral flagged by fraud checks and will not receive rewards.',
    };
  }

  // Passenger referral immediately grants configurable 30% x 3 trips discount if referred user is PASSENGER
  if (params.newUserRole === 'PASSENGER' && cfg.passengerReferralEnabled) {
    await getOrCreatePassengerGrowthProfile(params.newUserUid, {
      deviceFingerprint: params.deviceFingerprint,
      phone: params.phone,
      email: params.email,
    }, cfg);
    await db.collection(PAX_PROFILES_COL).doc(params.newUserUid).set(
      {
        referralTripsLimit: cfg.passengerReferralTripLimit,
        referredByUid: referrerUid,
        updatedAt: now,
      },
      { merge: true }
    );
    await sendNotificationToUser(
      params.newUserUid,
      'PASSENGER',
      {
        title: 'Referral Reward Unlocked',
        body: `Your friend invited you to Elite Go! Enjoy ${cfg.passengerReferralPercent}% off your next ${cfg.passengerReferralTripLimit} eligible trips. Travel more, save more.`,
      },
      {
        eventType: 'PROMOTION_UPDATE',
        idempotencyKey: `pax-ref-${referralId}`,
      }
    ).catch(() => {});
  }

  return {
    status: 'REGISTERED',
    referralId,
    message:
      params.newUserRole === 'DRIVER'
        ? 'Driver referral registered. Verification and 50 eligible trips required to unlock the 2% card reward.'
        : params.newUserRole === 'PASSENGER'
          ? 'Passenger referral reward activated.'
          : 'Reference code recorded. It does not change your documents, fees or approval.',
  };
}

// ─── Passenger Quote & Trip Promo Hooks ─────────────────────────────────────

/** Remaining automatic promotions on a growth profile. Shared by quotes, booking and the promotions list. */
export function growthRemainingOf(p: GrowthPassengerProfile) {
  return {
    welcomeElitePayRemaining: Math.max(
      0,
      (p.welcomeElitePayLimit || 0) - (p.welcomeElitePayUsed || 0) - (p.welcomeElitePayHeld || 0)
    ),
    welcomeCardRemaining: Math.max(0, (p.welcomeCardLimit || 0) - (p.welcomeCardUsed || 0) - (p.welcomeCardHeld || 0)),
    welcomeCashRemaining: Math.max(0, (p.welcomeCashLimit || 0) - (p.welcomeCashUsed || 0) - (p.welcomeCashHeld || 0)),
    referralRemaining: Math.max(0, (p.referralTripsLimit || 0) - (p.referralTripsUsed || 0) - (p.referralTripsHeld || 0)),
    fraudBlocked: p.fraudFlagged === true || (p.cancelAbuseCount || 0) >= 5,
  };
}

/** Best automatic (welcome / referral / loyalty) discount for one fare and payment channel. Pure. */
export function growthDiscountFromProfile(
  p: GrowthPassengerProfile,
  cfg: GrowthProgramConfig,
  fareCents: number,
  channel: GrowthPaymentChannel,
  nowMs = Date.now()
): PassengerDiscountEvaluation {
  const r = growthRemainingOf(p);
  return evaluatePassengerBestDiscount({
    originalFareCents: fareCents,
    paymentChannel: channel,
    welcomeElitePayRemaining: r.welcomeElitePayRemaining,
    welcomeCardRemaining: r.welcomeCardRemaining,
    welcomeCashRemaining: r.welcomeCashRemaining,
    welcomeExpiresAtMs: p.welcomeExpiresAtMs,
    referralRemaining: r.referralRemaining,
    loyaltyVoucherCents: p.availableVoucherCents,
    fraudBlocked: r.fraudBlocked,
    nowMs,
    config: cfg,
  });
}

export async function evaluatePassengerPromoForQuote(params: {
  passengerUid: string;
  fareCents: number;
  paymentChannel?: GrowthPaymentChannel;
}): Promise<{
  bestPromo: PassengerDiscountEvaluation;
  welcomeElitePayRemaining: number;
  welcomeCardRemaining: number;
  welcomeCashRemaining: number;
  referralRemaining: number;
  cardPreview: PassengerDiscountEvaluation;
  cashPreview: PassengerDiscountEvaluation;
  elitePayPreview: PassengerDiscountEvaluation;
}> {
  const cfg = await getGrowthConfig();
  const profile = await getOrCreatePassengerGrowthProfile(params.passengerUid, undefined, cfg);
  const { welcomeElitePayRemaining, welcomeCardRemaining, welcomeCashRemaining, referralRemaining } =
    growthRemainingOf(profile);
  const evalFor = (ch: GrowthPaymentChannel) => growthDiscountFromProfile(profile, cfg, params.fareCents, ch);

  const cardPreview = evalFor('CARD');
  const cashPreview = evalFor('CASH');
  const elitePayPreview = evalFor('ELITE_PAY');
  const ranked = [cardPreview, cashPreview, elitePayPreview].sort((a, b) => b.discountCents - a.discountCents);
  const bestPromo = params.paymentChannel ? evalFor(params.paymentChannel) : ranked[0];

  return {
    bestPromo,
    welcomeElitePayRemaining,
    welcomeCardRemaining,
    welcomeCashRemaining,
    referralRemaining,
    cardPreview,
    cashPreview,
    elitePayPreview,
  };
}

export async function reservePassengerPromoForTrip(params: {
  tripId: string;
  passengerUid: string;
  originalFareCents: number;
  paymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  paymentProvider: 'CARD' | 'PAYSHAP' | null;
}): Promise<PassengerDiscountEvaluation> {
  const cfg = await getGrowthConfig();
  const channel = resolveGrowthPaymentChannel(params.paymentMethod, params.paymentProvider);
  await getOrCreatePassengerGrowthProfile(params.passengerUid, undefined, cfg);

  const profileRef = db.collection(PAX_PROFILES_COL).doc(params.passengerUid);
  const resRef = db.collection(PROMO_RESERVATIONS_COL).doc(params.tripId);

  return db.runTransaction(async (tx) => {
    const existingRes = await tx.get(resRef);
    if (existingRes.exists) {
      return existingRes.data()!.evaluation as PassengerDiscountEvaluation;
    }

    const pSnap = await tx.get(profileRef);
    const p = pSnap.data() as GrowthPassengerProfile;
    const evaluation = growthDiscountFromProfile(p, cfg, params.originalFareCents, channel);

    if (evaluation.eligible && evaluation.discountCents > 0) {
      const updates: Record<string, unknown> = { updatedAt: Date.now() };
      if (evaluation.promoKind === 'PASSENGER_WELCOME_ELITE_PAY') {
        updates.welcomeElitePayHeld = (p.welcomeElitePayHeld || 0) + 1;
      } else if (evaluation.promoKind === 'PASSENGER_WELCOME_CARD') {
        updates.welcomeCardHeld = (p.welcomeCardHeld || 0) + 1;
      } else if (evaluation.promoKind === 'PASSENGER_WELCOME_CASH') {
        updates.welcomeCashHeld = (p.welcomeCashHeld || 0) + 1;
      } else if (evaluation.promoKind === 'PASSENGER_REFERRAL') {
        updates.referralTripsHeld = (p.referralTripsHeld || 0) + 1;
      } else if (evaluation.promoKind === 'PASSENGER_LOYALTY_VOUCHER') {
        updates.availableVoucherCents = Math.max(0, (p.availableVoucherCents || 0) - evaluation.discountCents);
      }
      tx.set(profileRef, updates, { merge: true });
      tx.set(resRef, {
        tripId: params.tripId,
        passengerUid: params.passengerUid,
        status: 'HELD',
        evaluation,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }

    return evaluation;
  });
}

export interface HeldGrowthPromoRead {
  resRef: FirebaseFirestore.DocumentReference;
  res: FirebaseFirestore.DocumentData | null;
  profileRef: FirebaseFirestore.DocumentReference | null;
  profile: GrowthPassengerProfile | null;
}

/** Transaction read phase for re-pricing a held automatic promotion after the agreed fare changes. */
export async function readHeldGrowthPromoInTx(tx: FirebaseFirestore.Transaction, tripId: string): Promise<HeldGrowthPromoRead> {
  const resRef = db.collection(PROMO_RESERVATIONS_COL).doc(tripId);
  const snap = await tx.get(resRef);
  const res = snap.exists && snap.data()!.status === 'HELD' ? snap.data()! : null;
  if (!res) return { resRef, res: null, profileRef: null, profile: null };
  const profileRef = db.collection(PAX_PROFILES_COL).doc(String(res.passengerUid));
  const pSnap = await tx.get(profileRef);
  return { resRef, res, profileRef, profile: (pSnap.data() as GrowthPassengerProfile) ?? null };
}

/**
 * Transaction write phase. Percentage promotions are recomputed on the new fare with the same caps;
 * a loyalty voucher never takes more than was held, and any unused part goes back to the passenger.
 */
export function applyHeldGrowthPromoRepriceInTx(
  tx: FirebaseFirestore.Transaction,
  read: HeldGrowthPromoRead,
  newFareCents: number,
  cfg: GrowthProgramConfig,
  nowMs = Date.now()
): { discountCents: number; fundingSource: string | null } | null {
  if (!read.res) return null;
  const ev = read.res.evaluation as PassengerDiscountEvaluation;
  const fare = Math.max(0, Math.floor(newFareCents));
  let discountCents = 0;
  const update: Record<string, unknown> = { updatedAt: nowMs };
  if (ev.promoKind === 'PASSENGER_LOYALTY_VOUCHER') {
    const held = typeof read.res.heldVoucherCents === 'number' ? read.res.heldVoucherCents : ev.discountCents;
    discountCents = Math.min(held, fare);
    const returned = held - discountCents;
    if (returned > 0 && read.profileRef && read.profile) {
      tx.set(read.profileRef, { availableVoucherCents: (read.profile.availableVoucherCents || 0) + returned, updatedAt: nowMs }, { merge: true });
    }
    update.heldVoucherCents = discountCents;
  } else {
    const maxPerTripCents =
      ev.promoKind === 'PASSENGER_REFERRAL' ? cfg.passengerReferralMaxDiscountCents : cfg.passengerWelcomeMaxDiscountCents;
    discountCents = Math.min(fare, computeBoundedPercentCents({ baseCents: fare, percent: ev.discountPercent, maxPerTripCents }));
  }
  update.evaluation = {
    ...ev,
    originalFareCents: fare,
    discountCents,
    finalFareCents: fare - discountCents,
    platformFundedCents: discountCents,
  };
  tx.set(read.resRef, update, { merge: true });
  return { discountCents, fundingSource: ev.fundingSource };
}

export async function releasePassengerPromoOnCancel(tripId: string): Promise<void> {
  const resRef = db.collection(PROMO_RESERVATIONS_COL).doc(tripId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(resRef);
    if (!snap.exists) return;
    const data = snap.data()!;
    if (data.status !== 'HELD') return;
    const ev = data.evaluation as PassengerDiscountEvaluation;
    const profileRef = db.collection(PAX_PROFILES_COL).doc(String(data.passengerUid));
    const pSnap = await tx.get(profileRef);
    if (pSnap.exists) {
      const p = pSnap.data() as GrowthPassengerProfile;
      const updates: Record<string, unknown> = {
        cancelAbuseCount: (p.cancelAbuseCount || 0) + 1,
        updatedAt: Date.now(),
      };
      if (ev.promoKind === 'PASSENGER_WELCOME_ELITE_PAY') {
        updates.welcomeElitePayHeld = Math.max(0, (p.welcomeElitePayHeld || 0) - 1);
      } else if (ev.promoKind === 'PASSENGER_WELCOME_CARD') {
        updates.welcomeCardHeld = Math.max(0, (p.welcomeCardHeld || 0) - 1);
      } else if (ev.promoKind === 'PASSENGER_WELCOME_CASH') {
        updates.welcomeCashHeld = Math.max(0, (p.welcomeCashHeld || 0) - 1);
      } else if (ev.promoKind === 'PASSENGER_REFERRAL') {
        updates.referralTripsHeld = Math.max(0, (p.referralTripsHeld || 0) - 1);
      } else if (ev.promoKind === 'PASSENGER_LOYALTY_VOUCHER') {
        updates.availableVoucherCents = (p.availableVoucherCents || 0) + ev.discountCents;
      }
      tx.set(profileRef, updates, { merge: true });
    }
    tx.set(resRef, { status: 'RELEASED', updatedAt: Date.now() }, { merge: true });
  });
}

function writeGrowthTxInTx(
  tx: FirebaseFirestore.Transaction,
  alreadyExists: boolean,
  params: {
    idempotencyKey: string;
    uid: string;
    role: 'DRIVER' | 'PASSENGER';
    type: GrowthTransaction['type'];
    amountCents: number;
    fundingSource: string;
    paymentStatus: GrowthTransaction['paymentStatus'];
    tripId?: string | null;
    campaignId?: string | null;
    relatedTransactionId?: string | null;
    calculation: Record<string, unknown>;
    auditNote: string;
    nowMs: number;
  }
): GrowthTransaction | null {
  if (alreadyExists) return null;
  const txId = sha256Short(params.idempotencyKey);
  const txRef = db.collection(TX_COL).doc(txId);
  const record: GrowthTransaction = {
    transactionId: txId,
    transactionRef: `EGW-${txId.slice(0, 10).toUpperCase()}`,
    uid: params.uid,
    role: params.role,
    type: params.type,
    amountCents: params.amountCents,
    currency: 'ZAR',
    fundingSource: params.fundingSource,
    paymentStatus: params.paymentStatus,
    tripId: params.tripId ?? null,
    campaignId: params.campaignId ?? null,
    relatedTransactionId: params.relatedTransactionId ?? null,
    calculation: params.calculation,
    auditNote: params.auditNote,
    createdAt: params.nowMs,
    reversedAt: null,
  };
  tx.create(txRef, record);
  return record;
}

async function createGrowthTxInTx(
  tx: FirebaseFirestore.Transaction,
  params: {
    idempotencyKey: string;
    uid: string;
    role: 'DRIVER' | 'PASSENGER';
    type: GrowthTransaction['type'];
    amountCents: number;
    fundingSource: string;
    paymentStatus: GrowthTransaction['paymentStatus'];
    tripId?: string | null;
    campaignId?: string | null;
    relatedTransactionId?: string | null;
    calculation: Record<string, unknown>;
    auditNote: string;
    nowMs: number;
  }
): Promise<GrowthTransaction | null> {
  const txId = sha256Short(params.idempotencyKey);
  const txRef = db.collection(TX_COL).doc(txId);
  const existing = await tx.get(txRef);
  return writeGrowthTxInTx(tx, existing.exists, params);
}

export async function finalizePassengerPromoAndLoyaltyOnComplete(params: {
  tripId: string;
  passengerUid: string;
  driverUid: string;
  finalFareCents: number;
  paymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  paymentProvider: 'CARD' | 'PAYSHAP' | null;
  nowMs?: number;
}): Promise<void> {
  if (isExcludedFromBusinessReporting(params.tripId)) return;
  const nowMs = params.nowMs ?? Date.now();
  const cfg = await getGrowthConfig();
  await getOrCreatePassengerGrowthProfile(params.passengerUid, undefined, cfg);

  const resRef = db.collection(PROMO_RESERVATIONS_COL).doc(params.tripId);
  const paxClaimRef = db.collection('growthPassengerTripClaims').doc(`${params.passengerUid}_${params.tripId}`);
  const profileRef = db.collection(PAX_PROFILES_COL).doc(params.passengerUid);
  const drvWalletRef = db.collection(WALLETS_COL).doc(params.driverUid);

  let loyaltyUnlockedMsg: string | null = null;
  let promoMsg: string | null = null;

  await db.runTransaction(async (tx) => {
    const paxPromoTxRef = db.collection(TX_COL).doc(sha256Short(`pax-promo:${params.tripId}`));
    const cashSubTxRef = db.collection(TX_COL).doc(sha256Short(`cash-subsidy:${params.tripId}`));
    const [claimSnap, pSnap, rSnap, wSnap, paxPromoTxSnap, cashSubTxSnap] = await Promise.all([
      tx.get(paxClaimRef),
      tx.get(profileRef),
      tx.get(resRef),
      tx.get(drvWalletRef),
      tx.get(paxPromoTxRef),
      tx.get(cashSubTxRef),
    ]);
    if (claimSnap.exists) return;

    const p = pSnap.data() as GrowthPassengerProfile;
    const nextCompleted = (p.completedEligibleTrips || 0) + 1;
    let availableVoucherCents = p.availableVoucherCents || 0;
    let availableVoucherCount = p.availableVoucherCount || 0;
    let totalSavingsCents = p.totalSavingsCents || 0;

    let welcomeElitePayUsed = p.welcomeElitePayUsed || 0;
    let welcomeElitePayHeld = p.welcomeElitePayHeld || 0;
    let welcomeCardUsed = p.welcomeCardUsed || 0;
    let welcomeCardHeld = p.welcomeCardHeld || 0;
    let welcomeCashUsed = p.welcomeCashUsed || 0;
    let welcomeCashHeld = p.welcomeCashHeld || 0;
    let referralTripsUsed = p.referralTripsUsed || 0;
    let referralTripsHeld = p.referralTripsHeld || 0;

    if (rSnap.exists && rSnap.data()!.status === 'HELD') {
      const ev = rSnap.data()!.evaluation as PassengerDiscountEvaluation;
      if (ev.discountCents > 0) {
        totalSavingsCents += ev.discountCents;
        const txType: GrowthTransaction['type'] =
          ev.promoKind === 'PASSENGER_WELCOME_ELITE_PAY'
            ? 'PASSENGER_WELCOME_ELITE_PAY'
            : ev.promoKind === 'PASSENGER_WELCOME_CARD'
              ? 'PASSENGER_WELCOME_CARD'
              : ev.promoKind === 'PASSENGER_WELCOME_CASH'
                ? 'PASSENGER_WELCOME_CASH'
                : ev.promoKind === 'PASSENGER_REFERRAL'
                  ? 'PASSENGER_REFERRAL_DISCOUNT'
                  : 'PASSENGER_LOYALTY_DISCOUNT';

        writeGrowthTxInTx(tx, paxPromoTxSnap.exists, {
          idempotencyKey: `pax-promo:${params.tripId}`,
          uid: params.passengerUid,
          role: 'PASSENGER',
          type: txType,
          amountCents: ev.discountCents,
          fundingSource: ev.fundingSource || 'ELITE_GO_PROMO_BUDGET',
          paymentStatus: 'APPLIED_TO_FARE',
          tripId: params.tripId,
          calculation: {
            originalFareCents: ev.originalFareCents,
            discountPercent: ev.discountPercent,
            discountCents: ev.discountCents,
            finalFareCents: ev.finalFareCents,
            paymentChannel: ev.paymentChannel,
          },
          auditNote: ev.reason,
          nowMs,
        });

        if (ev.promoKind === 'PASSENGER_WELCOME_ELITE_PAY') {
          welcomeElitePayUsed += 1;
          welcomeElitePayHeld = Math.max(0, welcomeElitePayHeld - 1);
          const rem = Math.max(0, (p.welcomeElitePayLimit || 0) - welcomeElitePayUsed);
          promoMsg = `You have ${rem} of your ${p.welcomeElitePayLimit || 0} Elite Pay welcome discounts remaining.`;
        } else if (ev.promoKind === 'PASSENGER_WELCOME_CARD') {
          welcomeCardUsed += 1;
          welcomeCardHeld = Math.max(0, welcomeCardHeld - 1);
          const rem = Math.max(0, p.welcomeCardLimit - welcomeCardUsed);
          promoMsg = `You have ${rem} of your ${p.welcomeCardLimit} card-trip welcome discounts remaining.`;
        } else if (ev.promoKind === 'PASSENGER_WELCOME_CASH') {
          welcomeCashUsed += 1;
          welcomeCashHeld = Math.max(0, welcomeCashHeld - 1);
          const rem = Math.max(0, p.welcomeCashLimit - welcomeCashUsed);
          promoMsg = `You have ${rem} of your ${p.welcomeCashLimit} cash-trip welcome discounts remaining.`;
        } else if (ev.promoKind === 'PASSENGER_REFERRAL') {
          referralTripsUsed += 1;
          referralTripsHeld = Math.max(0, referralTripsHeld - 1);
        }

        // Cash promo subsidy accounting: ensure driver does not absorb cash passenger discount.
        if (params.paymentMethod === 'CASH' && ev.platformFundedCents > 0) {
          writeGrowthTxInTx(tx, cashSubTxSnap.exists, {
            idempotencyKey: `cash-subsidy:${params.tripId}`,
            uid: params.driverUid,
            role: 'DRIVER',
            type: 'CASH_PROMO_DRIVER_SUBSIDY',
            amountCents: ev.platformFundedCents,
            fundingSource: ev.fundingSource || 'ELITE_GO_PROMO_BUDGET',
            paymentStatus: 'CREDITED_WALLET',
            tripId: params.tripId,
            calculation: {
              passengerDiscountCents: ev.discountCents,
              subsidyToDriverCents: ev.platformFundedCents,
            },
            auditNote: 'Platform funds cash-trip promotional discount so driver earnings remain whole.',
            nowMs,
          });
          if (wSnap.exists) {
            const w = wSnap.data() as GrowthDriverWallet;
            tx.set(
              drvWalletRef,
              {
                rewardWalletBalanceCents: (w.rewardWalletBalanceCents || 0) + ev.platformFundedCents,
                totalCashPromoSubsidiesCents: (w.totalCashPromoSubsidiesCents || 0) + ev.platformFundedCents,
                updatedAt: nowMs,
              },
              { merge: true }
            );
          } else {
            tx.set(drvWalletRef, {
              driverUid: params.driverUid,
              eligibleCompletedTrips: 0,
              newDriverRewardUnlocked: false,
              newDriverUnlockedAt: null,
              newDriverRewardExpiresAt: null,
              referralRewardUnlocked: false,
              referralUnlockedAt: null,
              loyaltyTier: 'BRONZE',
              rewardWalletBalanceCents: ev.platformFundedCents,
              fuelWalletBalanceCents: 0,
              totalNewDriverRewardsCents: 0,
              totalReferralRewardsCents: 0,
              totalCampaignRewardsCents: 0,
              totalFuelRewardsCents: 0,
              totalCashPromoSubsidiesCents: ev.platformFundedCents,
              nextRewardPayoutDate: nextMondayIso(nowMs),
              fraudFlagged: false,
              fraudReason: null,
              updatedAt: nowMs,
            });
          }
        }
      }
      tx.set(resRef, { status: 'CONSUMED', updatedAt: nowMs }, { merge: true });
    }

    // Elite Passenger Club milestones (every 10 trips / every 20 trips)
    if (nextCompleted > 0 && nextCompleted % 10 === 0) {
      const rewardCents =
        nextCompleted % 20 === 0
          ? Math.round((params.finalFareCents * cfg.passengerLoyaltyEvery20PercentOff) / 100) || cfg.passengerLoyaltyEvery10VoucherCents
          : cfg.passengerLoyaltyEvery10VoucherCents;
      availableVoucherCents += rewardCents;
      availableVoucherCount += 1;
      loyaltyUnlockedMsg = `Elite Passenger Club: You completed ${nextCompleted} trips and earned a R${(rewardCents / 100).toFixed(2)} loyalty voucher!`;
    }

    const loyaltyTier =
      nextCompleted >= 100 ? 'PLATINUM' : nextCompleted >= 40 ? 'GOLD' : nextCompleted >= 15 ? 'SILVER' : 'MEMBER';

    tx.set(
      profileRef,
      {
        completedEligibleTrips: nextCompleted,
        welcomeElitePayUsed,
        welcomeElitePayHeld,
        welcomeCardUsed,
        welcomeCardHeld,
        welcomeCashUsed,
        welcomeCashHeld,
        referralTripsUsed,
        referralTripsHeld,
        availableVoucherCents,
        availableVoucherCount,
        totalSavingsCents,
        loyaltyPoints: (p.loyaltyPoints || 0) + Math.max(1, Math.floor(params.finalFareCents / 100)),
        loyaltyTier,
        lastCompletedTripAt: nowMs,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    tx.create(paxClaimRef, {
      passengerUid: params.passengerUid,
      tripId: params.tripId,
      completedAt: nowMs,
    });
  });

  // Notify passenger (respecting preferences; deferred during quiet hours)
  if (promoMsg) {
    await sendNotificationToUser(
      params.passengerUid,
      'PASSENGER',
      {
        title: 'Welcome Promotion Update',
        body: promoMsg,
      },
      {
        eventType: 'PROMOTION_UPDATE',
        idempotencyKey: `pax-promo-rem-${params.tripId}`,
        tripId: params.tripId,
        nowMs,
      }
    ).catch(() => {});
  }
  if (loyaltyUnlockedMsg) {
    await sendNotificationToUser(
      params.passengerUid,
      'PASSENGER',
      {
        title: 'Elite Passenger Club Reward',
        body: loyaltyUnlockedMsg,
      },
      {
        eventType: 'GROWTH_REWARD',
        idempotencyKey: `pax-loyalty-${params.tripId}`,
        tripId: params.tripId,
        nowMs,
      }
    ).catch(() => {});
  }
}

export type PassengerFriendStatus =
  | 'INVITATION_SHARED'
  | 'REGISTRATION_COMPLETED'
  | 'FIRST_QUALIFYING_RIDE'
  | 'REWARD_PENDING'
  | 'REWARD_CREDITED'
  | 'BLOCKED';

function friendStatusOf(row: Record<string, unknown>): PassengerFriendStatus {
  if (row.fraudFlagged === true || row.status === 'BLOCKED_FRAUD') return 'BLOCKED';
  if (row.referrerRewardPaid === true || row.rewardPaid === true) return 'REWARD_CREDITED';
  if (row.referrerRewardPending === true) return 'REWARD_PENDING';
  if ((Number(row.referredCompletedTrips) || 0) > 0 || row.status === 'FIRST_RIDE_COMPLETED') {
    return 'FIRST_QUALIFYING_RIDE';
  }
  if (row.status === 'REGISTERED' || row.status === 'APPROVED' || row.status === 'COMPLETING_50_TRIPS') {
    return 'REGISTRATION_COMPLETED';
  }
  return 'INVITATION_SHARED';
}

/** Privacy-safe label: first name initial + month joined. Never exposes phone, email, or trip details. */
function friendLabelOf(referredUid: string, user: Record<string, unknown> | undefined, createdAt: number): {
  label: string;
  joinedMonth: string;
} {
  const rawName = String(user?.displayName || user?.firstName || user?.name || '').trim();
  const initial = rawName ? rawName.charAt(0).toUpperCase() : referredUid.slice(0, 1).toUpperCase();
  const joined = new Date(createdAt || Date.now());
  const joinedMonth = joined.toLocaleString('en-ZA', { month: 'short', year: 'numeric' });
  return { label: `Friend ${initial}`, joinedMonth };
}

/**
 * After a referred passenger's first qualifying completed ride, credit the referrer
 * with a configured ride voucher (if the programme is enabled). Idempotent per referral.
 * Never reveals the referred passenger's trip or payment details to the referrer.
 */
export async function processPassengerReferralMilestone(params: {
  tripId: string;
  passengerUid: string;
  finalFareCents: number;
  paymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  paymentProvider: 'CARD' | 'PAYSHAP' | null;
  trip?: Record<string, any> | null;
  nowMs?: number;
}): Promise<{ credited: boolean; reason: string }> {
  if (isExcludedFromBusinessReporting(params.tripId)) {
    return { credited: false, reason: 'excluded' };
  }
  const nowMs = params.nowMs ?? Date.now();
  const cfg = await getGrowthConfig();
  const referralSnap = await db
    .collection(REFERRALS_COL)
    .where('referredUid', '==', params.passengerUid)
    .where('referredRole', '==', 'PASSENGER')
    .limit(1)
    .get();
  if (referralSnap.empty) return { credited: false, reason: 'no_referral' };

  const referralRef = referralSnap.docs[0].ref;
  const referral = referralSnap.docs[0].data();
  if (referral.attributionOnly === true) return { credited: false, reason: 'attribution_only' };
  if (referral.fraudFlagged === true || referral.status === 'BLOCKED_FRAUD') {
    return { credited: false, reason: 'fraud_blocked' };
  }
  if (String(referral.referrerUid || '') === params.passengerUid) {
    return { credited: false, reason: 'self_referral' };
  }

  // Count this completed trip on the referral row even when the referrer reward is off.
  const priorCompleted = Number(referral.referredCompletedTrips) || 0;
  if (priorCompleted < 1) {
    await referralRef.set(
      {
        referredCompletedTrips: 1,
        firstQualifyingTripId: params.tripId,
        firstQualifyingTripAt: nowMs,
        status: referral.status === 'REGISTERED' ? 'FIRST_RIDE_COMPLETED' : referral.status,
        updatedAt: nowMs,
      },
      { merge: true }
    );
  }

  if (!cfg.passengerReferrerRewardEnabled) {
    return { credited: false, reason: 'programme_disabled' };
  }
  if (referral.referrerRewardPaid === true) {
    return { credited: false, reason: 'already_paid' };
  }

  const tripSnap = await db.collection('trips').doc(params.tripId).get();
  const tripDoc = tripSnap.exists ? ({ tripId: params.tripId, ...(tripSnap.data() || {}) } as Record<string, any>) : null;
  if (tripDoc?.passengerUid && String(tripDoc.passengerUid) !== params.passengerUid) {
    await referralRef.set(
      { referrerRewardPending: true, referrerRewardSkipReason: 'TRIP_MISMATCH', updatedAt: nowMs },
      { merge: true }
    );
    return { credited: false, reason: 'trip_mismatch' };
  }
  const eligibility = referralPaymentEligibility(tripDoc, params.tripId);
  if (!eligibility.ok) {
    await referralRef.set(
      {
        referrerRewardPending: true,
        referrerRewardSkipReason: eligibility.skipReason,
        referrerRewardEligibilityNote:
          eligibility.skipReason === 'AWAITING_CASH_COLLECTION'
            ? 'Awaiting verified cash collection. A completed trip is not proof of payment.'
            : 'Referral credit is not yet eligible.',
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { credited: false, reason: eligibility.reason };
  }
  const fareCents = Math.max(0, Math.floor(Number(tripDoc?.finalFareCents ?? 0)));
  if (fareCents < cfg.passengerReferrerMinFareCents) {
    await referralRef.set(
      { referrerRewardPending: true, referrerRewardSkipReason: 'MIN_FARE', updatedAt: nowMs },
      { merge: true }
    );
    return { credited: false, reason: 'min_fare' };
  }

  const rewardCents = Math.max(0, Math.floor(cfg.passengerReferrerRewardCents));
  if (rewardCents <= 0) return { credited: false, reason: 'zero_reward' };

  const referrerUid = String(referral.referrerUid);
  const referrerRole: 'DRIVER' | 'PASSENGER' = referral.referrerRole === 'DRIVER' ? 'DRIVER' : 'PASSENGER';
  const idempotencyKey = `pax-referrer-reward:${referral.referralId}`;
  const rewardTxId = sha256Short(idempotencyKey);
  const referrerProfileRef = db.collection(PAX_PROFILES_COL).doc(referrerUid);
  const budgetRef = referrerBudgetRef();

  // Ensure the passenger profile exists before the atomic credit (drivers keep rewards in growth tx only).
  if (referrerRole === 'PASSENGER') {
    await getOrCreatePassengerGrowthProfile(referrerUid, undefined, cfg);
  }

  let creditedAmount = 0;
  let skipReason: string | null = null;

  await db.runTransaction(async (tx) => {
    const [refSnap, txSnap, profileSnap, budgetSnap] = await Promise.all([
      tx.get(referralRef),
      tx.get(db.collection(TX_COL).doc(rewardTxId)),
      referrerRole === 'PASSENGER' ? tx.get(referrerProfileRef) : Promise.resolve(null),
      tx.get(budgetRef),
    ]);
    const live = refSnap.data() || {};
    if (live.referrerRewardPaid === true || txSnap.exists) {
      skipReason = 'already_paid';
      return;
    }

    const paidCount =
      referrerRole === 'PASSENGER'
        ? Number((profileSnap?.data() as GrowthPassengerProfile | undefined)?.referrerRewardsPaidCount) || 0
        : Number(live.referrerRewardsCreditedToReferrer) || 0;
    if (paidCount >= cfg.passengerReferrerMaxRewardsPerUser) {
      skipReason = 'per_user_cap';
      tx.set(
        referralRef,
        { referrerRewardPending: true, referrerRewardSkipReason: 'PER_USER_CAP', updatedAt: nowMs },
        { merge: true }
      );
      return;
    }

    const budgetCap = cfg.passengerReferrerBudgetCents;
    const spent = Number(budgetSnap.data()?.spentCents) || 0;
    if (budgetCap != null && spent + rewardCents > budgetCap) {
      skipReason = 'budget_exhausted';
      tx.set(
        referralRef,
        { referrerRewardPending: true, referrerRewardSkipReason: 'BUDGET', updatedAt: nowMs },
        { merge: true }
      );
      return;
    }

    writeGrowthTxInTx(tx, false, {
      idempotencyKey,
      uid: referrerUid,
      role: referrerRole,
      type: 'PASSENGER_REFERRER_REWARD',
      amountCents: rewardCents,
      fundingSource: 'ELITE_GO_PROMO_BUDGET',
      paymentStatus: 'CREDITED_WALLET',
      tripId: params.tripId,
      calculation: {
        referralId: referral.referralId,
        qualifyingFareCents: fareCents,
        rewardCents,
        tripId: params.tripId,
        cashCollectedAt: tripDoc?.cashCollectedAt ?? null,
        cashCollectedByUid: tripDoc?.cashCollectedByUid ?? null,
        paymentStatus: tripDoc?.paymentStatus ?? null,
        // Trip route and passenger identity of the friend are intentionally omitted.
      },
      auditNote: 'Ride credit for inviting a friend who completed their first qualifying ride.',
      nowMs,
    });

    if (referrerRole === 'PASSENGER' && profileSnap?.exists) {
      const p = profileSnap.data() as GrowthPassengerProfile;
      tx.set(
        referrerProfileRef,
        {
          availableVoucherCents: (p.availableVoucherCents || 0) + rewardCents,
          availableVoucherCount: (p.availableVoucherCount || 0) + 1,
          referrerRewardsPaidCount: paidCount + 1,
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }

    tx.set(budgetRef, { spentCents: spent + rewardCents, updatedAt: nowMs }, { merge: true });
    tx.set(
      referralRef,
      {
        referrerRewardPaid: true,
        referrerRewardPending: false,
        referrerRewardCents: rewardCents,
        referrerRewardTripId: params.tripId,
        referrerRewardAt: nowMs,
        referrerRewardSkipReason: null,
        rewardUnlocked: true,
        rewardPaid: true,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    creditedAmount = rewardCents;
  });

  if (creditedAmount > 0) {
    const zar = (creditedAmount / 100).toFixed(2);
    await sendNotificationToUser(
      referrerUid,
      referrerRole,
      {
        title: 'Referral reward credited',
        body: `A friend completed their first Elite Go ride. R${zar} ride credit is ready on your account.`,
      },
      {
        eventType: 'GROWTH_REWARD',
        idempotencyKey: `pax-referrer-notify-${referral.referralId}`,
        nowMs,
      }
    ).catch(() => {});
    return { credited: true, reason: 'credited' };
  }
  return { credited: false, reason: skipReason || 'skipped' };
}

// ─── Driver 50-Trip Reward + Referral 2% + Loyalty + Active Campaigns ───────

export async function processDriverTripGrowthOnComplete(params: {
  tripId: string;
  driverUid: string;
  finalFareCents: number;
  /** Locked driver net from trip financials when available (integer cents). */
  driverNetCents?: number | null;
  paymentMethod: 'CASH' | 'ELECTRONIC' | 'TOKENS';
  paymentProvider: 'CARD' | 'PAYSHAP' | 'ELITE_PAY' | null;
  serviceArea?: string | null;
  nowMs?: number;
}): Promise<{
  skipped?: boolean;
  eligibleTripsAfter: number;
  newDriverUnlockedNow: boolean;
  newDriverRewardCents: number;
  elitePayChampionUnlockedNow?: boolean;
  elitePayChampionRewardCents?: number;
  referralRewardCents: number;
  referralFlatRewardCents?: number;
  campaignRewardsCents: number;
}> {
  if (isExcludedFromBusinessReporting(params.tripId)) {
    return { skipped: true, eligibleTripsAfter: 0, newDriverUnlockedNow: false, newDriverRewardCents: 0, referralRewardCents: 0, campaignRewardsCents: 0 };
  }

  const nowMs = params.nowMs ?? Date.now();
  const cfg = await getGrowthConfig();
  const [driverSnap, workSummary] = await Promise.all([
    db.collection('users').doc(params.driverUid).get(),
    getWorkSessionSummary(params.driverUid).catch(() => null),
  ]);
  const driverData = driverSnap.data() ?? {};
  const isVerified = !cfg.newDriverRequireVerified || driverData.verificationStatus === 'APPROVED';
  const driverOverWorkCap = workSummary ? workSummary.warnings.some((w) => w.includes('Rest')) || !workSummary.canReceiveNewOffers : false;

  await getOrCreateDriverGrowthWallet(params.driverUid, cfg);

  const walletRef = db.collection(WALLETS_COL).doc(params.driverUid);
  const claimRef = db.collection(TRIP_CLAIMS_COL).doc(`${params.driverUid}_${params.tripId}`);

  // Also check if this driver was referred by someone
  const referredSnap = await db.collection(REFERRALS_COL).where('referredUid', '==', params.driverUid).limit(1).get();
  // An Admin-issued reference code is attribution only: it never feeds a referrer reward.
  const referralDoc = referredSnap.empty || referredSnap.docs[0].data().attributionOnly === true ? null : referredSnap.docs[0];
  const paymentChannel = resolveGrowthPaymentChannel(params.paymentMethod, params.paymentProvider);
  const cardEligible = isEligibleCardRewardTrip(params.paymentMethod, params.paymentProvider);
  const elitePayEligible = isEligibleElitePayRewardTrip(params.paymentMethod, params.paymentProvider);
  const cardBonusBaseCents = resolveBonusBaseCents({
    grossFareCents: params.finalFareCents,
    driverNetCents: params.driverNetCents,
    bonusBase: cfg.newDriverBonusBase,
  });
  const elitePayBonusBaseCents = resolveBonusBaseCents({
    grossFareCents: params.finalFareCents,
    driverNetCents: params.driverNetCents,
    bonusBase: cfg.elitePayChampionBonusBase,
  });

  const txResult = await db.runTransaction(async (tx) => {
    const newDrvTxRef = db.collection(TX_COL).doc(sha256Short(`card-champ:${params.tripId}`));
    const eliteTxRef = db.collection(TX_COL).doc(sha256Short(`elite-pay-champ:${params.tripId}`));
    const refDrvTxRef = db.collection(TX_COL).doc(sha256Short(`drv-ref-2pct:${params.tripId}`));
    // Mid-month may unlock up to 3 tiers on one trip; pre-read potential refs for Firestore txn rules.
    const windowKeyPreview = midMonthWindowKey(nowMs);
    const midBronzeRef = db.collection(TX_COL).doc(sha256Short(`mid-month:${params.driverUid}:${windowKeyPreview}:BRONZE`));
    const midSilverRef = db.collection(TX_COL).doc(sha256Short(`mid-month:${params.driverUid}:${windowKeyPreview}:SILVER`));
    const midGoldRef = db.collection(TX_COL).doc(sha256Short(`mid-month:${params.driverUid}:${windowKeyPreview}:GOLD`));
    const [existingClaim, wSnap, newDrvTxSnap, eliteTxSnap, refDrvTxSnap, midBronzeSnap, midSilverSnap, midGoldSnap] =
      await Promise.all([
        tx.get(claimRef),
        tx.get(walletRef),
        tx.get(newDrvTxRef),
        tx.get(eliteTxRef),
        tx.get(refDrvTxRef),
        tx.get(midBronzeRef),
        tx.get(midSilverRef),
        tx.get(midGoldRef),
      ]);
    if (existingClaim.exists) {
      const prev = existingClaim.data()!;
      return {
        alreadyClaimed: true,
        eligibleTripsAfter: prev.eligibleTripsAfter ?? 0,
        newDriverUnlockedNow: false,
        newDriverRewardCents: prev.newDriverRewardCents ?? 0,
        elitePayChampionUnlockedNow: false,
        elitePayChampionRewardCents: prev.elitePayChampionRewardCents ?? 0,
        referralRewardCents: prev.referralRewardCents ?? 0,
        loyaltyUpgradedTo: null as DriverLoyaltyTier | null,
      };
    }

    const w = wSnap.data() as GrowthDriverWallet;
    if (w.fraudFlagged) {
      tx.create(claimRef, {
        driverUid: params.driverUid,
        tripId: params.tripId,
        eligibleTripsAfter: w.eligibleCompletedTrips ?? 0,
        newDriverRewardCents: 0,
        elitePayChampionRewardCents: 0,
        referralRewardCents: 0,
        skippedReason: 'FRAUD_FLAGGED',
        createdAt: nowMs,
      });
      return {
        alreadyClaimed: false,
        eligibleTripsAfter: w.eligibleCompletedTrips ?? 0,
        newDriverUnlockedNow: false,
        newDriverRewardCents: 0,
        elitePayChampionUnlockedNow: false,
        elitePayChampionRewardCents: 0,
        referralRewardCents: 0,
        loyaltyUpgradedTo: null as DriverLoyaltyTier | null,
      };
    }

    const prevTrips = w.eligibleCompletedTrips || 0;
    const nextTrips = prevTrips + 1;
    const prevCardTrips = w.eligibleCardCompletedTrips || 0;
    const nextCardTrips = prevCardTrips + (cardEligible ? 1 : 0);
    const prevEliteTrips = w.elitePayCompletedTrips || 0;
    const nextEliteTrips = prevEliteTrips + (elitePayEligible ? 1 : 0);

    // Card Payment Champion progress metric (card-only when configured).
    const championProgressTrips = cfg.newDriverCountCardTripsOnly ? nextCardTrips : nextTrips;

    let newDriverRewardUnlocked = w.newDriverRewardUnlocked ?? false;
    let newDriverUnlockedAt = w.newDriverUnlockedAt ?? null;
    let newDriverRewardExpiresAt = w.newDriverRewardExpiresAt ?? null;
    let newDriverUnlockedNow = false;
    let newDriverRewardCents = 0;

    if (
      cfg.newDriverEnabled &&
      isVerified &&
      !newDriverRewardUnlocked &&
      championProgressTrips >= cfg.newDriverTripTarget
    ) {
      newDriverRewardUnlocked = true;
      newDriverUnlockedAt = nowMs;
      newDriverUnlockedNow = true;
      if (typeof cfg.newDriverRewardDurationDays === 'number' && cfg.newDriverRewardDurationDays > 0) {
        newDriverRewardExpiresAt = nowMs + cfg.newDriverRewardDurationDays * 86_400_000;
      }
    } else if (
      cfg.newDriverEnabled &&
      isVerified &&
      newDriverRewardUnlocked &&
      championProgressTrips > cfg.newDriverTripTarget &&
      (newDriverRewardExpiresAt == null || nowMs <= newDriverRewardExpiresAt)
    ) {
      if (cardEligible) {
        const remainingCap =
          typeof cfg.newDriverMaxTotalRewardCents === 'number'
            ? Math.max(0, cfg.newDriverMaxTotalRewardCents - (w.totalNewDriverRewardsCents || 0))
            : null;
        newDriverRewardCents = computeBoundedPercentCents({
          baseCents: cardBonusBaseCents,
          percent: cfg.newDriverCardRewardPercent,
          maxPerTripCents: cfg.newDriverMaxRewardPerTripCents,
          remainingBudgetCents: remainingCap,
        });
        if (newDriverRewardCents > 0) {
          writeGrowthTxInTx(tx, newDrvTxSnap.exists, {
            idempotencyKey: `card-champ:${params.tripId}`,
            uid: params.driverUid,
            role: 'DRIVER',
            type: 'CARD_PAYMENT_CHAMPION',
            amountCents: newDriverRewardCents,
            fundingSource: 'ELITE_GO_CARD_PAYMENT_CHAMPION_BUDGET',
            paymentStatus: 'CREDITED_WALLET',
            tripId: params.tripId,
            calculation: {
              tripNumber: championProgressTrips,
              grossFareCents: params.finalFareCents,
              bonusBaseCents: cardBonusBaseCents,
              bonusBase: cfg.newDriverBonusBase,
              percent: cfg.newDriverCardRewardPercent,
              paymentChannel,
            },
            auditNote: `Card Payment Champion ${cfg.newDriverCardRewardPercent}% (${cfg.newDriverBonusBase}) after ${cfg.newDriverTripTarget} card trips.`,
            nowMs,
          });
        }
      }
    }

    // Elite Pay Champion
    let elitePayChampionUnlocked = w.elitePayChampionUnlocked ?? false;
    let elitePayChampionUnlockedAt = w.elitePayChampionUnlockedAt ?? null;
    let elitePayChampionUnlockedNow = false;
    let elitePayChampionRewardCents = 0;
    if (
      cfg.elitePayChampionEnabled &&
      isVerified &&
      !elitePayChampionUnlocked &&
      nextEliteTrips >= cfg.elitePayChampionTripTarget
    ) {
      elitePayChampionUnlocked = true;
      elitePayChampionUnlockedAt = nowMs;
      elitePayChampionUnlockedNow = true;
    } else if (
      cfg.elitePayChampionEnabled &&
      isVerified &&
      elitePayChampionUnlocked &&
      nextEliteTrips > cfg.elitePayChampionTripTarget &&
      elitePayEligible
    ) {
      const remainingCap =
        typeof cfg.elitePayChampionMaxTotalRewardCents === 'number'
          ? Math.max(0, cfg.elitePayChampionMaxTotalRewardCents - (w.totalElitePayChampionRewardsCents || 0))
          : null;
      elitePayChampionRewardCents = computeBoundedPercentCents({
        baseCents: elitePayBonusBaseCents,
        percent: cfg.elitePayChampionRewardPercent,
        maxPerTripCents: cfg.elitePayChampionMaxRewardPerTripCents,
        remainingBudgetCents: remainingCap,
      });
      if (elitePayChampionRewardCents > 0) {
        writeGrowthTxInTx(tx, eliteTxSnap.exists, {
          idempotencyKey: `elite-pay-champ:${params.tripId}`,
          uid: params.driverUid,
          role: 'DRIVER',
          type: 'ELITE_PAY_CHAMPION',
          amountCents: elitePayChampionRewardCents,
          fundingSource: 'ELITE_GO_ELITE_PAY_CHAMPION_BUDGET',
          paymentStatus: 'CREDITED_WALLET',
          tripId: params.tripId,
          calculation: {
            tripNumber: nextEliteTrips,
            grossFareCents: params.finalFareCents,
            bonusBaseCents: elitePayBonusBaseCents,
            bonusBase: cfg.elitePayChampionBonusBase,
            percent: cfg.elitePayChampionRewardPercent,
            paymentChannel,
          },
          auditNote: `Elite Pay Champion ${cfg.elitePayChampionRewardPercent}% (${cfg.elitePayChampionBonusBase}) after ${cfg.elitePayChampionTripTarget} Elite Pay trips.`,
          nowMs,
        });
      }
    }

    // Referrer % card reward if this driver himself has unlocked referral reward (REFERRER_CARD_TRIPS basis)
    let referralRewardCents = 0;
    if (
      cfg.driverReferralEnabled &&
      cfg.driverReferralRewardBasis === 'REFERRER_CARD_TRIPS' &&
      w.referralRewardUnlocked &&
      cardEligible &&
      isVerified
    ) {
      referralRewardCents = computeBoundedPercentCents({
        baseCents: cardBonusBaseCents,
        percent: cfg.driverReferralCardRewardPercent,
        maxPerTripCents: cfg.driverReferralMaxPerTripCents,
      });
      if (referralRewardCents > 0) {
        writeGrowthTxInTx(tx, refDrvTxSnap.exists, {
          idempotencyKey: `drv-ref-2pct:${params.tripId}`,
          uid: params.driverUid,
          role: 'DRIVER',
          type: 'DRIVER_REFERRAL_2_PERCENT',
          amountCents: referralRewardCents,
          fundingSource: 'ELITE_GO_DRIVER_REFERRAL_BUDGET',
          paymentStatus: 'CREDITED_WALLET',
          tripId: params.tripId,
          calculation: {
            basis: 'REFERRER_CARD_TRIPS',
            bonusBaseCents: cardBonusBaseCents,
            percent: cfg.driverReferralCardRewardPercent,
            paymentChannel,
          },
          auditNote: `Driver referral ${cfg.driverReferralCardRewardPercent}% card-trip reward.`,
          nowMs,
        });
      }
    }

    // Mid-Month Momentum — CARD/ELITE_PAY only; cash & PayShap excluded; idempotent per tier/window.
    const windowKey = midMonthWindowKey(nowMs);
    const prevWindowKey = w.midMonthWindowKey || null;
    const sameWindow = prevWindowKey === windowKey;
    const prevMidTrips = sameWindow ? w.midMonthEligibleTrips || 0 : 0;
    const prevMidLevel: MidMonthMomentumLevel =
      sameWindow && w.midMonthHighestLevel ? w.midMonthHighestLevel : 'NONE';
    const midEligibleTrip = cardEligible || elitePayEligible;
    const nextMidTrips =
      cfg.midMonthMomentumEnabled && isVerified && midEligibleTrip ? prevMidTrips + 1 : prevMidTrips;
    const midEval = computeMidMonthMomentumLevel(nextMidTrips, cfg.midMonthMomentum);
    const unlockedLevels =
      cfg.midMonthMomentumEnabled && isVerified
        ? midMonthNewlyUnlockedLevels(prevMidLevel, midEval.level)
        : [];
    const midSnapByLevel = {
      BRONZE: midBronzeSnap,
      SILVER: midSilverSnap,
      GOLD: midGoldSnap,
    } as const;
    let midMonthRewardCents = 0;
    for (const level of unlockedLevels) {
      const cents = midMonthRewardCentsForLevel(level, cfg.midMonthMomentum);
      if (cents <= 0) continue;
      const idempotencyKey = `mid-month:${params.driverUid}:${windowKey}:${level}`;
      writeGrowthTxInTx(tx, midSnapByLevel[level].exists, {
        idempotencyKey,
        uid: params.driverUid,
        role: 'DRIVER',
        type: 'MID_MONTH_MOMENTUM',
        amountCents: cents,
        fundingSource: 'ELITE_GO_MID_MONTH_MOMENTUM_BUDGET',
        paymentStatus: 'CREDITED_WALLET',
        tripId: params.tripId,
        calculation: {
          windowKey,
          level,
          tripsInWindow: nextMidTrips,
          paymentChannel,
        },
        auditNote: `Mid-Month Momentum ${level} reward after ${nextMidTrips} eligible trips in ${windowKey}.`,
        nowMs,
      });
      midMonthRewardCents += cents;
    }
    const nextMidLevel: MidMonthMomentumLevel = midEval.level;

    const tierInfo = computeDriverLoyaltyTier(nextTrips, cfg.driverLoyaltyTiers);
    const loyaltyUpgradedTo = tierInfo.tier !== w.loyaltyTier ? tierInfo.tier : null;
    const creditedNow =
      newDriverRewardCents + elitePayChampionRewardCents + referralRewardCents + midMonthRewardCents;

    tx.set(
      walletRef,
      {
        eligibleCompletedTrips: nextTrips,
        eligibleCardCompletedTrips: nextCardTrips,
        elitePayCompletedTrips: nextEliteTrips,
        midMonthWindowKey: windowKey,
        midMonthEligibleTrips: nextMidTrips,
        midMonthHighestLevel: nextMidLevel,
        midMonthTotalRewardsCents: (sameWindow ? w.midMonthTotalRewardsCents || 0 : 0) + midMonthRewardCents,
        newDriverRewardUnlocked,
        newDriverUnlockedAt,
        newDriverRewardExpiresAt,
        elitePayChampionUnlocked,
        elitePayChampionUnlockedAt,
        loyaltyTier: tierInfo.tier,
        rewardWalletBalanceCents: (w.rewardWalletBalanceCents || 0) + creditedNow,
        totalNewDriverRewardsCents: (w.totalNewDriverRewardsCents || 0) + newDriverRewardCents,
        totalElitePayChampionRewardsCents:
          (w.totalElitePayChampionRewardsCents || 0) + elitePayChampionRewardCents,
        totalReferralRewardsCents: (w.totalReferralRewardsCents || 0) + referralRewardCents,
        totalCampaignRewardsCents: (w.totalCampaignRewardsCents || 0) + midMonthRewardCents,
        nextRewardPayoutDate: nextMondayIso(nowMs),
        updatedAt: nowMs,
      },
      { merge: true }
    );

    tx.create(claimRef, {
      driverUid: params.driverUid,
      tripId: params.tripId,
      eligibleTripsAfter: nextTrips,
      eligibleCardTripsAfter: nextCardTrips,
      elitePayTripsAfter: nextEliteTrips,
      newDriverRewardCents,
      elitePayChampionRewardCents,
      referralRewardCents,
      midMonthRewardCents,
      midMonthLevel: nextMidLevel,
      paymentChannel,
      createdAt: nowMs,
    });

    return {
      alreadyClaimed: false,
      eligibleTripsAfter: nextTrips,
      newDriverUnlockedNow,
      newDriverRewardCents,
      elitePayChampionUnlockedNow,
      elitePayChampionRewardCents,
      referralRewardCents,
      midMonthRewardCents,
      loyaltyUpgradedTo,
    };
  });

  if (txResult.alreadyClaimed) {
    return {
      skipped: true,
      eligibleTripsAfter: txResult.eligibleTripsAfter,
      newDriverUnlockedNow: false,
      newDriverRewardCents: txResult.newDriverRewardCents,
      referralRewardCents: txResult.referralRewardCents,
      campaignRewardsCents: 0,
    };
  }

  // Update referral progress if this driver was referred
  let referrerUnlockedUid: string | null = null;
  let referralFlatRewardCents = 0;
  let referredBasisRewardForUid: { referrerUid: string; cents: number } | null = null;
  if (referralDoc) {
    const rData = referralDoc.data();
    if (!rData.fraudFlagged && rData.referredRole === 'DRIVER') {
      const target = Math.max(1, Number(rData.targetTrips || cfg.driverReferralTripTarget));
      const newCount = txResult.eligibleTripsAfter;
      let nextStatus: DriverReferralLifecycleStatus = rData.status;
      let unlockNow = false;
      if (isVerified) {
        if (newCount >= target) {
          nextStatus = rData.rewardPaid ? 'REWARD_PAID' : 'REWARD_UNLOCKED';
          if (!rData.rewardUnlocked) unlockNow = true;
        } else {
          nextStatus = 'COMPLETING_50_TRIPS';
        }
      } else {
        nextStatus = 'VERIFICATION_PENDING';
      }

      await referralDoc.ref.set(
        {
          referredCompletedTrips: newCount,
          status: nextStatus,
          rewardUnlocked: rData.rewardUnlocked || unlockNow,
          unlockedAt: rData.unlockedAt ?? (unlockNow ? nowMs : null),
          updatedAt: nowMs,
        },
        { merge: true }
      );

      if (unlockNow) {
        referrerUnlockedUid = String(rData.referrerUid);
        await getOrCreateDriverGrowthWallet(referrerUnlockedUid, cfg);
        await db.collection(WALLETS_COL).doc(referrerUnlockedUid).set(
          {
            referralRewardUnlocked: true,
            referralUnlockedAt: nowMs,
            updatedAt: nowMs,
          },
          { merge: true }
        );

        // Flat R250 (configurable) — idempotent one-time ledger entry per referred driver.
        if (cfg.driverReferralFlatRewardEnabled && cfg.driverReferralFlatRewardCents > 0) {
          const flatCents = Math.floor(cfg.driverReferralFlatRewardCents);
          await db.runTransaction(async (tx) => {
            const rWalletRef = db.collection(WALLETS_COL).doc(referrerUnlockedUid!);
            const rwSnap = await tx.get(rWalletRef);
            const rw = rwSnap.data() as GrowthDriverWallet;
            const wrote = await createGrowthTxInTx(tx, {
              idempotencyKey: `drv-ref-flat:${referralDoc.id}`,
              uid: referrerUnlockedUid!,
              role: 'DRIVER',
              type: 'DRIVER_REFERRAL_FLAT',
              amountCents: flatCents,
              fundingSource: 'ELITE_GO_DRIVER_REFERRAL_FLAT_BUDGET',
              paymentStatus: 'CREDITED_WALLET',
              tripId: params.tripId,
              calculation: {
                referredDriverUid: params.driverUid,
                referralId: referralDoc.id,
                targetTrips: target,
                flatRewardCents: flatCents,
                verificationStatus: driverData.verificationStatus || null,
              },
              auditNote: `Refer a Driver flat reward R${(flatCents / 100).toFixed(2)} after referred driver completed ${target} verified trips.`,
              nowMs,
            });
            if (wrote) {
              referralFlatRewardCents = flatCents;
              tx.set(
                rWalletRef,
                {
                  rewardWalletBalanceCents: (rw.rewardWalletBalanceCents || 0) + flatCents,
                  totalReferralRewardsCents: (rw.totalReferralRewardsCents || 0) + flatCents,
                  totalReferralFlatRewardsCents: (rw.totalReferralFlatRewardsCents || 0) + flatCents,
                  updatedAt: nowMs,
                },
                { merge: true }
              );
              tx.set(
                referralDoc.ref,
                {
                  flatRewardCents: flatCents,
                  flatRewardPaidAt: nowMs,
                  rewardPaid: true,
                  status: 'REWARD_PAID',
                  updatedAt: nowMs,
                },
                { merge: true }
              );
            }
          });
        }
      } else if (
        cfg.driverReferralEnabled &&
        cfg.driverReferralRewardBasis === 'REFERRED_CARD_TRIPS' &&
        rData.rewardUnlocked &&
        newCount > target &&
        cardEligible &&
        isVerified
      ) {
        const cents = computeBoundedPercentCents({
          baseCents: params.finalFareCents,
          percent: cfg.driverReferralCardRewardPercent,
          maxPerTripCents: cfg.driverReferralMaxPerTripCents,
        });
        if (cents > 0) {
          referredBasisRewardForUid = { referrerUid: String(rData.referrerUid), cents };
        }
      }
    }
  }

  if (referredBasisRewardForUid) {
    const { referrerUid, cents } = referredBasisRewardForUid;
    await getOrCreateDriverGrowthWallet(referrerUid, cfg);
    await db.runTransaction(async (tx) => {
      const rWalletRef = db.collection(WALLETS_COL).doc(referrerUid);
      const rwSnap = await tx.get(rWalletRef);
      const rw = rwSnap.data() as GrowthDriverWallet;
      const wrote = await createGrowthTxInTx(tx, {
        idempotencyKey: `drv-ref-2pct-referred:${params.tripId}`,
        uid: referrerUid,
        role: 'DRIVER',
        type: 'DRIVER_REFERRAL_2_PERCENT',
        amountCents: cents,
        fundingSource: 'ELITE_GO_DRIVER_REFERRAL_BUDGET',
        paymentStatus: 'CREDITED_WALLET',
        tripId: params.tripId,
        calculation: {
          basis: 'REFERRED_CARD_TRIPS',
          referredDriverUid: params.driverUid,
          fareCents: params.finalFareCents,
          percent: cfg.driverReferralCardRewardPercent,
        },
        auditNote: `Driver referral 2% card-trip reward from referred driver ${params.driverUid}.`,
        nowMs,
      });
      if (wrote) {
        tx.set(
          rWalletRef,
          {
            rewardWalletBalanceCents: (rw.rewardWalletBalanceCents || 0) + cents,
            totalReferralRewardsCents: (rw.totalReferralRewardsCents || 0) + cents,
            updatedAt: nowMs,
          },
          { merge: true }
        );
      }
    });
  }

  // Active Week 3 / Week 4 / Fuel Assistance / Cashback / Off-Peak Campaigns (atomic budget cap!)
  const activeCampaigns = await listGrowthCampaigns({ audience: 'DRIVER', status: 'ACTIVE', activeAtMs: nowMs });
  let campaignRewardsCents = 0;

  for (const camp of activeCampaigns) {
    const res = await applyDriverCampaignProgressTx({
      campaign: camp,
      driverUid: params.driverUid,
      tripId: params.tripId,
      finalFareCents: params.finalFareCents,
      paymentChannel,
      serviceArea: params.serviceArea,
      driverOverWorkCap,
      nowMs,
    });
    campaignRewardsCents += res.rewardedCents;
  }

  // Notifications — safe driving & non-duplicate (deferred when actively driving)
  if (txResult.newDriverUnlockedNow) {
    await notifyDriverGrowthSafely({
      uid: params.driverUid,
      eventType: 'GROWTH_REWARD',
      idempotencyKey: `card-champ-unlock-${params.driverUid}`,
      title: 'Card Payment Champion Unlocked!',
      body: `Congratulations! You completed ${cfg.newDriverTripTarget} card trips and unlocked your ${cfg.newDriverCardRewardPercent}% Card Payment Champion reward.`,
      nowMs,
    }).catch(() => {});
  }
  if (txResult.elitePayChampionUnlockedNow) {
    await notifyDriverGrowthSafely({
      uid: params.driverUid,
      eventType: 'GROWTH_REWARD',
      idempotencyKey: `elite-pay-champ-unlock-${params.driverUid}`,
      title: 'Elite Pay Champion Unlocked!',
      body: `Congratulations! You completed ${cfg.elitePayChampionTripTarget} Elite Pay trips and unlocked your ${cfg.elitePayChampionRewardPercent}% Elite Pay Champion reward.`,
      nowMs,
    }).catch(() => {});
  }
  if (referrerUnlockedUid) {
    const flatNote =
      referralFlatRewardCents > 0
        ? ` A flat R${(referralFlatRewardCents / 100).toFixed(0)} referral reward was credited.`
        : '';
    await notifyDriverGrowthSafely({
      uid: referrerUnlockedUid,
      eventType: 'GROWTH_REWARD',
      idempotencyKey: `drv-ref-unlock-${referrerUnlockedUid}-${params.driverUid}`,
      title: 'Driver Referral Reward Unlocked!',
      body: `Your referred driver has completed ${cfg.driverReferralTripTarget} trips!${flatNote}`,
      nowMs,
    }).catch(() => {});
  }
  if (txResult.loyaltyUpgradedTo) {
    await notifyDriverGrowthSafely({
      uid: params.driverUid,
      eventType: 'GROWTH_REWARD',
      idempotencyKey: `drv-tier-${params.driverUid}-${txResult.loyaltyUpgradedTo}`,
      title: `Elite Driver Club: ${txResult.loyaltyUpgradedTo}`,
      body: `Thank you for safe, dedicated service. You have reached ${txResult.loyaltyUpgradedTo} tier in Elite Driver Club.`,
      nowMs,
    }).catch(() => {});
  }

  return {
    eligibleTripsAfter: txResult.eligibleTripsAfter,
    newDriverUnlockedNow: txResult.newDriverUnlockedNow,
    newDriverRewardCents: txResult.newDriverRewardCents,
    elitePayChampionUnlockedNow: txResult.elitePayChampionUnlockedNow,
    elitePayChampionRewardCents: txResult.elitePayChampionRewardCents,
    referralRewardCents: txResult.referralRewardCents + (referredBasisRewardForUid?.cents ?? 0),
    referralFlatRewardCents,
    campaignRewardsCents,
  };
}

async function applyDriverCampaignProgressTx(params: {
  campaign: GrowthCampaign;
  driverUid: string;
  tripId: string;
  finalFareCents: number;
  paymentChannel: GrowthPaymentChannel;
  serviceArea?: string | null;
  driverOverWorkCap: boolean;
  nowMs: number;
}): Promise<{ rewardedCents: number }> {
  const campRef = db.collection('growthCampaigns').doc(params.campaign.campaignId);
  const progressRef = db
    .collection('users')
    .doc(params.driverUid)
    .collection('growthCampaignProgress')
    .doc(params.campaign.campaignId);
  const contribRef = db
    .collection('users')
    .doc(params.driverUid)
    .collection('growthCampaignContributions')
    .doc(`${params.campaign.campaignId}_${params.tripId}`);
  const walletRef = db.collection(WALLETS_COL).doc(params.driverUid);

  return db.runTransaction(async (tx) => {
    const campTxIdempotencyKey = `camp-reward:${params.campaign.campaignId}:${params.tripId}`;
    const campTxRef = db.collection(TX_COL).doc(sha256Short(campTxIdempotencyKey));
    const [contribSnap, campSnap, progSnap, wSnap, campTxSnap] = await Promise.all([
      tx.get(contribRef),
      tx.get(campRef),
      tx.get(progressRef),
      tx.get(walletRef),
      tx.get(campTxRef),
    ]);
    if (contribSnap.exists) return { rewardedCents: 0 };
    if (!campSnap.exists) return { rewardedCents: 0 };

    const camp = campSnap.data() as GrowthCampaign;
    const prog = progSnap.exists
      ? progSnap.data()!
      : { completedTrips: 0, earnedCents: 0, bonusCyclesAwarded: 0 };

    const check = isGrowthCampaignEligibleForTrip(camp, {
      nowMs: params.nowMs,
      paymentChannel: params.paymentChannel,
      serviceArea: params.serviceArea,
      userEarnedInCampaignCents: prog.earnedCents ?? 0,
      driverOverWorkCap: params.driverOverWorkCap,
    });
    if (!check.eligible) return { rewardedCents: 0 };

    const nextTrips = (prog.completedTrips || 0) + 1;
    const target = Math.max(1, camp.targetTripCount || 1);
    let rawRewardCents = 0;

    if (camp.rewardPercent != null && camp.rewardPercent > 0) {
      // Cashback / per-trip percent reward
      rawRewardCents = computeBoundedPercentCents({
        baseCents: params.finalFareCents,
        percent: camp.rewardPercent,
        maxPerTripCents: camp.maxRewardPerTripCents,
      });
    } else if (camp.fixedRewardCents > 0 && nextTrips >= target && (prog.bonusCyclesAwarded || 0) === 0) {
      // Milestone trip bonus (e.g. Week 3/4 complete 5 trips -> fixed bonus)
      rawRewardCents = camp.fixedRewardCents;
    }

    const perUserCapRemaining =
      typeof camp.maxRewardPerUserCents === 'number'
        ? Math.max(0, camp.maxRewardPerUserCents - (prog.earnedCents || 0))
        : null;
    let rewardCents = Math.min(rawRewardCents, check.remainingBudgetCents);
    if (perUserCapRemaining != null) rewardCents = Math.min(rewardCents, perUserCapRemaining);
    rewardCents = Math.max(0, Math.floor(rewardCents));

    tx.create(contribRef, {
      campaignId: camp.campaignId,
      tripId: params.tripId,
      driverUid: params.driverUid,
      rewardCents,
      createdAt: params.nowMs,
    });
    tx.set(
      progressRef,
      {
        campaignId: camp.campaignId,
        completedTrips: nextTrips,
        earnedCents: (prog.earnedCents || 0) + rewardCents,
        bonusCyclesAwarded:
          camp.rewardPercent == null && rewardCents > 0
            ? (prog.bonusCyclesAwarded || 0) + 1
            : prog.bonusCyclesAwarded || 0,
        updatedAt: params.nowMs,
      },
      { merge: true }
    );

    if (rewardCents > 0) {
      const txType: GrowthTransaction['type'] =
        camp.kind === 'FUEL_ASSISTANCE'
          ? 'FUEL_ASSISTANCE_CREDIT'
          : camp.kind === 'MONTH_END_CASHBACK'
            ? 'MONTH_END_CASHBACK'
            : 'CAMPAIGN_BONUS';
      writeGrowthTxInTx(tx, campTxSnap.exists, {
        idempotencyKey: campTxIdempotencyKey,
        uid: params.driverUid,
        role: 'DRIVER',
        type: txType,
        amountCents: rewardCents,
        fundingSource: camp.fundingSource || 'ELITE_GO_CAMPAIGN_BUDGET',
        paymentStatus: 'CREDITED_WALLET',
        tripId: params.tripId,
        campaignId: camp.campaignId,
        calculation: {
          campaignKind: camp.kind,
          completedTrips: nextTrips,
          targetTripCount: target,
          budgetRemainingAfterCents: Math.max(0, check.remainingBudgetCents - rewardCents),
        },
        auditNote: `${camp.title} (${camp.kind})`,
        nowMs: params.nowMs,
      });

      tx.set(
        campRef,
        {
          spentCents: (camp.spentCents || 0) + rewardCents,
          updatedAt: params.nowMs,
        },
        { merge: true }
      );

      if (wSnap.exists) {
        const w = wSnap.data() as GrowthDriverWallet;
        if (camp.kind === 'FUEL_ASSISTANCE') {
          tx.set(
            walletRef,
            {
              fuelWalletBalanceCents: (w.fuelWalletBalanceCents || 0) + rewardCents,
              totalFuelRewardsCents: (w.totalFuelRewardsCents || 0) + rewardCents,
              updatedAt: params.nowMs,
            },
            { merge: true }
          );
        } else {
          tx.set(
            walletRef,
            {
              rewardWalletBalanceCents: (w.rewardWalletBalanceCents || 0) + rewardCents,
              totalCampaignRewardsCents: (w.totalCampaignRewardsCents || 0) + rewardCents,
              updatedAt: params.nowMs,
            },
            { merge: true }
          );
        }
      }
    }

    return { rewardedCents: rewardCents };
  });
}

// ─── Refund & Chargeback Growth Reversals ───────────────────────────────────

export async function reverseGrowthRewardsForRefund(params: {
  tripId: string;
  refundId: string;
  reason?: string;
}): Promise<{ reversedCount: number; reversedTotalCents: number }> {
  const snap = { docs: await collectAll(db.collection(TX_COL).where('tripId', '==', params.tripId), { label: 'growth-tx-of-trip', ceiling: 5000 }) };
  if (snap.docs.length === 0) return { reversedCount: 0, reversedTotalCents: 0 };

  let reversedCount = 0;
  let reversedTotalCents = 0;
  const nowMs = Date.now();

  for (const doc of snap.docs) {
    const t = doc.data() as GrowthTransaction;
    if (t.paymentStatus === 'REVERSED' || t.type === 'REVERSAL' || t.amountCents <= 0) continue;

    const didReverse = await db.runTransaction(async (tx) => {
      const freshTx = await tx.get(doc.ref);
      const latest = freshTx.data() as GrowthTransaction;
      if (latest.paymentStatus === 'REVERSED') return false;

      const revKey = `refund-growth-rev:${params.refundId}:${latest.transactionId}`;
      const revRef = db.collection(TX_COL).doc(sha256Short(revKey));
      const wRef = db.collection(WALLETS_COL).doc(latest.uid);
      const cRef = latest.campaignId ? db.collection('growthCampaigns').doc(latest.campaignId) : null;
      const [revSnap, wSnap, cSnap] = await Promise.all([
        tx.get(revRef),
        latest.role === 'DRIVER' ? tx.get(wRef) : Promise.resolve(null),
        cRef ? tx.get(cRef) : Promise.resolve(null),
      ]);
      if (revSnap.exists) return false;

      writeGrowthTxInTx(tx, false, {
        idempotencyKey: revKey,
        uid: latest.uid,
        role: latest.role,
        type: 'REVERSAL',
        amountCents: -latest.amountCents,
        fundingSource: latest.fundingSource,
        paymentStatus: 'REVERSED',
        tripId: latest.tripId,
        campaignId: latest.campaignId,
        relatedTransactionId: latest.transactionId,
        calculation: { refundId: params.refundId, originalType: latest.type },
        auditNote: params.reason || `Reversed due to trip refund ${params.refundId}`,
        nowMs,
      });

      tx.set(doc.ref, { paymentStatus: 'REVERSED', reversedAt: nowMs }, { merge: true });

      if (latest.role === 'DRIVER' && wSnap && wSnap.exists) {
        const w = wSnap.data() as GrowthDriverWallet;
        if (latest.type === 'FUEL_ASSISTANCE_CREDIT') {
          tx.set(
            wRef,
            {
              fuelWalletBalanceCents: Math.max(0, (w.fuelWalletBalanceCents || 0) - latest.amountCents),
              updatedAt: nowMs,
            },
            { merge: true }
          );
        } else {
          tx.set(
            wRef,
            {
              rewardWalletBalanceCents: Math.max(0, (w.rewardWalletBalanceCents || 0) - latest.amountCents),
              updatedAt: nowMs,
            },
            { merge: true }
          );
        }
      }

      if (latest.role === 'PASSENGER' && latest.type === 'PASSENGER_REFERRER_REWARD' && latest.amountCents > 0) {
        const pRef = db.collection(PAX_PROFILES_COL).doc(latest.uid);
        const pSnap = await tx.get(pRef);
        if (pSnap.exists) {
          const p = pSnap.data() as GrowthPassengerProfile;
          tx.set(
            pRef,
            {
              availableVoucherCents: Math.max(0, (p.availableVoucherCents || 0) - latest.amountCents),
              availableVoucherCount: Math.max(0, (p.availableVoucherCount || 0) - 1),
              referrerRewardsPaidCount: Math.max(0, (p.referrerRewardsPaidCount || 0) - 1),
              updatedAt: nowMs,
            },
            { merge: true }
          );
        }
        const budgetSnap2 = await tx.get(referrerBudgetRef());
        const spent = Number(budgetSnap2.data()?.spentCents) || 0;
        tx.set(
          referrerBudgetRef(),
          { spentCents: Math.max(0, spent - latest.amountCents), updatedAt: nowMs },
          { merge: true }
        );
      }

      if (cRef && cSnap && cSnap.exists) {
        const c = cSnap.data() as GrowthCampaign;
        tx.set(
          cRef,
          { spentCents: Math.max(0, (c.spentCents || 0) - latest.amountCents), updatedAt: nowMs },
          { merge: true }
        );
      }
      return true;
    });

    if (didReverse) {
      reversedCount += 1;
      reversedTotalCents += t.amountCents;
    }
  }

  return { reversedCount, reversedTotalCents };
}

// ─── Dashboards & Admin Investigation / Reporting ───────────────────────────

export async function getDriverGrowthDashboard(driverUid: string) {
  const cfg = await getGrowthConfig();
  const wallet = await getOrCreateDriverGrowthWallet(driverUid, cfg);
  const referralCode = await getOrCreateGrowthReferralCode(driverUid, 'DRIVER');
  const [referralsSnap, txSnap, campaigns] = await Promise.all([
    db.collection(REFERRALS_COL).where('referrerUid', '==', driverUid).limit(50).get(),
    db.collection(TX_COL).where('uid', '==', driverUid).limit(50).get(),
    listGrowthCampaigns({ audience: 'DRIVER', status: 'ACTIVE', activeAtMs: Date.now() }),
  ]);

  // Bound progress to listed active campaign IDs (getAll) — missing docs are not completions.
  const {
    campaignIdsForGrowthProgressFetch,
    mergeGrowthCampaignProgress,
    progressMapFromSnapshots,
  } = await import('./growthCampaignProgressReads');
  const progressIds = campaignIdsForGrowthProgressFetch(campaigns);
  let progressByCamp = new Map<string, Record<string, unknown>>();
  if (progressIds.length > 0) {
    const refs = progressIds.map((id) =>
      db.collection('users').doc(driverUid).collection('growthCampaignProgress').doc(id)
    );
    const progressSnaps = await db.getAll(...refs);
    progressByCamp = progressMapFromSnapshots(
      progressSnaps.map((s) => ({
        id: s.id,
        exists: s.exists,
        data: () => (s.data() || {}) as Record<string, unknown>,
      }))
    );
  }
  const campaignsWithProgress = mergeGrowthCampaignProgress(campaigns, progressByCamp);

  const cardProgress = cfg.newDriverCountCardTripsOnly
    ? wallet.eligibleCardCompletedTrips || 0
    : wallet.eligibleCompletedTrips;
  const tripsCompletedToward50 = Math.min(cfg.newDriverTripTarget, cardProgress);
  const tripsRemainingFor50 = Math.max(0, cfg.newDriverTripTarget - cardProgress);
  const eliteProgress = wallet.elitePayCompletedTrips || 0;
  const eliteCompletedToward = Math.min(cfg.elitePayChampionTripTarget, eliteProgress);
  const tierInfo = computeDriverLoyaltyTier(wallet.eligibleCompletedTrips, cfg.driverLoyaltyTiers);

  return {
    driverUid,
    newDriverAchievement: {
      programmeName: 'Card Payment Champion',
      completedTrips: tripsCompletedToward50,
      totalEligibleTrips: wallet.eligibleCompletedTrips,
      cardTripsCompleted: wallet.eligibleCardCompletedTrips || 0,
      targetTrips: cfg.newDriverTripTarget,
      tripsRemaining: tripsRemainingFor50,
      progressPercent: Math.round((tripsCompletedToward50 / Math.max(1, cfg.newDriverTripTarget)) * 100),
      rewardPercent: cfg.newDriverCardRewardPercent,
      bonusBase: cfg.newDriverBonusBase,
      cashTripsExcluded: cfg.newDriverCountCardTripsOnly,
      unlocked: wallet.newDriverRewardUnlocked,
      unlockedAt: wallet.newDriverUnlockedAt,
      totalRewardEarnedCents: wallet.totalNewDriverRewardsCents,
      nextRewardPayoutDate: wallet.nextRewardPayoutDate,
      bannerMessage: wallet.newDriverRewardUnlocked
        ? `Card Payment Champion unlocked! You earn +${cfg.newDriverCardRewardPercent}% on eligible card trips (${cfg.newDriverBonusBase}).`
        : `Card Payment Champion: complete ${cfg.newDriverTripTarget} card trips to unlock +${cfg.newDriverCardRewardPercent}% on later card earnings.`,
    },
    elitePayChampion: {
      programmeName: 'Elite Pay Champion',
      completedTrips: eliteCompletedToward,
      totalElitePayTrips: eliteProgress,
      targetTrips: cfg.elitePayChampionTripTarget,
      tripsRemaining: Math.max(0, cfg.elitePayChampionTripTarget - eliteProgress),
      progressPercent: Math.round((eliteCompletedToward / Math.max(1, cfg.elitePayChampionTripTarget)) * 100),
      rewardPercent: cfg.elitePayChampionRewardPercent,
      bonusBase: cfg.elitePayChampionBonusBase,
      unlocked: wallet.elitePayChampionUnlocked === true,
      unlockedAt: wallet.elitePayChampionUnlockedAt ?? null,
      totalRewardEarnedCents: wallet.totalElitePayChampionRewardsCents || 0,
      enabled: cfg.elitePayChampionEnabled,
    },
    referralProgramme: {
      referralCode: referralCode.code,
      referralLink: referralCode.referralLink,
      rewardPercent: cfg.driverReferralCardRewardPercent,
      cashTripsExcluded: true,
      targetReferredTrips: cfg.driverReferralTripTarget,
      unlocked: wallet.referralRewardUnlocked,
      totalReferralRewardsEarnedCents: wallet.totalReferralRewardsCents,
      referredCount: referralsSnap.size,
      referrals: referralsSnap.docs
        .map((d) => d.data())
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
    },
    loyaltyClub: {
      tier: tierInfo.tier,
      eligibleCompletedTrips: wallet.eligibleCompletedTrips,
      benefits: tierInfo.currentRule.benefits,
      nextTier: tierInfo.nextTier?.tier ?? null,
      tripsToNextTier: tierInfo.tripsToNextTier,
      tiers: cfg.driverLoyaltyTiers,
      safetyPrinciple: 'Loyalty rewards value safe driving and verified service — never excessive hours.',
    },
    rewardsWallet: {
      rewardWalletBalanceCents: wallet.rewardWalletBalanceCents,
      fuelWalletBalanceCents: wallet.fuelWalletBalanceCents,
      totalCampaignRewardsCents: wallet.totalCampaignRewardsCents,
      totalFuelRewardsCents: wallet.totalFuelRewardsCents,
      totalCashPromoSubsidiesCents: wallet.totalCashPromoSubsidiesCents,
      nextRewardPayoutDate: wallet.nextRewardPayoutDate,
      currency: 'ZAR',
    },
    activeCampaigns: campaignsWithProgress.map((c) => ({
      ...c,
      // driverProgress.source is STORED | DEFAULT_ZERO — missing docs are not completions.
      driverProgress: {
        completedTrips: c.driverProgress.completedTrips,
        earnedCents: c.driverProgress.earnedCents,
        bonusCyclesAwarded: c.driverProgress.bonusCyclesAwarded,
        status: c.driverProgress.status,
        source: c.driverProgress.source,
      },
    })),
    recentTransactions: txSnap.docs
      .map((d) => d.data() as GrowthTransaction)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30),
  };
}

export async function getPassengerGrowthDashboard(passengerUid: string) {
  const cfg = await getGrowthConfig();
  const profile = await getOrCreatePassengerGrowthProfile(passengerUid, undefined, cfg);
  const referralCode = await getOrCreateGrowthReferralCode(passengerUid, 'PASSENGER');
  const [referralsSnap, txSnap] = await Promise.all([
    db.collection(REFERRALS_COL).where('referrerUid', '==', passengerUid).limit(50).get(),
    db.collection(TX_COL).where('uid', '==', passengerUid).limit(50).get(),
  ]);

  const cardRemaining = Math.max(0, profile.welcomeCardLimit - profile.welcomeCardUsed - profile.welcomeCardHeld);
  const cashRemaining = Math.max(0, profile.welcomeCashLimit - profile.welcomeCashUsed - profile.welcomeCashHeld);
  const referralRemaining = Math.max(0, profile.referralTripsLimit - profile.referralTripsUsed - profile.referralTripsHeld);

  const friendRows = referralsSnap.docs.map((d) => d.data() as Record<string, unknown>);
  const registeredCount = friendRows.length;
  const completedFirstCount = friendRows.filter((f) => (Number(f.referredCompletedTrips) || 0) > 0).length;
  const referredUids = friendRows.map((f) => String(f.referredUid || '')).filter(Boolean);
  const userSnaps = await Promise.all(
    referredUids.slice(0, 50).map((uid) => db.collection('users').doc(uid).get())
  );
  const userByUid = new Map(userSnaps.map((s) => [s.id, s.data() as Record<string, unknown> | undefined]));
  const friends = friendRows.map((row) => {
    const uid = String(row.referredUid || '');
    const { label, joinedMonth } = friendLabelOf(uid, userByUid.get(uid), Number(row.createdAt) || Date.now());
    const status = friendStatusOf(row);
    return {
      label,
      joinedMonth,
      status,
      rewardStatus:
        status === 'REWARD_CREDITED'
          ? 'CREDITED'
          : status === 'REWARD_PENDING'
            ? 'PENDING'
            : status === 'BLOCKED'
              ? 'BLOCKED'
              : 'NONE',
      rewardCents: status === 'REWARD_CREDITED' ? Number(row.referrerRewardCents) || cfg.passengerReferrerRewardCents : null,
      eligibilityNote:
        row.referrerRewardSkipReason === 'AWAITING_CASH_COLLECTION'
          ? 'Awaiting verified cash collection. A completed trip is not proof of payment.'
          : row.referrerRewardPending === true
            ? 'Referral credit is not yet eligible.'
            : null,
    };
  });

  const rewardSummary = passengerReferralRewardSummary(cfg);

  return {
    passengerUid,
    welcomePromotion: {
      enabled: cfg.passengerWelcomeEnabled && !profile.welcomeBlockedReason,
      blockedReason: profile.welcomeBlockedReason,
      cardDiscountPercent: cfg.passengerWelcomeCardPercent,
      cardTripsTotal: profile.welcomeCardLimit,
      cardTripsUsed: profile.welcomeCardUsed,
      cardTripsRemaining: cardRemaining,
      cashDiscountPercent: cfg.passengerWelcomeCashPercent,
      cashTripsTotal: profile.welcomeCashLimit,
      cashTripsUsed: profile.welcomeCashUsed,
      cashTripsRemaining: cashRemaining,
      expiresAtMs: profile.welcomeExpiresAtMs,
      elitePayDiscountPercent: cfg.passengerWelcomeElitePayPercent,
      elitePayTripsTotal: profile.welcomeElitePayLimit ?? cfg.passengerWelcomeElitePayLimit,
      elitePayTripsUsed: profile.welcomeElitePayUsed ?? 0,
      elitePayTripsRemaining: Math.max(
        0,
        (profile.welcomeElitePayLimit ?? cfg.passengerWelcomeElitePayLimit) -
          (profile.welcomeElitePayUsed ?? 0) -
          (profile.welcomeElitePayHeld ?? 0)
      ),
      cashWelcomeEnabled: isPassengerCashWelcomeActive(cfg),
      cashWelcomePolicyConflictResolved: cfg.cashWelcomePolicyConflictResolved,
      bannerMessage: isPassengerCashWelcomeActive(cfg)
        ? `Welcome to Elite Go! Enjoy ${cfg.passengerWelcomeElitePayPercent}% off your first ${cfg.passengerWelcomeElitePayLimit} Elite Pay trips, ${cfg.passengerWelcomeCardPercent}% off your first ${cfg.passengerWelcomeCardLimit} card trips, or ${cfg.passengerWelcomeCashPercent}% off your first ${cfg.passengerWelcomeCashLimit} cash trips.`
        : `Welcome to Elite Go! Enjoy ${cfg.passengerWelcomeElitePayPercent}% off your first ${cfg.passengerWelcomeElitePayLimit} Elite Pay trips or ${cfg.passengerWelcomeCardPercent}% off your first ${cfg.passengerWelcomeCardLimit} card trips.`,
    },
    referralProgramme: {
      referralCode: referralCode.code,
      referralLink: referralCode.referralLink,
      discountPercent: cfg.passengerReferralPercent,
      allowedPaymentMethods: cfg.passengerReferralAllowedMethods,
      discountsTotal: profile.referralTripsLimit,
      discountsUsed: profile.referralTripsUsed,
      discountsAvailable: referralRemaining,
      friendsInvited: registeredCount,
      friendsRegistered: registeredCount,
      friendsCompletedFirstTrip: completedFirstCount,
      totalSavingsCents: profile.totalSavingsCents,
      howItWorks: rewardSummary
        ? `Share your code. When a friend registers with it and completes a qualifying ride, they can receive ${rewardSummary}`
        : 'Share your code. Friends who register with it may receive a welcome discount when that programme is active.',
      friends,
      referrerReward: {
        enabled: cfg.passengerReferrerRewardEnabled,
        rewardCents: cfg.passengerReferrerRewardCents,
        minFareCents: cfg.passengerReferrerMinFareCents,
        maxRewardsPerUser: cfg.passengerReferrerMaxRewardsPerUser,
        rewardsPaidCount: profile.referrerRewardsPaidCount || 0,
        availableVoucherCents: profile.availableVoucherCents,
        explanation: cfg.passengerReferrerRewardEnabled
        ? `Earn R${(cfg.passengerReferrerRewardCents / 100).toFixed(2)} ride credit when a friend completes their first qualifying ride of at least R${(cfg.passengerReferrerMinFareCents / 100).toFixed(2)}. Cash rides also require verified cash collection. Completion alone is not payment.`
        : 'Referrer rewards are not active right now.',
      },
    },
    loyaltyClub: {
      tier: profile.loyaltyTier,
      completedEligibleTrips: profile.completedEligibleTrips,
      loyaltyPoints: profile.loyaltyPoints,
      availableVoucherCents: profile.availableVoucherCents,
      availableVoucherCount: profile.availableVoucherCount,
      next10TripMilestoneRemaining: 10 - (profile.completedEligibleTrips % 10),
    },
    recentTransactions: txSnap.docs
      .map((d) => d.data() as GrowthTransaction)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30),
  };
}

export async function adminReverseGrowthTransaction(
  adminUid: string,
  transactionId: string,
  reason: string
) {
  if (!reason || reason.trim().length < 5) {
    throw Object.assign(new Error('Reversal reason (min 5 chars) is required.'), { status: 400 });
  }
  const ref = db.collection(TX_COL).doc(transactionId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Growth transaction not found.'), { status: 404 });
  }
  const t = snap.data() as GrowthTransaction;
  if (t.paymentStatus === 'REVERSED') {
    return { alreadyReversed: true, transactionId };
  }

  const nowMs = Date.now();
  await db.runTransaction(async (tx) => {
    const revKey = `admin-rev:${transactionId}`;
    const revRef = db.collection(TX_COL).doc(sha256Short(revKey));
    const wRef = db.collection(WALLETS_COL).doc(t.uid);
    const [revSnap, wSnap] = await Promise.all([
      tx.get(revRef),
      t.role === 'DRIVER' ? tx.get(wRef) : Promise.resolve(null),
    ]);

    writeGrowthTxInTx(tx, revSnap.exists, {
      idempotencyKey: revKey,
      uid: t.uid,
      role: t.role,
      type: 'REVERSAL',
      amountCents: -t.amountCents,
      fundingSource: t.fundingSource,
      paymentStatus: 'REVERSED',
      tripId: t.tripId,
      campaignId: t.campaignId,
      relatedTransactionId: transactionId,
      calculation: { reversedByAdminUid: adminUid, originalType: t.type },
      auditNote: reason.trim().slice(0, 400),
      nowMs,
    });
    tx.set(ref, { paymentStatus: 'REVERSED', reversedAt: nowMs }, { merge: true });

    if (t.role === 'DRIVER' && wSnap && wSnap.exists) {
      const w = wSnap.data() as GrowthDriverWallet;
      if (t.type === 'FUEL_ASSISTANCE_CREDIT') {
        tx.set(wRef, { fuelWalletBalanceCents: Math.max(0, (w.fuelWalletBalanceCents || 0) - t.amountCents), updatedAt: nowMs }, { merge: true });
      } else {
        tx.set(wRef, { rewardWalletBalanceCents: Math.max(0, (w.rewardWalletBalanceCents || 0) - t.amountCents), updatedAt: nowMs }, { merge: true });
      }
    }
  });

  await db.collection('admin_audit_logs').add({
    action: 'REVERSE_GROWTH_TRANSACTION',
    adminUid,
    transactionId,
    uid: t.uid,
    amountCents: t.amountCents,
    reason: reason.trim().slice(0, 400),
    timestamp: FieldValue.serverTimestamp(),
  });
  return { reversed: true, transactionId, reversedAmountCents: t.amountCents };
}

export async function adminFlagGrowthFraud(
  adminUid: string,
  targetUid: string,
  role: 'DRIVER' | 'PASSENGER',
  flagged: boolean,
  reason: string
) {
  const nowMs = Date.now();
  if (role === 'DRIVER') {
    await db.collection(WALLETS_COL).doc(targetUid).set(
      { driverUid: targetUid, fraudFlagged: flagged, fraudReason: flagged ? reason.slice(0, 300) : null, updatedAt: nowMs },
      { merge: true }
    );
  } else {
    await db.collection(PAX_PROFILES_COL).doc(targetUid).set(
      { passengerUid: targetUid, fraudFlagged: flagged, fraudReason: flagged ? reason.slice(0, 300) : null, updatedAt: nowMs },
      { merge: true }
    );
  }
  await db.collection('admin_audit_logs').add({
    action: flagged ? 'FLAG_GROWTH_FRAUD' : 'CLEAR_GROWTH_FRAUD',
    adminUid,
    targetUid,
    role,
    reason: reason.slice(0, 300),
    timestamp: FieldValue.serverTimestamp(),
  });
  return { ok: true, targetUid, role, fraudFlagged: flagged };
}

export async function getGrowthLiabilitiesReport() {
  // Liabilities must cover EVERY wallet and EVERY transaction: stream them page by page instead of sampling.
  const [campaigns, flaggedFraudReferralsCount] = await Promise.all([
    listGrowthCampaigns(),
    countOf(db.collection(REFERRALS_COL).where('fraudFlagged', '==', true)),
  ]);

  let driverRewardWalletTotalCents = 0;
  let driverFuelWalletTotalCents = 0;
  await scanAll(
    db.collection(WALLETS_COL),
    (w) => {
      const d = w.data() as GrowthDriverWallet;
      driverRewardWalletTotalCents += d.rewardWalletBalanceCents || 0;
      driverFuelWalletTotalCents += d.fuelWalletBalanceCents || 0;
    },
    { label: 'growth:liabilities:wallets' }
  );

  const byType: Record<string, { count: number; totalCents: number }> = {};
  await scanAll(
    db.collection(TX_COL),
    (doc) => {
      const t = doc.data() as GrowthTransaction;
      if (!byType[t.type]) byType[t.type] = { count: 0, totalCents: 0 };
      byType[t.type].count += 1;
      byType[t.type].totalCents += t.amountCents || 0;
    },
    { label: 'growth:liabilities:transactions' }
  );

  return {
    generatedAt: Date.now(),
    currency: 'ZAR',
    driverRewardWalletLiabilitiesCents: driverRewardWalletTotalCents,
    driverFuelWalletLiabilitiesCents: driverFuelWalletTotalCents,
    flaggedFraudReferralsCount,
    campaignSummary: campaigns.map((c) => ({
      campaignId: c.campaignId,
      title: c.title,
      kind: c.kind,
      status: c.status,
      budgetCents: c.budgetCents,
      spentCents: c.spentCents,
      remainingBudgetCents: Math.max(0, c.budgetCents - c.spentCents),
      fundingSource: c.fundingSource,
    })),
    transactionsByType: byType,
  };
}

export async function exportGrowthTransactionsCsv(limitN?: number): Promise<string> {
  return (await exportGrowthTransactionsCsvWithMeta(limitN)).csv;
}

/**
 * Growth transactions, newest first. With no `limitN` the export is COMPLETE (cursor-paginated, 50 000-row ceiling that
 * fails loudly). With an explicit `limitN` the newest N rows are returned and `truncated` says whether older rows exist,
 * so a partial finance export can never be mistaken for a complete one.
 */
export async function exportGrowthTransactionsCsvWithMeta(limitN?: number): Promise<{ csv: string; rowCount: number; truncated: boolean }> {
  const base = db.collection(TX_COL).orderBy('createdAt', 'desc');
  let docs: FirebaseFirestore.QueryDocumentSnapshot[];
  let truncated = false;
  if (typeof limitN === 'number' && Number.isFinite(limitN) && limitN > 0) {
    const cap = Math.min(Math.trunc(limitN), 50_000);
    const probe = await base.limit(cap + 1).get();
    truncated = probe.size > cap;
    docs = probe.docs.slice(0, cap);
  } else {
    docs = await collectAll(base, { label: 'growth-transactions-export', ceiling: 50_000 });
  }
  const rows = docs.map((d) => d.data() as GrowthTransaction);
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = [
    'transactionId',
    'transactionRef',
    'uid',
    'role',
    'type',
    'amountCents',
    'currency',
    'fundingSource',
    'paymentStatus',
    'tripId',
    'campaignId',
    'createdAt',
  ].join(',');
  const lines = rows.map((r) =>
    [
      esc(r.transactionId),
      esc(r.transactionRef),
      esc(r.uid),
      esc(r.role),
      esc(r.type),
      esc(r.amountCents),
      esc(r.currency),
      esc(r.fundingSource),
      esc(r.paymentStatus),
      esc(r.tripId ?? ''),
      esc(r.campaignId ?? ''),
      esc(new Date(r.createdAt).toISOString()),
    ].join(',')
  );
  return { csv: [header, ...lines].join('\n'), rowCount: rows.length, truncated };
}
