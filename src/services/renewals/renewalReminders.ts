/**
 * Renewal reminders and expiry enforcement for Elite Scan and the SA vehicle operating licence.
 *
 *  - Configurable reminder days (default 30 / 14 / 7 / 1 / on expiry) from `config/renewalPolicy`.
 *  - One claim document per (subject, expiry date, reminder day): a reminder is never duplicated, and a new expiry date
 *    restarts the schedule.
 *  - DELIVERY IS RECORDED HONESTLY. Each attempt stores the real provider outcome. A failed push is never shown as
 *    delivered; failed deliveries are retried on later runs up to `maxDeliveryAttempts`, then left as FAILED for staff.
 *    SMS is not attempted (no live SMS provider is enabled) and is recorded as such.
 *  - An approved Elite Scan whose due date passed is marked EXPIRED, the driver is re-evaluated, and a single
 *    "expired" notice is sent. Expiry never silently stays "approved".
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import { collectAll } from '../firestoreScan';
import { todayJohannesburg } from '../../validation/identity';
import { sendNotificationToUser } from '../notificationService';
import { daysUntil } from './renewalPolicy';
import {
  OP_LICENCE_STATE,
  expireEliteScanIfDue,
  loadRenewalPolicy,
  recordRenewalAudit,
  toMs,
} from './renewalService';

export const RENEWAL_REMINDERS = 'renewal_reminders';

export type DeliveryOutcome = 'DELIVERED_TO_PROVIDER' | 'IN_APP_ONLY' | 'FAILED' | 'SUPPRESSED';

export interface DeliveryAttempt {
  channel: 'PUSH' | 'SMS';
  status: string;
  outcome: DeliveryOutcome | 'NOT_ATTEMPTED';
  at: number;
  error?: string;
}

/** Maps the notification service status to what we can truthfully claim. */
export function outcomeOf(status: string): DeliveryOutcome {
  switch (String(status)) {
    case 'SENT':
    case 'PARTIAL':
      return 'DELIVERED_TO_PROVIDER';
    case 'INBOX_ONLY':
    case 'EMULATOR_SKIP':
      return 'IN_APP_ONLY';
    case 'SUPPRESSED':
      return 'SUPPRESSED';
    default:
      return 'FAILED';
  }
}

export type Sender = typeof sendNotificationToUser;

export interface ReminderSubject {
  uid: string;
  role: string;
  kind: 'ELITE_SCAN' | 'OPERATING_LICENCE';
  subjectKey: string;
  label: string;
  expiryDate: string;
  screen: string;
}

function copy(label: string, expiryDate: string, daysLeft: number) {
  if (daysLeft < 0) {
    return { title: `${label} has expired`, body: `Your ${label.toLowerCase()} expired on ${expiryDate}. Open the Renewal Centre to renew it so you can keep working.` };
  }
  if (daysLeft === 0) return { title: `${label} expires today`, body: `Your ${label.toLowerCase()} expires today. Renew it now in the Renewal Centre.` };
  if (daysLeft === 1) return { title: `${label} expires tomorrow`, body: `Your ${label.toLowerCase()} expires tomorrow (${expiryDate}). Renew it now in the Renewal Centre.` };
  return { title: `${label} expires in ${daysLeft} days`, body: `Your ${label.toLowerCase()} expires on ${expiryDate}. Renew it in the Renewal Centre in good time.` };
}

/** Level key stored on the claim: the reminder day, or EXPIRED once the date has passed. */
export function reminderLevelKey(daysLeft: number, reminderDays: readonly number[]): string | null {
  if (daysLeft < 0) return 'EXPIRED';
  const sorted = [...reminderDays].sort((a, b) => b - a);
  let chosen: number | null = null;
  for (const d of sorted) if (daysLeft <= d) chosen = d;
  return chosen === null ? null : `D${chosen}`;
}

export async function deliverRenewalReminder(
  s: ReminderSubject,
  levelKey: string,
  daysLeft: number,
  maxAttempts: number,
  send: Sender = sendNotificationToUser,
  nowMs = Date.now()
): Promise<'SENT' | 'ALREADY_SENT' | 'RETRIED' | 'GAVE_UP'> {
  const id = `${s.uid}__${s.kind}__${s.subjectKey}__${s.expiryDate}__${levelKey}`;
  const ref = db.collection(RENEWAL_REMINDERS).doc(id);
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      tx.create(ref, { reminderId: id, uid: s.uid, kind: s.kind, subjectKey: s.subjectKey, expiryDate: s.expiryDate, level: levelKey, status: 'CLAIMED', attempts: [], createdAt: nowMs });
      return 'NEW' as const;
    }
    const d = snap.data()!;
    if (d.status === 'DELIVERED_TO_PROVIDER' || d.status === 'IN_APP_ONLY' || d.status === 'SUPPRESSED') return 'DONE' as const;
    const pushTries = ((d.attempts as DeliveryAttempt[]) || []).filter((a) => a.channel === 'PUSH').length;
    if (pushTries >= maxAttempts) return 'EXHAUSTED' as const;
    return 'RETRY' as const;
  });
  if (claim === 'DONE') return 'ALREADY_SENT';
  if (claim === 'EXHAUSTED') return 'GAVE_UP';

  const c = copy(s.label, s.expiryDate, daysLeft);
  const attempt: DeliveryAttempt = { channel: 'PUSH', status: 'UNKNOWN', outcome: 'FAILED', at: nowMs };
  try {
    const status = await send(
      s.uid,
      s.role,
      { title: c.title, body: c.body, data: { screen: s.screen, flow: 'RENEWAL', kind: s.kind, level: levelKey } },
      { eventType: 'DOCUMENT_EXPIRY', idempotencyKey: `RENEWAL-${id}-${(await ref.get()).get('attempts')?.length ?? 0}`, subjectId: `${s.kind}:${s.expiryDate}` }
    );
    attempt.status = String(status);
    attempt.outcome = outcomeOf(String(status));
  } catch (e: any) {
    attempt.status = 'EXCEPTION';
    attempt.outcome = 'FAILED';
    attempt.error = String(e?.message || 'send failed').slice(0, 200);
  }
  const sms: DeliveryAttempt = { channel: 'SMS', status: 'NOT_ATTEMPTED', outcome: 'NOT_ATTEMPTED', at: nowMs, error: 'No live SMS provider is enabled.' };
  const prior = ((await ref.get()).get('attempts') as DeliveryAttempt[]) || [];
  const attempts = [...prior, attempt, sms].slice(-12);
  const pushAttempts = attempts.filter((a) => a.channel === 'PUSH').length;
  const finalStatus = attempt.outcome === 'FAILED' ? (pushAttempts >= maxAttempts ? 'FAILED' : 'RETRY_PENDING') : attempt.outcome;
  await ref.set({ status: finalStatus, attempts, lastAttemptAt: nowMs, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return attempt.outcome === 'FAILED' ? (pushAttempts >= maxAttempts ? 'GAVE_UP' : 'RETRIED') : 'SENT';
}

export interface RenewalTickSummary {
  eliteScans: number;
  operatingLicences: number;
  reminders: number;
  alreadySent: number;
  retried: number;
  failed: number;
  expiredScans: number;
  errors: number;
}

export async function runRenewalTick(
  nowMs = Date.now(),
  opts: { send?: Sender; uids?: string[]; maxPages?: number } = {}
): Promise<RenewalTickSummary> {
  const policy = await loadRenewalPolicy();
  const today = todayJohannesburg(nowMs);
  const send = opts.send ?? sendNotificationToUser;
  const out: RenewalTickSummary = { eliteScans: 0, operatingLicences: 0, reminders: 0, alreadySent: 0, retried: 0, failed: 0, expiredScans: 0, errors: 0 };
  const tally = (r: Awaited<ReturnType<typeof deliverRenewalReminder>>) => {
    if (r === 'SENT') out.reminders += 1;
    else if (r === 'ALREADY_SENT') out.alreadySent += 1;
    else if (r === 'RETRIED') out.retried += 1;
    else out.failed += 1;
  };

  // --- Elite Scan
  const scanDocs: FirebaseFirestore.DocumentSnapshot[] = [];
  if (opts.uids?.length) {
    scanDocs.push(...(await Promise.all(opts.uids.map((u) => db.collection('users').doc(u).get()))));
  } else {
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    for (let page = 0; page < (opts.maxPages ?? 20); page += 1) {
      let q: FirebaseFirestore.Query = db.collection('users').where('eliteScanLedger.renewalDueAtMs', '>', 0).orderBy('eliteScanLedger.renewalDueAtMs').limit(200);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      scanDocs.push(...snap.docs);
      if (snap.size < 200) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
  }
  for (const doc of scanDocs) {
    try {
      const u = doc.data();
      if (!u || u.role !== 'DRIVER') continue;
      const due = Number(u.eliteScanLedger?.renewalDueAtMs);
      if (!Number.isFinite(due) || due <= 0) continue;
      out.eliteScans += 1;
      const status = String(u.vehicleInfo?.eliteScanStatus ?? '').toUpperCase();
      if (status === 'APPROVED' && due < nowMs) {
        if (await expireEliteScanIfDue(doc.id, nowMs)) {
          out.expiredScans += 1;
          try {
            const { checkEliteDriverOnlineEligibility, forceOfflineIfIneligible } = await import('../driverOnlineEligibility');
            const fresh = (await db.collection('users').doc(doc.id).get()).data() ?? null;
            const el = await checkEliteDriverOnlineEligibility(doc.id, fresh);
            await forceOfflineIfIneligible(doc.id, el, fresh);
          } catch {
            /* eligibility is recomputed on every go-online anyway */
          }
        }
      }
      if (status !== 'APPROVED' && status !== 'EXPIRED') continue;
      const expiryDate = todayJohannesburg(due);
      const days = daysUntil(today, expiryDate);
      const level = reminderLevelKey(days, policy.reminderDays);
      if (!level) continue;
      // Do not nag about a renewal that is already in review (status would not be APPROVED/EXPIRED then).
      tally(await deliverRenewalReminder({ uid: doc.id, role: 'DRIVER', kind: 'ELITE_SCAN', subjectKey: doc.id, label: 'Elite Scan verification', expiryDate, screen: 'RenewalCentre' }, level, days, policy.maxDeliveryAttempts, send, nowMs));
    } catch {
      out.errors += 1;
    }
  }

  // --- Operating licences
  const stateDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  {
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    for (let page = 0; page < (opts.maxPages ?? 20); page += 1) {
      let q: FirebaseFirestore.Query = db.collection(OP_LICENCE_STATE).where('approvedExpiry', '>', '').orderBy('approvedExpiry').limit(300);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      stateDocs.push(...snap.docs);
      if (snap.size < 300) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
  }
  for (const s of stateDocs) {
    try {
      const d = s.data();
      if (opts.uids?.length && !opts.uids.includes(String(d.ownerUid))) continue;
      out.operatingLicences += 1;
      // A pending renewal pauses reminders for a still-valid document (but never for an expired one: staff still need it).
      const days = daysUntil(today, String(d.approvedExpiry));
      if (d.pendingRecordId && days >= 0) continue;
      const level = reminderLevelKey(days, policy.reminderDays);
      if (!level) continue;
      const role = d.source === 'DRIVER_VEHICLE' ? 'DRIVER' : 'TAXI_DRIVER';
      tally(await deliverRenewalReminder({ uid: String(d.ownerUid), role, kind: 'OPERATING_LICENCE', subjectKey: s.id, label: `Operating licence (${d.plate || d.vehicleId})`, expiryDate: String(d.approvedExpiry), screen: 'RenewalCentre' }, level, days, policy.maxDeliveryAttempts, send, nowMs));
    } catch {
      out.errors += 1;
    }
  }
  await recordRenewalAudit({ type: 'RENEWAL_TICK', actor: 'system', detail: { ...out, today } }).catch(() => undefined);
  return out;
}

/** Staff view of delivery problems (failed / exhausted reminders). */
export async function listFailedReminders(limit = 100) {
  // Every failed / retrying reminder, most recent attempt first, then cut (was: any N rows sorted afterwards).
  const docs = await collectAll(db.collection(RENEWAL_REMINDERS).where('status', 'in', ['FAILED', 'RETRY_PENDING']), { label: 'failed-renewal-reminders', ceiling: 50_000 });
  return docs.map((d) => d.data()).sort((a, b) => toMs(b.lastAttemptAt) - toMs(a.lastAttemptAt)).slice(0, Math.min(limit, 200));
}
