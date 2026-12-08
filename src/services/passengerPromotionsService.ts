/**
 * Account-saved promo codes + best automatic discount for Ride Now quotes.
 * Definitions stay in passengerPromotions; this only tracks which codes a passenger saved.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import {
  evaluatePassengerPromoForQuote,
  growthRemainingOf,
  getOrCreatePassengerGrowthProfile,
} from './growth/growthProgramService';
import { getGrowthConfig } from './growth/growthConfigService';
import { resolveGrowthPaymentChannel, type GrowthPaymentChannel } from './growth/growthPolicy';
import { type PromoCodeDefinition } from './pricing/promoCodePolicy';
import { discountPercentDisplay } from './pricing/rideOptionInsights';
import {
  normalizePromoCode,
  previewPromoCode,
  PROMO_ACCOUNT_USAGE_COL,
  PROMO_DEFINITIONS_COL,
  PROMO_REDEMPTIONS_COL,
} from './promoCodeService';

const SAVED_COL = 'passengerSavedPromos';
const ATTEMPTS_COL = 'promoCodeEntryAttempts';

export type AccountPromoStatus = 'ACTIVE' | 'APPLIED' | 'USED' | 'EXPIRED' | 'NOT_ELIGIBLE' | 'SCHEDULED';

export interface AccountPromotionItem {
  id: string;
  source: 'SAVED_CODE' | 'GROWTH' | 'REDEMPTION';
  code: string | null;
  title: string;
  status: AccountPromoStatus;
  percentOff: number | null;
  amountOffCents: number | null;
  discountCents: number | null;
  explanation: string;
  expiresAt: number | null;
  fundingSource: string | null;
  tripId: string | null;
  tripDate: number | null;
  reference: string | null;
  promotionId: string | null;
  canRemove: boolean;
}

export interface AccountDiscountCandidate {
  source: 'GROWTH' | 'SAVED_CODE';
  title: string;
  code: string | null;
  promotionId: string | null;
  discountCents: number;
  originalFareCents: number;
  payableCents: number;
  percentOff: number;
  fundingSource: string;
  explanation: string;
  expiresAt: number | null;
  promoKind?: string;
}

function savedDocId(uid: string, promotionId: string): string {
  return `${uid}_${promotionId}`;
}

function codeFormatOk(code: string): boolean {
  return /^[A-Z0-9_-]{3,32}$/.test(code);
}

async function failAttempt(uid: string): Promise<void> {
  const ref = db.collection(ATTEMPTS_COL).doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const windowStart = now - 3_600_000;
    const failures: number[] = ((snap.data()?.failures as number[]) || []).filter((t) => t > windowStart);
    failures.push(now);
    tx.set(ref, { failures, updatedAt: now }, { merge: true });
  });
}

async function assertNotLockedOut(uid: string): Promise<void> {
  const snap = await db.collection(ATTEMPTS_COL).doc(uid).get();
  const windowStart = Date.now() - 3_600_000;
  const failures = ((snap.data()?.failures as number[]) || []).filter((t) => t > windowStart);
  if (failures.length > 10) {
    throw Object.assign(new Error('Too many invalid promo code attempts. Please try again later.'), {
      status: 429,
      code: 'PROMO_ENTRY_LOCKED',
    });
  }
}

async function clearAttempts(uid: string): Promise<void> {
  await db.collection(ATTEMPTS_COL).doc(uid).set({ failures: [], updatedAt: Date.now() }, { merge: true });
}

async function findPromoByCode(code: string): Promise<FirebaseFirestore.DocumentSnapshot | null> {
  const snap = await db.collection(PROMO_DEFINITIONS_COL).where('code', '==', code).limit(1).get();
  return snap.empty ? null : snap.docs[0];
}

function definitionOf(snap: FirebaseFirestore.DocumentSnapshot): PromoCodeDefinition {
  return { id: snap.id, ...(snap.data() as Omit<PromoCodeDefinition, 'id'>) };
}

function usesOf(data: FirebaseFirestore.DocumentData | undefined): number {
  return Math.max(0, Number(data?.held || 0)) + Math.max(0, Number(data?.consumed || 0));
}

/** Save a promo code to the passenger account. Idempotent for the same code. */
export async function addPromoCodeToAccount(passengerUid: string, rawCode: unknown): Promise<{
  saved: boolean;
  alreadySaved: boolean;
  promotionId: string;
  code: string;
  title: string;
  status: AccountPromoStatus;
  message: string;
}> {
  await assertNotLockedOut(passengerUid);
  const code = normalizePromoCode(rawCode);
  if (!codeFormatOk(code)) {
    await failAttempt(passengerUid);
    throw Object.assign(new Error('Promo code not found.'), { status: 404, code: 'PROMO_NOT_FOUND' });
  }
  const promoSnap = await findPromoByCode(code);
  if (!promoSnap) {
    await failAttempt(passengerUid);
    throw Object.assign(new Error('Promo code not found.'), { status: 404, code: 'PROMO_NOT_FOUND' });
  }
  const def = definitionOf(promoSnap);
  const now = Date.now();
  if (def.active !== true) {
    throw Object.assign(new Error('This promotion is no longer available.'), { status: 400, code: 'PROMO_INACTIVE' });
  }
  if (typeof def.expiresAt === 'number' && def.expiresAt > 0 && now > def.expiresAt) {
    throw Object.assign(new Error('This promotion has expired.'), { status: 400, code: 'PROMO_EXPIRED' });
  }
  if (typeof def.startsAt === 'number' && def.startsAt > now) {
    // Still allow saving scheduled codes so they auto-apply when the window opens.
  }

  const usageSnap = await db.collection(PROMO_ACCOUNT_USAGE_COL).doc(`${def.id}_${passengerUid}`).get();
  const uses = usesOf(usageSnap.data());
  const perAccount = typeof def.perAccountLimit === 'number' && def.perAccountLimit > 0 ? def.perAccountLimit : 1;
  if (uses >= perAccount) {
    throw Object.assign(new Error('You have already used this promotion.'), { status: 400, code: 'PROMO_ACCOUNT_LIMIT' });
  }
  if (def.firstRideOnly) {
    const completed = await db
      .collection('trips')
      .where('passengerUid', '==', passengerUid)
      .where('status', '==', 'COMPLETED')
      .limit(1)
      .get();
    if (!completed.empty) {
      throw Object.assign(new Error('This promotion is only for your first ride.'), {
        status: 400,
        code: 'PROMO_FIRST_RIDE_ONLY',
      });
    }
  }

  const savedRef = db.collection(SAVED_COL).doc(savedDocId(passengerUid, def.id));
  const existing = await savedRef.get();
  if (existing.exists && existing.data()?.removedAt == null) {
    await clearAttempts(passengerUid);
    return {
      saved: true,
      alreadySaved: true,
      promotionId: def.id,
      code: def.code,
      title: String(def.name || def.code),
      status: typeof def.startsAt === 'number' && def.startsAt > now ? 'SCHEDULED' : 'ACTIVE',
      message: 'This code is already saved to your account.',
    };
  }

  await savedRef.set({
    passengerUid,
    promotionId: def.id,
    code: def.code,
    title: def.name || def.code,
    savedAt: now,
    removedAt: null,
    source: 'PASSENGER_ENTRY',
  });
  await clearAttempts(passengerUid);
  return {
    saved: true,
    alreadySaved: false,
    promotionId: def.id,
    code: def.code,
    title: String(def.name || def.code),
    status: typeof def.startsAt === 'number' && def.startsAt > now ? 'SCHEDULED' : 'ACTIVE',
    message: 'Promotion saved. It will apply automatically on eligible rides.',
  };
}

export async function removePromoCodeFromAccount(passengerUid: string, promotionId: string): Promise<void> {
  const id = String(promotionId || '').trim();
  if (!id) throw Object.assign(new Error('promotionId is required.'), { status: 400 });
  const ref = db.collection(SAVED_COL).doc(savedDocId(passengerUid, id));
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.passengerUid !== passengerUid) {
    throw Object.assign(new Error('Saved promotion not found.'), { status: 404 });
  }
  await ref.set({ removedAt: Date.now() }, { merge: true });
}

function statusForSaved(
  def: PromoCodeDefinition,
  uses: number,
  now: number,
  completedTrips: number
): { status: AccountPromoStatus; explanation: string } {
  const perAccount = typeof def.perAccountLimit === 'number' && def.perAccountLimit > 0 ? def.perAccountLimit : 1;
  if (uses >= perAccount) return { status: 'USED', explanation: 'Already used on a previous ride.' };
  if (def.active !== true) return { status: 'NOT_ELIGIBLE', explanation: 'This promotion is not active.' };
  if (typeof def.expiresAt === 'number' && def.expiresAt > 0 && now > def.expiresAt) {
    return { status: 'EXPIRED', explanation: 'This promotion has expired.' };
  }
  if (typeof def.startsAt === 'number' && def.startsAt > now) {
    return { status: 'SCHEDULED', explanation: 'This promotion is not active yet.' };
  }
  if (def.firstRideOnly && completedTrips > 0) {
    return { status: 'NOT_ELIGIBLE', explanation: 'Only available on your first ride.' };
  }
  return { status: 'ACTIVE', explanation: 'Saved to your account and ready for eligible rides.' };
}

/** Lists growth offers, saved codes, and used redemptions for Profile → My promotions. */
export async function listAccountPromotions(passengerUid: string): Promise<{
  active: AccountPromotionItem[];
  applied: AccountPromotionItem[];
  used: AccountPromotionItem[];
  expired: AccountPromotionItem[];
  notEligible: AccountPromotionItem[];
}> {
  const now = Date.now();
  const cfg = await getGrowthConfig();
  const profile = await getOrCreatePassengerGrowthProfile(passengerUid, undefined, cfg);
  const remaining = growthRemainingOf(profile);

  const [savedSnap, redemptionsSnap, completedSnap] = await Promise.all([
    db.collection(SAVED_COL).where('passengerUid', '==', passengerUid).limit(50).get(),
    db.collection(PROMO_REDEMPTIONS_COL).where('passengerUid', '==', passengerUid).limit(50).get(),
    db.collection('trips').where('passengerUid', '==', passengerUid).where('status', '==', 'COMPLETED').limit(1).get(),
  ]);
  const completedTrips = completedSnap.size;

  const items: AccountPromotionItem[] = [];

  // Growth offers (welcome / referral / loyalty) — never invent amounts beyond remaining eligibility.
  if (cfg.passengerWelcomeEnabled && !profile.welcomeBlockedReason) {
    if (remaining.welcomeCardRemaining > 0) {
      items.push({
        id: 'growth-welcome-card',
        source: 'GROWTH',
        code: null,
        title: `Welcome ${cfg.passengerWelcomeCardPercent}% off (card)`,
        status: 'ACTIVE',
        percentOff: cfg.passengerWelcomeCardPercent,
        amountOffCents: null,
        discountCents: null,
        explanation: `${remaining.welcomeCardRemaining} card-trip welcome discount${remaining.welcomeCardRemaining === 1 ? '' : 's'} remaining.`,
        expiresAt: profile.welcomeExpiresAtMs,
        fundingSource: 'ELITE_GO',
        tripId: null,
        tripDate: null,
        reference: null,
        promotionId: null,
        canRemove: false,
      });
    }
    if (remaining.welcomeCashRemaining > 0) {
      items.push({
        id: 'growth-welcome-cash',
        source: 'GROWTH',
        code: null,
        title: `Welcome ${cfg.passengerWelcomeCashPercent}% off (cash)`,
        status: 'ACTIVE',
        percentOff: cfg.passengerWelcomeCashPercent,
        amountOffCents: null,
        discountCents: null,
        explanation: `${remaining.welcomeCashRemaining} cash-trip welcome discount${remaining.welcomeCashRemaining === 1 ? '' : 's'} remaining.`,
        expiresAt: profile.welcomeExpiresAtMs,
        fundingSource: 'ELITE_GO',
        tripId: null,
        tripDate: null,
        reference: null,
        promotionId: null,
        canRemove: false,
      });
    }
  }
  if (cfg.passengerReferralEnabled && remaining.referralRemaining > 0 && profile.referredByUid) {
    items.push({
      id: 'growth-referral',
      source: 'GROWTH',
      code: null,
      title: `Referral ${cfg.passengerReferralPercent}% off`,
      status: 'ACTIVE',
      percentOff: cfg.passengerReferralPercent,
      amountOffCents: null,
      discountCents: null,
      explanation: `${remaining.referralRemaining} referral discount${remaining.referralRemaining === 1 ? '' : 's'} remaining.`,
      expiresAt: null,
      fundingSource: 'ELITE_GO',
      tripId: null,
      tripDate: null,
      reference: null,
      promotionId: null,
      canRemove: false,
    });
  }
  if ((profile.availableVoucherCents || 0) > 0) {
    items.push({
      id: 'growth-loyalty-voucher',
      source: 'GROWTH',
      code: null,
      title: 'Loyalty ride credit',
      status: 'ACTIVE',
      percentOff: null,
      amountOffCents: profile.availableVoucherCents,
      discountCents: profile.availableVoucherCents,
      explanation: `R${(profile.availableVoucherCents / 100).toFixed(2)} ride credit ready for eligible trips.`,
      expiresAt: null,
      fundingSource: 'ELITE_GO',
      tripId: null,
      tripDate: null,
      reference: null,
      promotionId: null,
      canRemove: false,
    });
  }

  const activeSaved = savedSnap.docs.filter((d) => d.data()?.removedAt == null);
  for (const doc of activeSaved) {
    const data = doc.data();
    const promotionId = String(data.promotionId || '');
    const promoSnap = await db.collection(PROMO_DEFINITIONS_COL).doc(promotionId).get();
    if (!promoSnap.exists) continue;
    const def = definitionOf(promoSnap);
    const usageSnap = await db.collection(PROMO_ACCOUNT_USAGE_COL).doc(`${promotionId}_${passengerUid}`).get();
    const uses = usesOf(usageSnap.data());
    const { status, explanation } = statusForSaved(def, uses, now, completedTrips);
    items.push({
      id: doc.id,
      source: 'SAVED_CODE',
      code: def.code,
      title: String(def.name || def.code),
      status,
      percentOff: typeof def.percentOff === 'number' ? def.percentOff : null,
      amountOffCents: typeof def.amountOffCents === 'number' ? def.amountOffCents : null,
      discountCents: null,
      explanation,
      expiresAt: typeof def.expiresAt === 'number' ? def.expiresAt : null,
      fundingSource: def.fundingSource === 'SPONSOR' || def.sponsorId ? 'SPONSOR' : 'ELITE_GO',
      tripId: null,
      tripDate: null,
      reference: null,
      promotionId,
      canRemove: status === 'ACTIVE' || status === 'SCHEDULED' || status === 'NOT_ELIGIBLE',
    });
  }

  for (const doc of redemptionsSnap.docs) {
    const data = doc.data() || {};
    const status = String(data.status || '');
    if (status !== 'CONSUMED' && status !== 'REVERSED') continue;
    const ev = data.evaluation || {};
    items.push({
      id: `redemption-${doc.id}`,
      source: 'REDEMPTION',
      code: ev.code || data.code || null,
      title: String(ev.promoName || ev.code || 'Promotion'),
      status: 'USED',
      percentOff: null,
      amountOffCents: null,
      discountCents: Number(ev.discountCents) || Number(data.discountCents) || null,
      explanation:
        status === 'REVERSED'
          ? 'Discount reversed after a refund.'
          : `Saved R${(((Number(ev.discountCents) || 0) / 100)).toFixed(2)} on this ride.`,
      expiresAt: null,
      fundingSource: ev.fundingSource || null,
      tripId: doc.id,
      tripDate: Number(data.consumedAt || data.updatedAt || data.createdAt) || null,
      reference: String(data.transactionRef || doc.id).slice(0, 24),
      promotionId: ev.promotionId || data.promotionId || null,
      canRemove: false,
    });
  }

  const sortKey = (a: AccountPromotionItem, b: AccountPromotionItem) =>
    (b.tripDate || b.expiresAt || 0) - (a.tripDate || a.expiresAt || 0);

  const active = items.filter((i) => i.status === 'ACTIVE' || i.status === 'SCHEDULED').sort(sortKey);
  const applied = items.filter((i) => i.status === 'APPLIED').sort(sortKey);
  const used = items.filter((i) => i.status === 'USED').sort(sortKey);
  const expired = items.filter((i) => i.status === 'EXPIRED').sort(sortKey);
  const notEligible = items.filter((i) => i.status === 'NOT_ELIGIBLE').sort(sortKey);
  return { active, applied, used, expired, notEligible };
}

/** Pure: pick the single best discount. Highest cents wins; earlier expiry; growth over codes on ties. */
export function bestAccountDiscount(candidates: AccountDiscountCandidate[]): AccountDiscountCandidate | null {
  if (!candidates.length) return null;
  return candidates.slice().sort((a, b) => {
    if (b.discountCents !== a.discountCents) return b.discountCents - a.discountCents;
    const aExp = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
    const bExp = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
    if (aExp !== bExp) return aExp - bExp;
    if (a.source !== b.source) return a.source === 'GROWTH' ? -1 : 1;
    return (a.code || '').localeCompare(b.code || '');
  })[0];
}

export async function loadAccountDiscountContext(params: {
  passengerUid: string;
  fareCents: number;
  categoryId?: string | null;
  rideProduct?: string | null;
  pickup?: { latitude: number; longitude: number } | null;
  paymentMethod?: 'CASH' | 'ELECTRONIC' | 'TOKENS' | null;
  paymentProvider?: 'CARD' | 'PAYSHAP' | null;
  paymentChannel?: GrowthPaymentChannel | null;
  nowMs?: number;
}): Promise<{ candidates: AccountDiscountCandidate[]; best: AccountDiscountCandidate | null }> {
  const nowMs = params.nowMs ?? Date.now();
  const fareCents = Math.max(0, Math.floor(params.fareCents));
  const channel =
    params.paymentChannel ||
    resolveGrowthPaymentChannel(params.paymentMethod ?? 'ELECTRONIC', params.paymentProvider ?? 'CARD');

  const candidates: AccountDiscountCandidate[] = [];

  try {
    const growth = await evaluatePassengerPromoForQuote({
      passengerUid: params.passengerUid,
      fareCents,
      paymentChannel: channel,
    });
    if (growth.bestPromo.discountCents > 0 && growth.bestPromo.promoKind !== 'NONE') {
      candidates.push({
        source: 'GROWTH',
        title: growth.bestPromo.reason || growth.bestPromo.promoKind,
        code: null,
        promotionId: null,
        discountCents: growth.bestPromo.discountCents,
        originalFareCents: growth.bestPromo.originalFareCents,
        payableCents: growth.bestPromo.finalFareCents,
        percentOff: discountPercentDisplay(growth.bestPromo.discountCents, growth.bestPromo.originalFareCents),
        fundingSource: growth.bestPromo.fundingSource || 'ELITE_GO',
        explanation: growth.bestPromo.reason,
        expiresAt: null,
        promoKind: growth.bestPromo.promoKind,
      });
    }
  } catch {
    /* growth preview must not break quotes */
  }

  const savedSnap = await db
    .collection(SAVED_COL)
    .where('passengerUid', '==', params.passengerUid)
    .limit(30)
    .get();
  for (const doc of savedSnap.docs) {
    if (doc.data()?.removedAt != null) continue;
    const code = normalizePromoCode(doc.data()?.code);
    if (!code) continue;
    const ev = await previewPromoCode({
      passengerUid: params.passengerUid,
      code,
      fareCents,
      categoryId: params.categoryId,
      rideProduct: params.rideProduct,
      pickup: params.pickup,
      nowMs,
    });
    if (!ev.eligible || ev.discountCents <= 0) continue;
    const promoSnap = await db.collection(PROMO_DEFINITIONS_COL).doc(ev.promotionId).get();
    const expiresAt =
      promoSnap.exists && typeof promoSnap.data()?.expiresAt === 'number' ? Number(promoSnap.data()!.expiresAt) : null;
    candidates.push({
      source: 'SAVED_CODE',
      title: ev.promoName || ev.code,
      code: ev.code,
      promotionId: ev.promotionId,
      discountCents: ev.discountCents,
      originalFareCents: ev.originalFareCents,
      payableCents: ev.payableCents,
      percentOff: discountPercentDisplay(ev.discountCents, ev.originalFareCents),
      fundingSource: ev.fundingSource,
      explanation: ev.reason || 'Saved promotion applied to this fare.',
      expiresAt,
    });
  }

  return { candidates, best: bestAccountDiscount(candidates) };
}

/** Convenience for quotes: evaluate the winning discount for one category fare. */
export async function bestDiscountForCategory(params: {
  passengerUid: string;
  fareCents: number;
  categoryId: string;
  rideProduct?: string | null;
  pickup?: { latitude: number; longitude: number } | null;
  paymentMethod?: 'CASH' | 'ELECTRONIC' | 'TOKENS' | null;
  paymentProvider?: 'CARD' | 'PAYSHAP' | null;
  nowMs?: number;
}) {
  const { best } = await loadAccountDiscountContext(params);
  return best;
}
