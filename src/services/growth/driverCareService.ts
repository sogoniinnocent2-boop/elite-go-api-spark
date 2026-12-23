/**
 * ELITE GO DRIVER CARE — MONTH-END SUPPORT (Weeks 3 & 4)
 *
 * Covers Part 6:
 *  - Configurable Week 3 / Week 4 driver campaigns (no hardcoded calendar)
 *  - Fuel Assistance Rewards wallet (budget-backed only)
 *  - Month-End Cashback tracking
 *  - Voluntary Emergency Assistance applications (admin reviewed; NO automatic loans/debt)
 *  - Earnings & Expense Planner with explicit estimate disclaimer
 *  - Safe Driving & Rest support (never rewards fatigue)
 *  - Honest dispatch priority flag (`prioritySupported: false` unless real dispatch flag configured)
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { Query } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import { collectAll } from '../firestoreScan';
import { parsePageRequest, readPage, toPaged, type PageRequest, type Paged } from '../adminPagination';
import { getDriverBalance, getDriverTransactions } from '../ledgerService';
import { getWorkSessionSummary, listDriverExpenses } from '../driverExperienceService';
import { deferNotificationForDriving, isDriverActivelyDriving, sendNotificationToUser } from '../notificationService';
import { getGrowthConfig, listGrowthCampaigns } from './growthConfigService';
import { getOrCreateDriverGrowthWallet, GrowthTransaction } from './growthProgramService';

const ASSISTANCE_COL = 'growthAssistanceApplications';
const TX_COL = 'growthTransactions';
const WALLETS_COL = 'growthDriverWallets';

export type AssistanceKind = 'FUEL_ASSISTANCE' | 'EMERGENCY_SUPPORT' | 'PARTNER_SUPPORT';

export interface EmergencyAssistanceApplication {
  applicationId: string;
  driverUid: string;
  kind: AssistanceKind;
  requestedAmountCents: number;
  approvedAmountCents: number | null;
  reason: string;
  status: 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  fundingSource: string | null;
  adminReviewerUid: string | null;
  adminNotes: string | null;
  notDebtDisclosure: string;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
}

export async function getDriverCareDashboard(driverUid: string, nowMs = Date.now()) {
  const cfg = await getGrowthConfig();
  const [wallet, ledgerWallet, ledgerTxs, expenses, campaigns, workSummary, goalSnap, assistanceSnap] =
    await Promise.all([
      getOrCreateDriverGrowthWallet(driverUid, cfg),
      getDriverBalance(driverUid),
      getDriverTransactions(driverUid, 400),
      listDriverExpenses(driverUid, 200),
      listGrowthCampaigns({ audience: 'DRIVER', status: 'ACTIVE', activeAtMs: nowMs }),
      getWorkSessionSummary(driverUid).catch(() => null),
      db.collection('users').doc(driverUid).collection('goals').doc('driverCareMonthly').get(),
      db.collection(ASSISTANCE_COL).where('driverUid', '==', driverUid).limit(20).get(),
    ]);

  const offset = 2 * 60 * 60 * 1000;
  const nowJozi = new Date(nowMs + offset);
  const monthStartMs =
    Date.UTC(nowJozi.getUTCFullYear(), nowJozi.getUTCMonth(), 1, 0, 0, 0) - offset;
  const dayOfWeek = nowJozi.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const weekStartMs =
    Date.UTC(
      nowJozi.getUTCFullYear(),
      nowJozi.getUTCMonth(),
      nowJozi.getUTCDate() - daysSinceMonday,
      0,
      0,
      0
    ) - offset;

  let monthGrossCents = 0;
  let monthCommissionCents = 0;
  let weekGrossCents = 0;
  let weekCommissionCents = 0;
  for (const t of ledgerTxs) {
    if (t.status === 'REVERSED') continue;
    if (t.createdAt >= monthStartMs) {
      if (t.type === 'TRIP_EARNING' || t.type === 'TIP_CREDIT') monthGrossCents += t.amountCents;
      if (t.type === 'PLATFORM_COMMISSION' || t.type === 'CASH_COMMISSION_OWED') {
        monthCommissionCents += Math.abs(t.amountCents);
      }
    }
    if (t.createdAt >= weekStartMs) {
      if (t.type === 'TRIP_EARNING' || t.type === 'TIP_CREDIT') weekGrossCents += t.amountCents;
      if (t.type === 'PLATFORM_COMMISSION' || t.type === 'CASH_COMMISSION_OWED') {
        weekCommissionCents += Math.abs(t.amountCents);
      }
    }
  }

  let monthFuelExpenseCents = 0;
  let monthMaintenanceExpenseCents = 0;
  let monthOtherExpenseCents = 0;
  let weekExpenseCents = 0;
  for (const e of expenses) {
    const amt = Number(e.amountCents) || 0;
    if ((e.incurredAt ?? 0) >= weekStartMs) weekExpenseCents += amt;
    if ((e.incurredAt ?? 0) >= monthStartMs) {
      const cat = String(e.category || '').toUpperCase();
      if (cat === 'FUEL') monthFuelExpenseCents += amt;
      else if (cat === 'MAINTENANCE' || cat === 'TYRES' || cat === 'SERVICE') {
        monthMaintenanceExpenseCents += amt;
      } else {
        monthOtherExpenseCents += amt;
      }
    }
  }

  const totalMonthExpensesCents =
    monthFuelExpenseCents + monthMaintenanceExpenseCents + monthOtherExpenseCents;
  const monthNetEstimatedCents =
    monthGrossCents - monthCommissionCents - totalMonthExpensesCents;
  const weekNetEstimatedCents = weekGrossCents - weekCommissionCents - weekExpenseCents;

  const monthlyGoalData = goalSnap.exists ? goalSnap.data()! : { targetNetCents: 0, label: '' };

  // Bound progress reads to active Care campaign IDs only (getAll) — never full subcollection scan.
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
  const careCampaigns = mergeGrowthCampaignProgress(campaigns, progressByCamp);

  const week3Or4Campaigns = careCampaigns.filter((c) =>
    [
      'MONTH_END_WEEK_3',
      'MONTH_END_WEEK_4',
      'MONTH_END_TRIP_BONUS',
      'FUEL_ASSISTANCE',
      'MONTH_END_CASHBACK',
      'MONTH_END_PRIORITY',
    ].includes(String(c.kind || ''))
  );

  const assistanceApplications = assistanceSnap.docs
    .map((d) => d.data() as EmergencyAssistanceApplication)
    .sort((a, b) => b.createdAt - a.createdAt);

  return {
    title: 'Elite Driver Care',
    greeting:
      'Elite Go values your hard work. Explore this month\'s driver support rewards and keep your journeys safe.',
    monthEarnings: {
      currency: 'ZAR',
      grossTripEarningsCents: monthGrossCents,
      platformCommissionCents: monthCommissionCents,
      fuelExpensesCents: monthFuelExpenseCents,
      maintenanceExpensesCents: monthMaintenanceExpenseCents,
      otherExpensesCents: monthOtherExpenseCents,
      totalExpensesCents: totalMonthExpensesCents,
      estimatedNetEarningsCents: monthNetEstimatedCents,
      weekEstimatedNetEarningsCents: weekNetEstimatedCents,
      availableLedgerBalanceCents: ledgerWallet.availableBalanceCents,
      pendingLedgerBalanceCents: ledgerWallet.pendingBalanceCents,
      isEstimate: true,
      disclaimer:
        'Estimated net earnings combine recorded platform earnings and expenses you logged. Estimates are not verified financial or tax advice.',
    },
    earningsPlanner: {
      monthlyNetGoalCents: monthlyGoalData.targetNetCents ?? 0,
      goalLabel: monthlyGoalData.label || 'Monthly Net Earnings Goal',
      reachedNetCents: monthNetEstimatedCents,
      remainingToGoalCents: Math.max(0, (monthlyGoalData.targetNetCents ?? 0) - monthNetEstimatedCents),
      isEstimate: true,
    },
    fuelAssistanceWallet: {
      balanceCents: wallet.fuelWalletBalanceCents,
      totalEarnedCents: wallet.totalFuelRewardsCents,
      note: 'Fuel credits apply only under approved company or partner campaign budgets.',
    },
    rewardsWallet: {
      balanceCents: wallet.rewardWalletBalanceCents,
      totalNewDriverRewardsCents: wallet.totalNewDriverRewardsCents,
      totalReferralRewardsCents: wallet.totalReferralRewardsCents,
      totalCampaignRewardsCents: wallet.totalCampaignRewardsCents,
      nextRewardPayoutDate: wallet.nextRewardPayoutDate,
    },
    activeSupportCampaigns: careCampaigns,
    monthEndSupportActive: week3Or4Campaigns.length > 0,
    monthEndDispatchPriority: {
      supported: cfg.monthEndDispatchPrioritySupported,
      note: cfg.monthEndDispatchPrioritySupported
        ? 'Fair priority campaigns may operate in designated areas.'
        : 'Priority dispatch is not enabled in the current dispatch engine — no false priority is promised.',
    },
    assistanceProgramme: {
      maxCapCents: cfg.emergencyAssistanceMaxCents,
      minCompletedTripsRequired: cfg.emergencyAssistanceMinDriverTrips,
      driverCompletedTrips: wallet.eligibleCompletedTrips,
      eligibleToApply: wallet.eligibleCompletedTrips >= cfg.emergencyAssistanceMinDriverTrips,
      noAutoLoanNotice:
        'Voluntary support applications require admin review. Elite Go does not issue automatic loans or debt obligations.',
      applications: assistanceApplications,
    },
    restAndSafetySupport: {
      warnings: workSummary?.warnings ?? [],
      canReceiveNewOffers: workSummary?.canReceiveNewOffers ?? true,
      onlineHoursCurrentSession: Number((((workSummary?.onlineMs ?? 0) / 3_600_000) || 0).toFixed(2)),
      reminders: [
        'Take regular rest breaks — bonuses never reward driving while fatigued.',
        'Perform a quick pre-trip vehicle inspection before heading out.',
      ],
    },
  };
}

export async function setDriverCareMonthlyGoal(
  driverUid: string,
  targetNetCents: number,
  label?: string
) {
  if (!Number.isInteger(targetNetCents) || targetNetCents < 0 || targetNetCents > 50_000_000) {
    throw Object.assign(new Error('targetNetCents must be an integer between 0 and 500,000 ZAR.'), {
      status: 400,
    });
  }
  const doc = {
    targetNetCents,
    label: (label || 'Monthly Net Earnings Goal').trim().slice(0, 80),
    updatedAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('goals').doc('driverCareMonthly').set(doc);
  return doc;
}

export async function submitEmergencyAssistanceApplication(
  driverUid: string,
  body: {
    kind: AssistanceKind;
    requestedAmountCents: number;
    reason: string;
  }
): Promise<EmergencyAssistanceApplication> {
  const cfg = await getGrowthConfig();
  const [userSnap, wallet, existingSnap] = await Promise.all([
    db.collection('users').doc(driverUid).get(),
    getOrCreateDriverGrowthWallet(driverUid, cfg),
    db.collection(ASSISTANCE_COL).where('driverUid', '==', driverUid).where('status', '==', 'SUBMITTED').limit(1).get(),
  ]);

  const u = userSnap.data() ?? {};
  if (u.verificationStatus !== 'APPROVED') {
    throw Object.assign(new Error('Only verified approved drivers can apply for Driver Care assistance.'), {
      status: 403,
    });
  }
  if (!existingSnap.empty) {
    throw Object.assign(new Error('You already have a pending assistance application under review.'), {
      status: 409,
    });
  }
  if (!Number.isInteger(body.requestedAmountCents) || body.requestedAmountCents <= 0) {
    throw Object.assign(new Error('requestedAmountCents must be a positive integer.'), { status: 400 });
  }
  if (body.requestedAmountCents > cfg.emergencyAssistanceMaxCents) {
    throw Object.assign(
      new Error(`Requested amount exceeds programme cap of R${(cfg.emergencyAssistanceMaxCents / 100).toFixed(2)}.`),
      { status: 400 }
    );
  }
  const reason = String(body.reason || '').trim();
  if (reason.length < 10) {
    throw Object.assign(new Error('Please describe your assistance need (at least 10 characters).'), { status: 400 });
  }
  if (wallet.eligibleCompletedTrips < cfg.emergencyAssistanceMinDriverTrips) {
    throw Object.assign(
      new Error(
        `At least ${cfg.emergencyAssistanceMinDriverTrips} verified completed trips are required to apply.`
      ),
      { status: 403 }
    );
  }

  const now = Date.now();
  const applicationId = `ast_${crypto.randomBytes(8).toString('hex')}`;
  const doc: EmergencyAssistanceApplication = {
    applicationId,
    driverUid,
    kind: body.kind,
    requestedAmountCents: body.requestedAmountCents,
    approvedAmountCents: null,
    reason: reason.slice(0, 1000),
    status: 'SUBMITTED', // NEVER auto-approved; no debt obligation created
    fundingSource: null,
    adminReviewerUid: null,
    adminNotes: null,
    notDebtDisclosure:
      'Voluntary company/partner assistance application only. Not an automatic loan or credit facility.',
    createdAt: now,
    updatedAt: now,
    reviewedAt: null,
  };

  await db.collection(ASSISTANCE_COL).doc(applicationId).set(doc);
  return doc;
}

export async function adminListAssistanceApplications(
  status?: string,
  page?: PageRequest
): Promise<Paged<EmergencyAssistanceApplication>> {
  let base: Query = db.collection(ASSISTANCE_COL);
  if (status) base = base.where('status', '==', status);
  const p = await readPage(base, page ?? parsePageRequest({}, { limit: 100 }));
  const rows = p.docs.map((d) => d.data() as EmergencyAssistanceApplication).sort((a, b) => b.createdAt - a.createdAt);
  return toPaged(p, rows);
}

export async function adminReviewAssistanceApplication(params: {
  adminUid: string;
  applicationId: string;
  decision: 'APPROVED' | 'REJECTED';
  approvedAmountCents?: number;
  fundingSource?: string;
  notes?: string;
}): Promise<EmergencyAssistanceApplication> {
  const cfg = await getGrowthConfig();
  const ref = db.collection(ASSISTANCE_COL).doc(params.applicationId);
  const now = Date.now();

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('Assistance application not found.'), { status: 404 });
    const current = snap.data() as EmergencyAssistanceApplication;
    if (current.status !== 'SUBMITTED') {
      throw Object.assign(new Error(`Application already ${current.status}.`), { status: 409 });
    }
    const wRef = db.collection(WALLETS_COL).doc(current.driverUid);
    const wSnap = params.decision === 'APPROVED' ? await tx.get(wRef) : null;

    let approvedAmount: number | null = null;
    const fundingSource =
      params.decision === 'APPROVED'
        ? (params.fundingSource || 'ELITE_GO_DRIVER_CARE_FUND').slice(0, 80)
        : null;

    if (params.decision === 'APPROVED') {
      approvedAmount = params.approvedAmountCents ?? current.requestedAmountCents;
      if (
        !Number.isInteger(approvedAmount) ||
        approvedAmount <= 0 ||
        approvedAmount > cfg.emergencyAssistanceMaxCents
      ) {
        throw Object.assign(new Error('Approved amount must be within programme cap.'), { status: 400 });
      }

      const txId = crypto
        .createHash('sha256')
        .update(`assist:${current.applicationId}`)
        .digest('hex')
        .slice(0, 24);
      const gTx: GrowthTransaction = {
        transactionId: txId,
        transactionRef: `EGW-${txId.slice(0, 10).toUpperCase()}`,
        uid: current.driverUid,
        role: 'DRIVER',
        type: current.kind === 'FUEL_ASSISTANCE' ? 'FUEL_ASSISTANCE_CREDIT' : 'EMERGENCY_ASSISTANCE_GRANT',
        amountCents: approvedAmount,
        currency: 'ZAR',
        fundingSource: fundingSource!,
        paymentStatus: 'CREDITED_WALLET',
        tripId: null,
        campaignId: null,
        relatedTransactionId: null,
        calculation: { applicationId: current.applicationId, kind: current.kind },
        auditNote: `Admin-approved voluntary Driver Care support (${params.notes || 'Approved'})`,
        createdAt: now,
        reversedAt: null,
      };
      tx.create(db.collection(TX_COL).doc(txId), gTx);

      if (wSnap && wSnap.exists) {
        const w = wSnap.data()!;
        if (current.kind === 'FUEL_ASSISTANCE') {
          tx.set(
            wRef,
            {
              fuelWalletBalanceCents: (w.fuelWalletBalanceCents || 0) + approvedAmount,
              totalFuelRewardsCents: (w.totalFuelRewardsCents || 0) + approvedAmount,
              updatedAt: now,
            },
            { merge: true }
          );
        } else {
          tx.set(
            wRef,
            {
              rewardWalletBalanceCents: (w.rewardWalletBalanceCents || 0) + approvedAmount,
              totalCampaignRewardsCents: (w.totalCampaignRewardsCents || 0) + approvedAmount,
              updatedAt: now,
            },
            { merge: true }
          );
        }
      }
    }

    const next: EmergencyAssistanceApplication = {
      ...current,
      status: params.decision,
      approvedAmountCents: approvedAmount,
      fundingSource,
      adminReviewerUid: params.adminUid,
      adminNotes: (params.notes || '').slice(0, 500) || null,
      reviewedAt: now,
      updatedAt: now,
    };
    tx.set(ref, next);
    return next;
  });

  await db.collection('admin_audit_logs').add({
    action: 'REVIEW_DRIVER_CARE_ASSISTANCE',
    adminUid: params.adminUid,
    applicationId: params.applicationId,
    decision: params.decision,
    approvedAmountCents: updated.approvedAmountCents,
    timestamp: FieldValue.serverTimestamp(),
  });

  await sendNotificationToUser(
    updated.driverUid,
    'DRIVER',
    {
      title:
        params.decision === 'APPROVED'
          ? 'Driver Care Assistance Approved'
          : 'Driver Care Application Update',
      body:
        params.decision === 'APPROVED'
          ? `Your Driver Care assistance request for R${((updated.approvedAmountCents ?? 0) / 100).toFixed(2)} has been approved.`
          : 'Your Driver Care assistance application was reviewed. Open Elite Driver Care for notes.',
    },
    {
      eventType: 'DRIVER_CARE_ALERT',
      idempotencyKey: `assist-${updated.applicationId}`,
    }
  ).catch(() => {});

  return updated;
}

export async function broadcastMonthEndDriverCareNotice(
  adminUid: string,
  campaignTitle: string,
  driverUids?: string[]
) {
  const docs: FirebaseFirestore.DocumentSnapshot[] = driverUids?.length
    ? await Promise.all(driverUids.slice(0, 100).map((id) => db.collection('users').doc(id).get()))
    : await collectAll(db.collection('users').where('role', '==', 'DRIVER'), { label: 'driver-care-broadcast', ceiling: 50_000 }); // EVERY driver (was: the first 200)

  let notified = 0;
  let deferred = 0;
  const dateKey = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < docs.length; i += 10) {
    await Promise.all(
      docs.slice(i, i + 10).map(async (doc) => {
        if (!doc.exists) return;
        const u = doc.data() ?? {};
        if (u.verificationStatus !== 'APPROVED' || u.status === 'SUSPENDED') return;
        const idempotencyKey = `care-notice-${doc.id}-${dateKey}-${campaignTitle.slice(0, 16)}`;
        const payload = {
          title: 'Elite Driver Care Active',
          body: 'Elite Driver Care is active this week. Check your app for available rewards and support campaigns.',
        };
        const driving = await isDriverActivelyDriving(doc.id, u).catch(() => false);
        if (driving) {
          await deferNotificationForDriving({
            uid: doc.id,
            recipientRole: 'DRIVER',
            payload,
            options: { eventType: 'DRIVER_CARE_ALERT', idempotencyKey },
            reason: 'ACTIVE_DRIVING',
          }).catch(() => {});
          deferred += 1;
        } else {
          await sendNotificationToUser(doc.id, 'DRIVER', payload, {
            eventType: 'DRIVER_CARE_ALERT',
            idempotencyKey,
          }).catch(() => {});
          notified += 1;
        }
      })
    );
  }
  await db.collection('admin_audit_logs').add({
    action: 'BROADCAST_DRIVER_CARE_NOTICE',
    adminUid,
    notified,
    deferred,
    timestamp: FieldValue.serverTimestamp(),
  });
  return { notified, deferred };
}
