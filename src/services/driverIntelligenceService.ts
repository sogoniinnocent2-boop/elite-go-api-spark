/**
 * Elite Go — Shared Driver Intelligence Engine + Expansion features (1–12)
 * Deterministic calculations only. Never fabricates demand, earnings, or partners.
 * Never mutates ledger, auto-approves drivers, or claims emergency dispatch.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll, countOf } from './firestoreScan';
import { parsePageRequest, readPage, toPaged, type PageRequest, type Paged } from './adminPagination';
import { getDriverBalance, getDriverTransactions } from './ledgerService';
import { isExcludedFromBusinessReporting } from './ledgerReporting';
import { listDriverExpenses } from './driverExperienceService';
import { getDemandSummary } from './driverPortalService';
import { getWorkSessionSummary, getWorkRestPolicy } from './driverExperienceService';

function ref(prefix: string) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

async function audit(action: string, actorUid: string, detail: Record<string, unknown>) {
  await db.collection('admin_audit_logs').add({
    action,
    actorUid,
    ...detail,
    at: Date.now(),
    timestamp: FieldValue.serverTimestamp(),
  });
}

function startOfPeriod(period: 'day' | 'week' | 'month', now = Date.now()): number {
  const d = new Date(now);
  // Africa/Johannesburg approx via UTC+2 offset for summaries (deterministic)
  const jozi = new Date(d.getTime() + 2 * 3600 * 1000);
  if (period === 'day') {
    jozi.setUTCHours(0, 0, 0, 0);
    return jozi.getTime() - 2 * 3600 * 1000;
  }
  if (period === 'week') {
    const day = jozi.getUTCDay() || 7;
    jozi.setUTCDate(jozi.getUTCDate() - day + 1);
    jozi.setUTCHours(0, 0, 0, 0);
    return jozi.getTime() - 2 * 3600 * 1000;
  }
  jozi.setUTCDate(1);
  jozi.setUTCHours(0, 0, 0, 0);
  return jozi.getTime() - 2 * 3600 * 1000;
}

// ─── Offline queue worker ─────────────────────────────────────────────────────

export const PROCESSABLE_OFFLINE = new Set([
  'SYNC_PING',
  'WORK_EVENT',
  'MARK_ANNOUNCEMENT_READ',
  'HEARTBEAT_MIRROR',
]);

export async function processOfflineActionQueue(driverUid: string, limitN = 20) {
  const snap = await db
    .collection('users')
    .doc(driverUid)
    .collection('offlineActionQueue')
    .where('status', '==', 'QUEUED')
    .limit(limitN)
    .get()
    .catch(async () => {
      const all = await db
        .collection('users')
        .doc(driverUid)
        .collection('offlineActionQueue')
        .limit(limitN)
        .get();
      return {
        docs: all.docs.filter((d) => d.data().status === 'QUEUED'),
      };
    });

  const results: Array<{ clientActionId: string; status: string; note: string }> = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    const type = String(data.actionType || '');
    if (!PROCESSABLE_OFFLINE.has(type)) {
      await doc.ref.set(
        {
          status: 'REJECTED',
          serverAck: false,
          processedAt: Date.now(),
          note: 'Action type cannot be applied offline — requires online trip/financial confirmation.',
        },
        { merge: true }
      );
      results.push({
        clientActionId: data.clientActionId,
        status: 'REJECTED',
        note: 'Trip/financial mutations are never applied from offline queue.',
      });
      continue;
    }
    // Idempotent apply for safe types
    await doc.ref.set(
      {
        status: 'APPLIED',
        serverAck: true,
        processedAt: Date.now(),
        note: 'Safe non-financial action acknowledged.',
      },
      { merge: true }
    );
    results.push({
      clientActionId: data.clientActionId,
      status: 'APPLIED',
      note: 'Processed.',
    });
  }
  const pending = await db
    .collection('users')
    .doc(driverUid)
    .collection('offlineActionQueue')
    .where('status', '==', 'QUEUED')
    .limit(50)
    .get()
    .catch(async () => ({ size: 0 }));
  await db.collection('users').doc(driverUid).set(
    { pendingOfflineActionsCount: (pending as any).size ?? (pending as any).docs?.length ?? 0 },
    { merge: true }
  );
  return {
    processed: results,
    note: 'Only non-trip, non-financial actions can be server-acked from the offline queue.',
  };
}

// ─── Feature 1 — Smart Earnings Coach ─────────────────────────────────────────

export async function getEarningsCoach(driverUid: string) {
  const txs = await getDriverTransactions(driverUid, 500);
  const expenses = await listDriverExpenses(driverUid, 200);
  const wallet = await getDriverBalance(driverUid);
  const work = await getWorkSessionSummary(driverUid);
  const now = Date.now();

  function summarize(fromMs: number) {
    let gross = 0;
    let commission = 0;
    let tips = 0;
    let fees = 0;
    for (const t of txs) {
      if (t.createdAt < fromMs || t.status === 'REVERSED') continue;
      if (isExcludedFromBusinessReporting(t.tripId)) continue;
      if (t.type === 'TRIP_EARNING') gross += t.amountCents;
      if (t.type === 'PLATFORM_COMMISSION') commission += Math.abs(t.amountCents);
      if (t.type === 'TIP_CREDIT') tips += t.amountCents;
      if (t.type === 'WITHDRAWAL_FEE' || t.type === 'ADJUSTMENT') fees += Math.abs(t.amountCents);
    }
    const expenseCents = expenses
      .filter((e) => (e.incurredAt ?? 0) >= fromMs)
      .reduce((s, e) => s + (e.amountCents || 0), 0);
    const estimatedNet = gross + tips - commission - fees - expenseCents;
    return {
      fromMs,
      toMs: now,
      grossTripEarningsCents: gross,
      platformCommissionCents: commission,
      tipsCents: tips,
      feesCents: fees,
      personalExpensesCents: expenseCents,
      estimatedNetCents: estimatedNet,
      source: 'Stage 6 ledger + personal expense log',
    };
  }

  const day = summarize(startOfPeriod('day', now));
  const week = summarize(startOfPeriod('week', now));
  const month = summarize(startOfPeriod('month', now));
  const prevWeekStart = startOfPeriod('week', now) - 7 * 24 * 3600 * 1000;
  const prevWeekEnd = startOfPeriod('week', now);
  let prevGross = 0;
  for (const t of txs) {
    if (t.createdAt < prevWeekStart || t.createdAt >= prevWeekEnd || t.status === 'REVERSED') continue;
    if (isExcludedFromBusinessReporting(t.tripId)) continue;
    if (t.type === 'TRIP_EARNING') prevGross += t.amountCents;
  }

  const onlineHours = Math.max(work.onlineMs / 3600000, 0);
  const earningsPerHourCents =
    onlineHours >= 0.25 ? Math.round(week.grossTripEarningsCents / onlineHours) : null;

  // Distance from completed trips this week (best-effort)
  const trips = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', '==', 'COMPLETED')
    .limit(100)
    .get();
  let weekKm = 0;
  let weekKmSamples = 0;
  const weekStart = startOfPeriod('week', now);
  for (const d of trips.docs) {
    const t = d.data();
    const completedAt = t.completedAt ?? t.updatedAt ?? 0;
    if (completedAt < weekStart) continue;
    if (typeof t.distanceKm === 'number' && t.distanceKm > 0) {
      weekKm += t.distanceKm;
      weekKmSamples++;
    }
  }
  const costPerKmCents =
    weekKmSamples >= 3 && weekKm > 0
      ? Math.round(week.personalExpensesCents / weekKm)
      : null;

  const recommendations: string[] = [];
  if (prevGross > 0 && week.grossTripEarningsCents < prevGross * 0.7) {
    recommendations.push(
      'Gross trip earnings this week are materially below last week (ledger-based). Review online hours and demand areas — this is not a forecast.'
    );
  }
  if (week.personalExpensesCents > week.grossTripEarningsCents * 0.4 && week.grossTripEarningsCents > 0) {
    recommendations.push(
      'Personal expense log is high relative to gross trip earnings this week. Expenses are not ledger deductions.'
    );
  }
  if (earningsPerHourCents == null) {
    recommendations.push(
      'Earnings per working hour needs more online session time (â‰¥15 minutes) for a reliable estimate.'
    );
  }

  return {
    wallet: {
      availableBalanceCents: wallet.availableBalanceCents,
      pendingBalanceCents: wallet.pendingBalanceCents,
      note: 'Available = settled withdrawable. Estimated net below is not the same as available funds.',
    },
    periods: { day, week, month },
    comparison: {
      thisWeekGrossCents: week.grossTripEarningsCents,
      previousWeekGrossCents: prevGross,
      deltaCents: week.grossTripEarningsCents - prevGross,
    },
    rates: {
      earningsPerOnlineHourCents: earningsPerHourCents,
      costPerKmCents,
      weekDistanceKm: weekKmSamples >= 3 ? Math.round(weekKm * 10) / 10 : null,
      insufficientDistanceSamples: weekKmSamples < 3,
    },
    recommendations,
    generatedAt: now,
    advisoryOnly: true,
  };
}

// ─── Feature 2 — Demand heatmap enhancement ───────────────────────────────────

export async function getDemandHeatmap(_driverUid: string) {
  const base = await getDemandSummary();
  const areas = base.areas ?? [];
  const maxCount = Math.max(1, ...areas.map((a) => a.requestCount || 0));
  const cells = areas.map((a) => {
    const requestCount = a.requestCount || 0;
    const intensity = Math.round((requestCount / maxCount) * 100) / 100;
    return {
      label: a.label,
      requestCount,
      latitude: a.latitude,
      longitude: a.longitude,
      intensity,
      confidence:
        requestCount >= 10 ? 'HIGH' : requestCount >= 5 ? 'MEDIUM' : 'LOW',
    };
  });
  return {
    cells,
    minRequestsThreshold: 2,
    windowHours: base.windowHours,
    generatedAt: base.generatedAt ?? Date.now(),
    lastUpdated: base.generatedAt ?? Date.now(),
    freshnessNote: `Aggregated last ${base.windowHours}h request cells only — not live passenger pins.`,
    insufficientData: !base.sufficient || cells.length === 0,
    note:
      !base.sufficient || cells.length === 0
        ? 'Insufficient aggregated demand evidence to display a heatmap.'
        : 'Heatmap uses privacy-thresholded aggregates. No individual passenger locations.',
  };
}

// ─── Feature 3 — Vehicle Health Intelligence ──────────────────────────────────

export async function getVehicleHealth(driverUid: string) {
  const recordsSnap = await db
    .collection('users')
    .doc(driverUid)
    .collection('maintenanceRecords')
    .limit(50)
    .get();
  const records = recordsSnap.docs.map((d) => d.data());
  const mileageSnap = await db
    .collection('users')
    .doc(driverUid)
    .collection('mileageLogs')
    .orderBy('at', 'desc')
    .limit(20)
    .get()
    .catch(async () => {
      const all = await db
        .collection('users')
        .doc(driverUid)
        .collection('mileageLogs')
        .limit(20)
        .get();
      return { docs: all.docs };
    });
  const mileage = mileageSnap.docs.map((d) => d.data());
  const latestOdo = mileage[0]?.odometerKm ?? records[0]?.odometerKm ?? null;
  const configSnap = await db
    .collection('users')
    .doc(driverUid)
    .collection('vehicleHealthConfig')
    .doc('intervals')
    .get();
  const intervals = configSnap.exists
    ? configSnap.data()!
    : { serviceEveryKm: 15000, tyreCheckEveryKm: 8000, note: 'Default guidance intervals — not OEM diagnostics.' };

  const warnings: string[] = [];
  if (typeof latestOdo === 'number' && typeof intervals.serviceEveryKm === 'number') {
    const lastService = records
      .filter((r) => String(r.title || '').toLowerCase().includes('service'))
      .sort((a, b) => (b.performedAt ?? 0) - (a.performedAt ?? 0))[0];
    if (lastService?.odometerKm != null && latestOdo - lastService.odometerKm >= intervals.serviceEveryKm) {
      warnings.push(
        `Recorded mileage since last service log exceeds ${intervals.serviceEveryKm} km interval. This is not OBD/diagnostics.`
      );
    }
  }

  const downtimeSnap = await db
    .collection('users')
    .doc(driverUid)
    .collection('vehicleDowntime')
    .limit(20)
    .get();

  return {
    serviceHistory: records.sort((a, b) => (b.performedAt ?? 0) - (a.performedAt ?? 0)),
    mileageLogs: mileage,
    latestOdometerKm: latestOdo,
    intervals,
    downtime: downtimeSnap.docs.map((d) => d.data()),
    warnings,
    diagnosticNote: 'Elite Go does not read vehicle ECU/OBD data automatically.',
  };
}

export async function addMileageLog(
  driverUid: string,
  body: { odometerKm: number; note?: string }
) {
  const km = Math.floor(Number(body.odometerKm));
  if (!Number.isFinite(km) || km < 0) throw new Error('odometerKm must be a non-negative integer.');
  const id = crypto.randomBytes(6).toString('hex');
  const doc = { logId: id, odometerKm: km, note: String(body.note || '').slice(0, 200), at: Date.now() };
  await db.collection('users').doc(driverUid).collection('mileageLogs').doc(id).set(doc);
  return doc;
}

export async function addVehicleDowntime(
  driverUid: string,
  body: { reason: string; startedAt: number; endedAt?: number | null }
) {
  const id = crypto.randomBytes(6).toString('hex');
  const doc = {
    downtimeId: id,
    reason: String(body.reason || '').slice(0, 200),
    startedAt: body.startedAt || Date.now(),
    endedAt: body.endedAt ?? null,
    createdAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('vehicleDowntime').doc(id).set(doc);
  return doc;
}

// ─── Feature 4 — Digital Vault ────────────────────────────────────────────────

export const VAULT_SLOTS = [
  'IDENTITY_DOCUMENT',
  'SELFIE',
  'LICENCE',
  'PRDP',
  'VEHICLE_REGISTRATION',
  'VEHICLE_FRONT',
  'VEHICLE_REAR',
  'VEHICLE_LEFT',
  'VEHICLE_RIGHT',
  'VEHICLE_INTERIOR',
  'NUMBER_PLATE',
] as const;

export async function getDigitalVault(driverUid: string) {
  // Targeted getAll for known vault slots — never full verificationStudio history scan.
  // Missing slot docs remain MISSING (not treated as approved).
  const slotRefs = VAULT_SLOTS.map((slot) =>
    db.collection('users').doc(driverUid).collection('verificationStudio').doc(slot)
  );
  const studioSnaps = slotRefs.length > 0 ? await db.getAll(...slotRefs) : [];
  const bySlot: Record<string, any> = {};
  for (const d of studioSnaps) {
    if (d.exists) bySlot[d.id] = d.data();
  }

  // Merge legacy licence/prdp/vehicle confirmations
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  const licence = user.licenceInfo ?? {};
  const vehicle = user.vehicleInfo ?? {};
  if (licence.licenceDocumentPath && !bySlot.LICENCE) {
    bySlot.LICENCE = {
      slot: 'LICENCE',
      storagePath: licence.licenceDocumentPath,
      status: 'UPLOADED',
      reviewStatus: user.verificationStatus === 'APPROVED' ? 'LEGACY_APPROVED_PROFILE' : 'PENDING_REVIEW',
      source: 'LEGACY_VEHICLE_DOCS',
    };
  }
  if (licence.prdpDocumentPath && !bySlot.PRDP) {
    bySlot.PRDP = {
      slot: 'PRDP',
      storagePath: licence.prdpDocumentPath,
      status: 'UPLOADED',
      reviewStatus: 'PENDING_REVIEW',
      source: 'LEGACY_VEHICLE_DOCS',
    };
  }

  const now = Date.now();
  const items = VAULT_SLOTS.map((slot) => {
    const row = bySlot[slot];
    const expiryAt = row?.expiryAt ?? null;
    return {
      slot,
      status: row?.status ?? 'MISSING',
      storagePath: row?.storagePath ?? null,
      reviewStatus: row?.reviewStatus ?? null,
      reviewedByUid: row?.reviewedByUid ?? null,
      reviewedAt: row?.reviewedAt ?? null,
      expiryAt,
      expiringSoon: expiryAt != null && expiryAt - now < 30 * 24 * 3600 * 1000 && expiryAt > now,
      expired: expiryAt != null && expiryAt <= now,
      source: row?.source ?? 'VERIFICATION_STUDIO',
    };
  });

  return {
    items,
    consentNote:
      'Uploads require consent. Review does not auto-approve driver accounts. POPIA: minimise retention; deletion on request via support.',
    autoApprove: false,
  };
}

export async function confirmVaultUpload(
  driverUid: string,
  body: {
    slot: string;
    storagePath: string;
    consent: boolean;
    mimeType?: string;
    byteSize?: number;
    vehicleYear?: number | string;
  }
) {
  if (!body.consent) throw new Error('Consent required.');
  const slot = String(body.slot || '').toUpperCase();
  if (!(VAULT_SLOTS as readonly string[]).includes(slot)) throw new Error('Invalid vault slot.');
  const path = String(body.storagePath || '');
  const allowedPrefix = [`verification_studio/${driverUid}/`, `driver_docs/${driverUid}/`, `vault/${driverUid}/`];
  if (!allowedPrefix.some((p) => path.startsWith(p))) {
    throw new Error('storagePath must be under an owned vault prefix.');
  }
  // Vehicle year eligibility — floor from Firestore config/vehiclePolicy when year is supplied or on profile.
  {
    const { assertVehicleYearEligible, resolveMinVehicleYear, vehicleYearBlocksOnline } = await import('./vehiclePolicy');
    const minVehicleYear = await resolveMinVehicleYear();
    if (body.vehicleYear != null && body.vehicleYear !== '') {
      assertVehicleYearEligible(body.vehicleYear, 'Vehicle year', minVehicleYear);
    }
    if (slot === 'VEHICLE' || slot === 'VEHICLE_REG' || slot.includes('VEHICLE')) {
      const userSnap = await db.collection('users').doc(driverUid).get();
      const block = vehicleYearBlocksOnline(userSnap.data()?.vehicleInfo, minVehicleYear);
      if (block) throw new Error(`INVALID_ARGUMENT: ${block}`);
      if (body.vehicleYear != null && body.vehicleYear !== '') {
        const year = assertVehicleYearEligible(body.vehicleYear, 'Vehicle year', minVehicleYear);
        if (year != null) {
          await db.collection('users').doc(driverUid).set(
            { vehicleInfo: { year: String(year) }, updatedAt: Date.now() },
            { merge: true }
          );
        }
      }
    }
  }
  const size = Number(body.byteSize);
  if (Number.isFinite(size) && (size <= 0 || size > 8 * 1024 * 1024)) {
    throw new Error('byteSize must be between 1 byte and 8 MiB.');
  }
  const mime = String(body.mimeType || '');
  if (mime && !['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(mime)) {
    throw new Error('Unsupported mimeType.');
  }
  try {
    const { getStorage } = await import('firebase-admin/storage');
    const [exists] = await getStorage().bucket().file(path).exists();
    if (!exists) throw new Error('Storage object does not exist.');
  } catch (e: any) {
    if (String(e.message).includes('does not exist')) throw e;
  }
  const { inspectStoredUpload } = await import('../documents/storedUploadInspection');
  const inspection = await inspectStoredUpload(driverUid, slot, path, { mimeType: mime || null });
  const doc = {
    slot,
    storagePath: path,
    status: 'UPLOADED',
    reviewStatus: 'PENDING_REVIEW',
    inspection,
    expiryAt: null, // a replacement never inherits the previous document's validity
    uploadedAt: Date.now(),
    consentAt: Date.now(),
    mimeType: mime || null,
    byteSize: Number.isFinite(size) ? size : null,
    autoApprove: false,
  };
  await db.collection('users').doc(driverUid).collection('verificationStudio').doc(slot).set(doc, { merge: true });
  await db.collection('vaultReviewIndex').doc(`${driverUid}_${slot}`).set(
    {
      driverUid,
      slot,
      storagePath: path,
      reviewStatus: 'PENDING_REVIEW',
      uploadedAt: doc.uploadedAt,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  await audit('VAULT_UPLOAD_CONFIRMED', driverUid, { slot, path });
  return { ...doc, note: 'Pending Admin review — does not approve the driver.' };
}

export async function adminReviewVaultSlot(
  adminUid: string,
  driverUid: string,
  slot: string,
  body: {
    decision: 'APPROVED' | 'REJECTED';
    notes?: string;
    expiryAt?: number | null;
    /** When set, the slot must still be in this reviewStatus or the write is refused (409). */
    expectedReviewStatus?: string | null;
  }
) {
  const ref = db.collection('users').doc(driverUid).collection('verificationStudio').doc(slot);
  const indexRef = db.collection('vaultReviewIndex').doc(`${driverUid}_${slot}`);
  // Safeguards: no self-review, an explicit decision, a stated reason for rejection, and nothing approved that was never uploaded.
  if (adminUid === driverUid) throw Object.assign(new Error('You cannot review your own documents.'), { status: 403 });
  if (body.decision !== 'APPROVED' && body.decision !== 'REJECTED') throw new Error('decision must be APPROVED or REJECTED.');
  const decision: 'APPROVED' | 'REJECTED' = body.decision;
  const notes = String(body.notes || '').trim();
  if (decision === 'REJECTED' && notes.length < 5) throw new Error('A reason is required when rejecting a document.');
  const expected = typeof body.expectedReviewStatus === 'string' ? body.expectedReviewStatus.trim().toUpperCase() : '';
  const reviewedAt = Date.now();
  let previousReviewStatus: string | null = null;

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Vault slot not found.'), { status: 404, code: 'VAULT_SLOT_NOT_FOUND' });
      const data = snap.data() || {};
      previousReviewStatus = data.reviewStatus != null ? String(data.reviewStatus) : null;
      if (expected && previousReviewStatus !== expected) {
        throw Object.assign(new Error('Document review status changed. Refresh and try again.'), {
          status: 409,
          code: 'STALE_REVIEW_STATUS',
          currentReviewStatus: previousReviewStatus,
        });
      }
      // Same decision again is refused; overturning APPROVED ↔ REJECTED is allowed (Ops correction).
      if (previousReviewStatus === decision) {
        throw Object.assign(new Error('This document was already decided. Refresh and try again.'), {
          status: 409,
          code: 'ALREADY_DECIDED',
          currentReviewStatus: previousReviewStatus,
        });
      }
      if (decision === 'APPROVED') {
        if (data.status !== 'UPLOADED' || !data.storagePath) throw new Error('Only an uploaded document can be approved.');
        if (data.inspection?.verdict === 'UNUSABLE') {
          throw new Error('This file could not be read properly. Ask the driver to upload it again instead of approving it.');
        }
        if (body.expiryAt != null && !(Number.isFinite(Number(body.expiryAt)) && Number(body.expiryAt) > Date.now())) {
          throw new Error('A document that has already expired cannot be approved.');
        }
      }
      tx.set(
        ref,
        {
          reviewStatus: decision,
          reviewedByUid: adminUid,
          reviewedAt,
          reviewNotes: String(body.notes || '').slice(0, 1000),
          expiryAt: body.expiryAt ?? data.expiryAt ?? null,
        },
        { merge: true }
      );
      tx.set(
        indexRef,
        {
          driverUid,
          slot,
          reviewStatus: decision,
          reviewedByUid: adminUid,
          reviewedAt,
          updatedAt: reviewedAt,
        },
        { merge: true }
      );
    });
  } catch (err: any) {
    if (err?.code === 'STALE_REVIEW_STATUS' || err?.code === 'ALREADY_DECIDED' || err?.code === 'VAULT_SLOT_NOT_FOUND') {
      throw err;
    }
    throw err;
  }

  await audit('VAULT_SLOT_REVIEWED', adminUid, {
    driverUid,
    slot,
    decision,
    reasonGiven: notes.length > 0,
    previousReviewStatus,
  });
  if (decision === 'REJECTED') {
    // Recalculate now: a driver who is online and loses a mandatory document goes offline immediately.
    const { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } = await import('./driverOnlineEligibility');
    const user = (await db.collection('users').doc(driverUid).get()).data() ?? null;
    await forceOfflineIfIneligible(driverUid, await checkEliteDriverOnlineEligibility(driverUid, user), user).catch(() => undefined);
  }
  // Never flip verificationStatus to APPROVED here
  return { ...(await ref.get()).data(), previousReviewStatus };
}

export async function adminListVaultReviews(status = 'PENDING_REVIEW') {
  // Scan recent users' studio is expensive; use flat index collection if present
  // The WHOLE waiting list, oldest upload first, then cut (was: any 100 rows, so the longest-waiting driver could be hidden).
  const idx = {
    docs: (await collectAll(db.collection('vaultReviewIndex').where('reviewStatus', '==', status), { label: 'vault-review-queue', ceiling: 50_000 }).catch(() => [] as any[])) as any[],
  };
  idx.docs.sort((a: any, b: any) => Number(a.data().uploadedAt || 0) - Number(b.data().uploadedAt || 0));
  if (idx.docs.length) return idx.docs.slice(0, 200).map((d: any) => d.data());
  return {
    reviews: [],
    note: 'Open a driver profile verification studio or ensure vaultReviewIndex is populated on upload.',
  };
}

// ─── Feature 7 — Fuel Intelligence ────────────────────────────────────────────

export async function addFuelPurchase(
  driverUid: string,
  body: {
    litres: number;
    priceCents: number;
    odometerKm?: number;
    purchasedAt?: number;
    notes?: string;
    receiptStoragePath?: string | null;
  }
) {
  const litres = Number(body.litres);
  const priceCents = Math.floor(Number(body.priceCents));
  if (!Number.isFinite(litres) || litres <= 0) throw new Error('litres must be positive.');
  if (!Number.isInteger(priceCents) || priceCents <= 0) throw new Error('priceCents must be positive integer.');
  if (body.receiptStoragePath && !String(body.receiptStoragePath).startsWith(`driver_expenses/${driverUid}/`)) {
    throw new Error('receiptStoragePath must be under driver_expenses/{uid}/');
  }
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    fuelId: id,
    driverUid,
    litres,
    priceCents,
    pricePerLitreCents: Math.round(priceCents / litres),
    odometerKm: typeof body.odometerKm === 'number' ? body.odometerKm : null,
    purchasedAt: body.purchasedAt || Date.now(),
    notes: String(body.notes || '').slice(0, 500),
    receiptStoragePath: body.receiptStoragePath ?? null,
    accountingNote: 'Personal fuel log — not a Stage 6 ledger transaction. No wallet deduction.',
    createdAt: Date.now(),
  };
  await db.collection('driverFuelPurchases').doc(id).set(doc);
  // Also mirror into expense log for coach totals
  await db.collection('driverExpenses').doc(id).set({
    expenseId: id,
    driverUid,
    category: 'FUEL',
    amountCents: priceCents,
    incurredAt: doc.purchasedAt,
    notes: `Fuel ${litres}L`,
    hasEvidence: !!doc.receiptStoragePath,
    evidenceStoragePath: doc.receiptStoragePath,
    accountingNote: doc.accountingNote,
    createdAt: Date.now(),
  });
  return doc;
}

export async function getFuelIntelligence(driverUid: string) {
  const snap = await db
    .collection('driverFuelPurchases')
    .where('driverUid', '==', driverUid)
    .limit(100)
    .get();
  const rows = snap.docs.map((d) => d.data()).sort((a, b) => (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0));
  const withOdo = rows.filter((r) => typeof r.odometerKm === 'number').sort((a, b) => a.odometerKm - b.odometerKm);
  let costPerKmCents: number | null = null;
  let insufficient = true;
  if (withOdo.length >= 2) {
    const first = withOdo[0];
    const last = withOdo[withOdo.length - 1];
    const km = last.odometerKm - first.odometerKm;
    const spend = withOdo.slice(1).reduce((s, r) => s + (r.priceCents || 0), 0);
    if (km > 5) {
      costPerKmCents = Math.round(spend / km);
      insufficient = false;
    }
  }
  return {
    purchases: rows,
    costPerKmCents,
    insufficientData: insufficient,
    note: 'Consumption trends require â‰¥2 odometer-linked fuel purchases spanning >5 km. Personal costs only.',
  };
}

// ─── Feature 6 — Pickup / drop-off evidence ───────────────────────────────────

export async function getTripEvidence(tripId: string, requesterUid: string, roleHint?: string) {
  const trip = await db.collection('trips').doc(tripId).get();
  if (!trip.exists) throw new Error('Trip not found.');
  const t = trip.data()!;
  const isDriver = t.driverUid === requesterUid;
  const isPassenger = t.passengerUid === requesterUid;
  let isAdmin = false;
  if (!isDriver && !isPassenger) {
    const admin = await db.collection('admin_users').doc(requesterUid).get();
    isAdmin = admin.exists && admin.data()?.isActive === true;
    if (!isAdmin) throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  const evidenceSnap = await db.collection('trips').doc(tripId).collection('evidence').limit(50).get();
  return {
    tripId,
    lifecycle: {
      createdAt: t.createdAt ?? null,
      acceptedAt: t.acceptedAt ?? null,
      arrivedAt: t.arrivedAt ?? null,
      startedAt: t.startedAt ?? null,
      completedAt: t.completedAt ?? null,
      pickupPinVerifiedAt: t.pickupPinVerifiedAt ?? null,
    },
    pinVerified: !!t.pickupPinVerifiedAt,
    events: evidenceSnap.docs.map((d) => d.data()),
    note: 'Verified lifecycle timestamps are immutable. No covert audio/video recording.',
    access: isAdmin ? 'ADMIN' : isDriver ? 'DRIVER' : 'PASSENGER',
  };
}

export async function appendTripEvidenceEvent(
  tripId: string,
  actorUid: string,
  body: { eventType: string; note?: string; location?: { latitude: number; longitude: number } | null }
) {
  const trip = await db.collection('trips').doc(tripId).get();
  if (!trip.exists) throw new Error('Trip not found.');
  const t = trip.data()!;
  if (t.driverUid !== actorUid && t.passengerUid !== actorUid) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  const allowed = ['DRIVER_SAFE_CHECKIN', 'SUPPORTING_NOTE', 'LOCATION_SNAPSHOT'];
  const eventType = String(body.eventType || '');
  if (!allowed.includes(eventType)) throw new Error('Invalid evidence eventType.');
  // Disallow rewriting verified PIN / lifecycle
  const id = crypto.randomBytes(8).toString('hex');
  const doc = {
    eventId: id,
    eventType,
    actorUid,
    note: String(body.note || '').slice(0, 500),
    location: body.location ?? null,
    createdAt: Date.now(),
    mutable: false,
  };
  await db.collection('trips').doc(tripId).collection('evidence').doc(id).set(doc);
  return doc;
}

// ─── Feature 8 — Intelligent Shift Planner ────────────────────────────────────

export async function getShiftPlanner(driverUid: string) {
  const schedule = await db
    .collection('users')
    .doc(driverUid)
    .collection('availabilitySchedule')
    .doc('weekly')
    .get();
  const personal = await db
    .collection('users')
    .doc(driverUid)
    .collection('personalAvailability')
    .limit(40)
    .get();
  const work = await getWorkSessionSummary(driverUid);
  const policy = await getWorkRestPolicy();
  return {
    weekly: schedule.exists ? schedule.data() : { slots: [], note: 'No weekly schedule saved.' },
    personalBlocks: personal.docs.map((d) => d.data()),
    workSession: {
      onlineMs: work.onlineMs,
      canReceiveNewOffers: work.canReceiveNewOffers,
      blockingReason: work.blockingReason,
      warnings: work.warnings,
    },
    policy: {
      sessionCapHours: policy.sessionCapHours,
      mandatoryRestEnabled: policy.mandatoryRestEnabled,
      legalReviewNote: policy.legalReviewNote,
    },
    complianceNote:
      'Planner supports availability and platform session guidance. It does not guarantee compliance with all SA labour or road-transport laws.',
  };
}

export async function upsertPersonalAvailability(
  driverUid: string,
  body: { type: 'AVAILABLE' | 'UNAVAILABLE'; startAt: number; endAt: number; reason?: string }
) {
  if (!(body.endAt > body.startAt)) throw new Error('endAt must be after startAt.');
  const id = crypto.randomBytes(6).toString('hex');
  const doc = {
    blockId: id,
    type: body.type === 'AVAILABLE' ? 'AVAILABLE' : 'UNAVAILABLE',
    startAt: body.startAt,
    endAt: body.endAt,
    reason: String(body.reason || '').slice(0, 200),
    createdAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).collection('personalAvailability').doc(id).set(doc);
  return doc;
}

// ─── Feature 9 — Benefits Marketplace ─────────────────────────────────────────

export async function listBenefits(activeOnly = true) {
  // Complete read (no silent 100-row cap): drivers see only verified + active listings, Admin sees every listing.
  const base = db.collection('driverBenefitsProviders');
  const query = activeOnly ? base.where('verified', '==', true).where('isActive', '==', true) : base;
  const docs = await collectAll(query);
  const rows = docs.map((d) => d.data());
  return {
    providers: rows,
    note: activeOnly
      ? 'Only Admin-verified listings are shown. No fabricated partnerships.'
      : 'Admin view: every listing, including unverified and inactive ones. Only verified, active listings reach drivers.',
  };
}

const BENEFIT_PATCHABLE: Record<string, (v: unknown) => unknown> = {
  name: (v) => String(v ?? '').trim().slice(0, 120),
  category: (v) => String(v || 'OTHER').slice(0, 40),
  description: (v) => String(v ?? '').slice(0, 2000),
  contactPhone: (v) => String(v ?? '').slice(0, 30),
  contactEmail: (v) => String(v ?? '').slice(0, 120),
  terms: (v) => String(v ?? '').slice(0, 2000),
  validityUntil: (v) => (typeof v === 'number' ? v : null),
  discountSummary: (v) => String(v ?? '').slice(0, 300),
  verified: (v) => v === true,
  isActive: (v) => v !== false,
};

/** Partial update of one existing listing. Only the supplied fields change; nothing is defaulted or blanked. */
export async function adminPatchBenefitProvider(adminUid: string, providerId: string, body: Record<string, unknown>) {
  const ref = db.collection('driverBenefitsProviders').doc(String(providerId || '').trim() || '_missing_');
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Benefit provider not found.'), { status: 404 });
  const patch: Record<string, unknown> = {};
  for (const [key, clean] of Object.entries(BENEFIT_PATCHABLE)) {
    if (Object.prototype.hasOwnProperty.call(body ?? {}, key)) patch[key] = clean(body[key]);
  }
  if (Object.keys(patch).length === 0) throw Object.assign(new Error('Nothing to update.'), { status: 400 });
  if ('name' in patch && !patch.name) throw Object.assign(new Error('name cannot be empty.'), { status: 400 });
  patch.updatedAt = Date.now();
  patch.updatedByUid = adminUid;
  await ref.set(patch, { merge: true });
  const auditDetails: Record<string, unknown> = {
    providerId: ref.id,
    fields: Object.keys(patch).filter((k) => k !== 'updatedAt' && k !== 'updatedByUid'),
  };
  if (typeof patch.verified === 'boolean') auditDetails.verified = patch.verified;
  await audit('BENEFIT_PROVIDER_PATCH', adminUid, auditDetails);
  return (await ref.get()).data();
}

export async function adminUpsertBenefitProvider(adminUid: string, body: any) {
  const id = body.providerId || crypto.randomBytes(8).toString('hex');
  const doc = {
    providerId: id,
    name: String(body.name || '').slice(0, 120),
    category: String(body.category || 'OTHER').slice(0, 40),
    description: String(body.description || '').slice(0, 2000),
    contactPhone: String(body.contactPhone || '').slice(0, 30),
    contactEmail: String(body.contactEmail || '').slice(0, 120),
    terms: String(body.terms || '').slice(0, 2000),
    validityUntil: typeof body.validityUntil === 'number' ? body.validityUntil : null,
    discountSummary: String(body.discountSummary || '').slice(0, 300),
    verified: body.verified === true,
    isActive: body.isActive !== false,
    createdByUid: adminUid,
    updatedAt: Date.now(),
  };
  if (!doc.name) throw new Error('name required.');
  await db.collection('driverBenefitsProviders').doc(id).set(doc, { merge: true });
  await audit('BENEFIT_PROVIDER_UPSERT', adminUid, { providerId: id, verified: doc.verified });
  return doc;
}

export async function reportBenefitIssue(driverUid: string, providerId: string, reason: string) {
  const id = crypto.randomBytes(6).toString('hex');
  const doc = {
    reportId: id,
    providerId,
    driverUid,
    reason: String(reason || '').slice(0, 500),
    createdAt: Date.now(),
    status: 'OPEN',
  };
  await db.collection('driverBenefitReports').doc(id).set(doc);
  return doc;
}

// ─── Feature 10 — Fairness disputes upgrade ───────────────────────────────────

export async function createFairnessDispute(
  driverUid: string,
  body: {
    category: string;
    subject: string;
    description: string;
    tripId?: string | null;
    ledgerTransactionId?: string | null;
    evidenceStoragePath?: string | null;
  }
) {
  const cats = [
    'MISSING_EARNINGS',
    'FARE_ADJUSTMENT',
    'CANCELLATION_CHARGE',
    'DEDUCTION',
    'CASHOUT',
    'OTHER',
  ];
  const category = cats.includes(body.category) ? body.category : 'OTHER';
  const id = crypto.randomBytes(8).toString('hex');
  const referenceNumber = ref('FAIR');
  let tripRef = null;
  if (body.tripId) {
    const t = await db.collection('trips').doc(body.tripId).get();
    if (t.exists && t.data()?.driverUid === driverUid) {
      tripRef = {
        tripId: body.tripId,
        fareEstimateCents: t.data()?.fareEstimateCents ?? null,
        finalFareCents: t.data()?.finalFareCents ?? null,
        status: t.data()?.status,
      };
    }
  }
  const doc = {
    disputeId: id,
    referenceNumber,
    driverUid,
    category,
    subject: String(body.subject || '').slice(0, 160),
    description: String(body.description || '').slice(0, 4000),
    tripId: body.tripId ?? null,
    tripSnapshot: tripRef,
    ledgerTransactionId: body.ledgerTransactionId ?? null,
    evidenceStoragePath: body.evidenceStoragePath ?? null,
    status: 'OPEN',
    thread: [] as any[],
    decisionNote: null,
    ledgerCorrectionRef: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    channel: 'FAIRNESS_PROTECTION',
    note: 'Drivers cannot edit ledger records. Corrections require authorised Admin action.',
  };
  if (!doc.subject || !doc.description) throw new Error('Subject and description required.');
  await db.collection('driverDisputes').doc(id).set(doc);
  return doc;
}

export async function adminPatchDispute(
  adminUid: string,
  disputeId: string,
  body: { status?: string; decisionNote?: string; ledgerCorrectionRef?: string | null; reply?: string }
) {
  const refDoc = db.collection('driverDisputes').doc(disputeId);
  const snap = await refDoc.get();
  if (!snap.exists) throw new Error('Dispute not found.');
  const updates: Record<string, unknown> = { updatedAt: Date.now(), updatedByUid: adminUid };
  if (body.status) updates.status = String(body.status).slice(0, 40);
  if (body.decisionNote != null) updates.decisionNote = String(body.decisionNote).slice(0, 2000);
  if (body.ledgerCorrectionRef !== undefined) {
    updates.ledgerCorrectionRef = body.ledgerCorrectionRef;
    // Never write ledger here — reference only
  }
  if (body.reply) {
    updates.thread = FieldValue.arrayUnion({
      entryId: crypto.randomBytes(4).toString('hex'),
      authorUid: adminUid,
      authorRole: 'ADMIN',
      body: String(body.reply).slice(0, 4000),
      createdAt: Date.now(),
    });
  }
  await refDoc.update(updates);
  await audit('DISPUTE_PATCHED', adminUid, { disputeId, status: body.status ?? null });
  return (await refDoc.get()).data();
}

// ─── Feature 11 — Safety check-ins ────────────────────────────────────────────

export async function startSafetyCheckIn(
  driverUid: string,
  body: { tripId: string; intervalMinutes?: number }
) {
  const trip = await db.collection('trips').doc(body.tripId).get();
  if (!trip.exists || trip.data()?.driverUid !== driverUid) throw new Error('Trip not found or not assigned.');
  const status = trip.data()?.status;
  if (!['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
    throw new Error('Check-ins only during an active trip.');
  }
  const interval = Math.min(60, Math.max(5, Math.floor(body.intervalMinutes ?? 15)));
  const id = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const doc = {
    checkInId: id,
    driverUid,
    tripId: body.tripId,
    intervalMinutes: interval,
    status: 'ACTIVE',
    nextDueAt: now + interval * 60 * 1000,
    createdAt: now,
    missedCount: 0,
    emergencyDispatch: 'UNAVAILABLE',
    note: 'Missed check-ins alert management contacts only where staffed. Does not call police.',
  };
  await db.collection('driverSafetyCheckIns').doc(id).set(doc);
  return doc;
}

export async function confirmSafetyCheckIn(driverUid: string, checkInId: string) {
  const refDoc = db.collection('driverSafetyCheckIns').doc(checkInId);
  const snap = await refDoc.get();
  if (!snap.exists || snap.data()?.driverUid !== driverUid) throw new Error('Check-in not found.');
  const data = snap.data()!;
  const now = Date.now();
  await refDoc.update({
    lastConfirmedAt: now,
    nextDueAt: now + data.intervalMinutes * 60 * 1000,
    status: 'ACTIVE',
    updatedAt: now,
  });
  await db.collection('driverSafetyCheckIns').doc(checkInId).collection('pings').add({
    at: now,
    result: 'SAFE',
  });
  return { ok: true, nextDueAt: now + data.intervalMinutes * 60 * 1000 };
}

export async function listSafetyCheckIns(driverUid: string) {
  const snap = await db
    .collection('driverSafetyCheckIns')
    .where('driverUid', '==', driverUid)
    .limit(30)
    .get();
  return snap.docs.map((d) => d.data());
}

export async function adminListSafetyCheckIns(page?: PageRequest): Promise<Paged<any>> {
  const p = await readPage(db.collection('driverSafetyCheckIns'), page ?? parsePageRequest({}, { limit: 100 }));
  const rows = p.docs.map((d) => {
    const x = d.data();
    return {
      checkInId: x.checkInId,
      driverUid: x.driverUid,
      tripId: x.tripId,
      status: x.status,
      nextDueAt: x.nextDueAt,
      missedCount: x.missedCount,
      emergencyDispatch: x.emergencyDispatch,
    };
  });
  return toPaged(p, rows);
}

// ─── Feature 12 — Elite Membership ────────────────────────────────────────────

export async function getMembership(driverUid: string) {
  // Exact count (was: size of a 200-row page, so a driver with more than 200 trips was shown "200").
  const count = await countOf(db.collection('trips').where('driverUid', '==', driverUid).where('status', '==', 'COMPLETED'));
  const rulesSnap = await db.collection('driverMembershipRules').where('isActive', '==', true).limit(20).get();
  const rules = rulesSnap.docs.map((d) => d.data());
  const tier =
    count >= 100 ? 'ELITE' : count >= 50 ? 'PRO' : count >= 10 ? 'MEMBER' : 'STARTER';
  return {
    status: tier,
    completedTrips: count,
    rules: rules.length
      ? rules
      : [
          {
            ruleId: 'default',
            title: 'Default recognition tiers',
            explanation:
              'STARTER <10, MEMBER â‰¥10, PRO â‰¥50, ELITE â‰¥100 completed trips. No automatic cash rewards.',
            autoPay: false,
          },
        ],
    benefitsNote: 'Benefits only appear when Admin-linked marketplace offers exist. No unsafe-hour incentives.',
    autoPay: false,
  };
}

/**
 * Transparent Bronze / Silver / Gold recognition from real completed trips,
 * rating, and acceptance rate (driverPortalIntegrity). Recognition only — no auto cash.
 */
export const RECOGNITION_THRESHOLDS = {
  BRONZE: {
    minCompletedTrips: 5,
    minAverageRating: 4.0,
    minAcceptanceRatePercent: 50,
  },
  SILVER: {
    minCompletedTrips: 25,
    minAverageRating: 4.3,
    minAcceptanceRatePercent: 65,
  },
  GOLD: {
    minCompletedTrips: 75,
    minAverageRating: 4.6,
    minAcceptanceRatePercent: 80,
  },
} as const;

export async function getDriverRecognition(driverUid: string) {
  const { getPerformanceFromOfferHistory } = await import('./driverPortalIntegrity');
  const perf = await getPerformanceFromOfferHistory(driverUid);
  const completed = perf.completedTrips ?? 0;
  const rating = perf.averageRating;
  const acceptance = perf.acceptanceRatePercent;

  const meets = (
    t: (typeof RECOGNITION_THRESHOLDS)[keyof typeof RECOGNITION_THRESHOLDS]
  ): boolean => {
    if (completed < t.minCompletedTrips) return false;
    if (rating == null || rating < t.minAverageRating) return false;
    // Acceptance rate may be hidden until enough fair offers — treat as not met yet.
    if (acceptance == null || acceptance < t.minAcceptanceRatePercent) return false;
    return true;
  };

  let tier: 'NONE' | 'BRONZE' | 'SILVER' | 'GOLD' = 'NONE';
  if (meets(RECOGNITION_THRESHOLDS.GOLD)) tier = 'GOLD';
  else if (meets(RECOGNITION_THRESHOLDS.SILVER)) tier = 'SILVER';
  else if (meets(RECOGNITION_THRESHOLDS.BRONZE)) tier = 'BRONZE';

  return {
    tier,
    completedTrips: completed,
    averageRating: rating,
    ratingSampleSize: perf.ratingSampleSize,
    acceptanceRatePercent: acceptance,
    acceptanceInsufficientData: perf.offerStats?.insufficientData ?? true,
    thresholds: RECOGNITION_THRESHOLDS,
    methodology: {
      completedTrips: 'Count of COMPLETED trips assigned to this driver.',
      averageRating: perf.methodology?.rating ?? 'Average of passengerRating when present.',
      acceptanceRate:
        perf.methodology?.acceptance ??
        'Accepted / fair decided offers (driverPortalIntegrity).',
    },
    nextTierHint:
      tier === 'GOLD'
        ? 'You hold the highest recognition tier. Keep delivering quality trips.'
        : tier === 'SILVER'
          ? `Gold needs â‰¥${RECOGNITION_THRESHOLDS.GOLD.minCompletedTrips} trips, rating â‰¥${RECOGNITION_THRESHOLDS.GOLD.minAverageRating}, acceptance â‰¥${RECOGNITION_THRESHOLDS.GOLD.minAcceptanceRatePercent}%.`
          : tier === 'BRONZE'
            ? `Silver needs â‰¥${RECOGNITION_THRESHOLDS.SILVER.minCompletedTrips} trips, rating â‰¥${RECOGNITION_THRESHOLDS.SILVER.minAverageRating}, acceptance â‰¥${RECOGNITION_THRESHOLDS.SILVER.minAcceptanceRatePercent}%.`
            : `Bronze needs â‰¥${RECOGNITION_THRESHOLDS.BRONZE.minCompletedTrips} trips, rating â‰¥${RECOGNITION_THRESHOLDS.BRONZE.minAverageRating}, acceptance â‰¥${RECOGNITION_THRESHOLDS.BRONZE.minAcceptanceRatePercent}%.`,
    autoPay: false,
    cashRewards: false,
    note: 'Recognition badge only. No automatic cash rewards.',
  };
}

export async function adminUpsertMembershipRule(adminUid: string, body: any) {
  const id = body.ruleId || crypto.randomBytes(6).toString('hex');
  const doc = {
    ruleId: id,
    title: String(body.title || '').slice(0, 120),
    explanation: String(body.explanation || '').slice(0, 2000),
    minCompletedTrips: Math.max(0, Math.floor(Number(body.minCompletedTrips) || 0)),
    isActive: body.isActive !== false,
    autoPay: false,
    createdByUid: adminUid,
    updatedAt: Date.now(),
  };
  await db.collection('driverMembershipRules').doc(id).set(doc, { merge: true });
  await audit('MEMBERSHIP_RULE_UPSERT', adminUid, { ruleId: id });
  return doc;
}

// ─── Shared Intelligence overview ─────────────────────────────────────────────

export async function getDriverIntelligence(driverUid: string) {
  const [coach, health, vault, fuel, demand, membership, work] = await Promise.all([
    getEarningsCoach(driverUid),
    getVehicleHealth(driverUid),
    getDigitalVault(driverUid),
    getFuelIntelligence(driverUid),
    getDemandHeatmap(driverUid),
    getMembership(driverUid),
    getWorkSessionSummary(driverUid),
  ]);
  const risks: string[] = [];
  if (!work.canReceiveNewOffers) risks.push(work.blockingReason || 'Offers blocked by work/rest policy.');
  if (vault.items.some((i) => i.expired)) risks.push('One or more vault documents are past recorded expiry.');
  if (health.warnings.length) risks.push(...health.warnings);

  return {
    generatedAt: Date.now(),
    advisoryOnly: true,
    sources: [
      'Stage 6 ledger',
      'trips',
      'driverExpenses/fuel',
      'maintenanceRecords',
      'verificationStudio',
      'demand aggregates',
      'workSession',
    ],
    earnings: {
      availableBalanceCents: coach.wallet.availableBalanceCents,
      pendingBalanceCents: coach.wallet.pendingBalanceCents,
      weekEstimatedNetCents: coach.periods.week.estimatedNetCents,
    },
    maintenanceWarnings: health.warnings,
    documentWarnings: vault.items.filter((i) => i.expired || i.expiringSoon).map((i) => i.slot),
    demand: {
      cellCount: demand.cells.length,
      insufficientData: demand.insufficientData,
      freshnessNote: demand.freshnessNote,
    },
    membership: membership.status,
    operationalRisks: risks,
    fuel: {
      costPerKmCents: fuel.costPerKmCents,
      insufficientData: fuel.insufficientData,
    },
    note: 'Insights are explainable summaries of authorised records. Not predictions. Not financial advice.',
  };
}

export async function adminIntelligenceOverview() {
  // Aggregate counts only — no private PII dumps
  // Exact server-side counts over the WHOLE collections (the old version counted inside the first 50 documents only).
  const [openDisputes, activeCheckIns, verifiedBenefits, fuel] = await Promise.all([
    countOf(db.collection('driverDisputes').where('status', '==', 'OPEN')),
    countOf(db.collection('driverSafetyCheckIns').where('status', '==', 'ACTIVE')),
    countOf(db.collection('driverBenefitsProviders').where('verified', '==', true).where('isActive', '==', true)),
    db.collection('driverFuelPurchases').limit(1).get(),
  ]);
  return {
    openDisputes,
    activeCheckIns,
    verifiedBenefits,
    fuelPurchasesIndexed: !fuel.empty,
    generatedAt: Date.now(),
    note: 'Aggregate operational indicators only. Open a driver record for private details with role checks.',
  };
}

