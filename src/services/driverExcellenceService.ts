/**
 * Elite Go — Driver Excellence Programme
 * Founder messaging, smart auto-accept, next-trip reservation,
 * destination mode, return-trip finder, verification studio slots,
 * dispute centre, safe-stop guidance.
 * Reuses Stage 3–6 / portal / experience services — no duplicates.
 */

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll, countOf, scanAll } from './firestoreScan';
import {
  completePaged,
  parsePageRequest,
  readPage,
  toPaged,
  type PageRequest,
  type Paged,
} from './adminPagination';
import { haversineKm, getDriverPreferences, inferTripCategory } from './driverPortalService';
import { getWorkSessionSummary } from './driverExperienceService';
import { sendNotificationToUser } from './notificationService';

// ─── Roles ────────────────────────────────────────────────────────────────────

export const FOUNDER_ACCESS_ROLES = ['FOUNDER', 'SUPER_ADMIN', 'FOUNDER_DELEGATE'] as const;

export async function getAdminRole(uid: string): Promise<string | null> {
  const adminSnap = await db.collection('admin_users').doc(uid).get();
  if (adminSnap.exists) {
    const d = adminSnap.data()!;
    if (d.isActive === true && d.status === 'ACTIVE' && typeof d.role === 'string') return d.role;
  }
  const userSnap = await db.collection('users').doc(uid).get();
  const role = userSnap.data()?.adminRole || userSnap.data()?.role;
  return typeof role === 'string' ? role : null;
}

export async function assertFounderAccess(uid: string) {
  const role = await getAdminRole(uid);
  if (!role || !(FOUNDER_ACCESS_ROLES as readonly string[]).includes(role)) {
    throw Object.assign(new Error('Founder role required to access founder messages.'), { status: 403 });
  }
  return role;
}

function refCode(prefix: string) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

async function audit(action: string, actorUid: string, detail: Record<string, unknown>) {
  await db.collection('admin_audit_logs').add({
    action,
    actorUid,
    ...detail,
    timestamp: FieldValue.serverTimestamp(),
    at: Date.now(),
  });
}

// ─── 12. Talk to the Founder ──────────────────────────────────────────────────

export const FOUNDER_CATEGORIES = [
  'PLATFORM_FEEDBACK',
  'SAFETY_CONCERN',
  'EARNINGS_POLICY',
  'PARTNERSHIP',
  'APPRECIATION',
  'OTHER',
] as const;

export type FounderMessageStatus =
  | 'RECEIVED'
  | 'OPEN'
  | 'IN_PROGRESS'
  | 'AWAITING_DRIVER'
  | 'RESOLVED';

export async function createFounderMessage(
  driverUid: string,
  body: {
    category: string;
    subject: string;
    message: string;
    tripId?: string | null;
    attachmentStoragePaths?: string[];
  }
) {
  const category = (FOUNDER_CATEGORIES as readonly string[]).includes(body.category)
    ? body.category
    : 'OTHER';
  const subject = String(body.subject || '').trim().slice(0, 160);
  const message = String(body.message || '').trim().slice(0, 8000);
  if (!subject || !message) throw new Error('Subject and message are required.');

  const paths = (body.attachmentStoragePaths ?? [])
    .map((p) => String(p))
    .filter((p) => p.startsWith(`founder_attachments/${driverUid}/`))
    .slice(0, 5);

  // Verify objects exist when Storage available
  for (const path of paths) {
    try {
      const { getStorage } = await import('firebase-admin/storage');
      const bucket = getStorage().bucket();
      const [exists] = await bucket.file(path).exists();
      if (!exists) throw new Error(`Attachment not found: ${path}`);
    } catch (e: any) {
      if (String(e.message || '').startsWith('Attachment not found')) throw e;
      // Emulator / missing bucket: accept path shape only
    }
  }

  const id = crypto.randomBytes(10).toString('hex');
  const referenceNumber = refCode('FOU');
  const now = Date.now();
  const doc = {
    messageId: id,
    referenceNumber,
    driverUid,
    category,
    subject,
    status: 'RECEIVED' as FounderMessageStatus,
    tripId: body.tripId ?? null,
    attachmentStoragePaths: paths,
    createdAt: now,
    updatedAt: now,
    firstOpenedAt: null as number | null,
    firstRepliedAt: null as number | null,
    resolvedAt: null as number | null,
    escalated: false,
    assignedStaffUid: null as string | null,
    expectationNote:
      'Messages are read by the founder team. Replies are not guaranteed to be immediate. This is not an emergency channel — call 10111 / 112 if in danger.',
    thread: [
      {
        entryId: crypto.randomBytes(6).toString('hex'),
        authorUid: driverUid,
        authorRole: 'DRIVER',
        body: message,
        createdAt: now,
      },
    ],
  };
  await db.collection('founderMessages').doc(id).set(doc);
  await audit('FOUNDER_MESSAGE_CREATED', driverUid, { messageId: id, referenceNumber, category });
  return {
    messageId: id,
    referenceNumber,
    status: doc.status,
    expectationNote: doc.expectationNote,
  };
}

export async function listDriverFounderMessages(driverUid: string) {
  const snap = await db
    .collection('founderMessages')
    .where('driverUid', '==', driverUid)
    .limit(50)
    .get();
  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        messageId: x.messageId,
        referenceNumber: x.referenceNumber,
        category: x.category,
        subject: x.subject,
        status: x.status,
        createdAt: x.createdAt,
        updatedAt: x.updatedAt,
        expectationNote: x.expectationNote,
      };
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export async function getFounderMessageForDriver(driverUid: string, messageId: string) {
  const snap = await db.collection('founderMessages').doc(messageId).get();
  if (!snap.exists) throw new Error('Message not found.');
  const x = snap.data()!;
  if (x.driverUid !== driverUid) throw Object.assign(new Error('Forbidden'), { status: 403 });
  return x;
}

export async function reopenFounderMessage(driverUid: string, messageId: string, note?: string) {
  const ref = db.collection('founderMessages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Message not found.');
  const x = snap.data()!;
  if (x.driverUid !== driverUid) throw Object.assign(new Error('Forbidden'), { status: 403 });
  if (x.status !== 'RESOLVED' && x.status !== 'AWAITING_DRIVER') {
    throw new Error('Only resolved or awaiting-driver messages can be reopened by the driver.');
  }
  const now = Date.now();
  const entry = {
    entryId: crypto.randomBytes(6).toString('hex'),
    authorUid: driverUid,
    authorRole: 'DRIVER',
    body: (note || 'Driver reopened this conversation.').slice(0, 2000),
    createdAt: now,
  };
  await ref.update({
    status: 'OPEN',
    updatedAt: now,
    resolvedAt: null,
    thread: FieldValue.arrayUnion(entry),
  });
  await audit('FOUNDER_MESSAGE_REOPENED', driverUid, { messageId });
  return getFounderMessageForDriver(driverUid, messageId);
}

export async function driverReplyFounderMessage(driverUid: string, messageId: string, body: string) {
  const text = String(body || '').trim().slice(0, 8000);
  if (!text) throw new Error('Reply body required.');
  const ref = db.collection('founderMessages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Message not found.');
  const x = snap.data()!;
  if (x.driverUid !== driverUid) throw Object.assign(new Error('Forbidden'), { status: 403 });
  if (x.status === 'RESOLVED') throw new Error('Resolved messages must be reopened before replying.');
  const now = Date.now();
  const entry = {
    entryId: crypto.randomBytes(6).toString('hex'),
    authorUid: driverUid,
    authorRole: 'DRIVER',
    body: text,
    createdAt: now,
  };
  await ref.update({
    status: x.status === 'AWAITING_DRIVER' ? 'OPEN' : x.status,
    updatedAt: now,
    thread: FieldValue.arrayUnion(entry),
  });
  return getFounderMessageForDriver(driverUid, messageId);
}

export async function adminListFounderMessages(opts: { status?: string; q?: string; page?: PageRequest }): Promise<Paged<any>> {
  let base: Query = db.collection('founderMessages');
  if (opts.status) base = base.where('status', '==', opts.status);
  let docs: QueryDocumentSnapshot[];
  let paged: { hasMore: boolean; nextCursor: string | null; limit: number } | null = null;
  if (opts.q) {
    // A text search must look at EVERY message (a page-by-page search would miss matches on later pages).
    docs = await collectAll(base, { label: 'founder-messages-search', ceiling: 50_000 });
  } else {
    const page = await readPage(base, opts.page ?? parsePageRequest({}, { limit: 150 }));
    docs = page.docs;
    paged = page;
  }
  let rows = docs.map((d) => d.data());
  if (opts.q) {
    const q = opts.q.toLowerCase();
    rows = rows.filter(
      (r) =>
        String(r.referenceNumber || '').toLowerCase().includes(q) ||
        String(r.subject || '').toLowerCase().includes(q) ||
        String(r.driverUid || '').toLowerCase().includes(q)
    );
  }
  const mapped = rows
    .map((x) => ({
      messageId: x.messageId,
      referenceNumber: x.referenceNumber,
      driverUid: x.driverUid,
      category: x.category,
      subject: x.subject,
      status: x.status,
      escalated: !!x.escalated,
      createdAt: x.createdAt,
      updatedAt: x.updatedAt,
      firstRepliedAt: x.firstRepliedAt,
      resolvedAt: x.resolvedAt,
    }))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return paged ? toPaged(paged, mapped) : completePaged(mapped);
}

export async function adminGetFounderMessage(adminUid: string, messageId: string) {
  await assertFounderAccess(adminUid);
  const snap = await db.collection('founderMessages').doc(messageId).get();
  if (!snap.exists) throw new Error('Message not found.');
  const x = snap.data()!;
  const patch: Record<string, unknown> = { updatedAt: Date.now() };
  if (!x.firstOpenedAt) {
    patch.firstOpenedAt = Date.now();
    if (x.status === 'RECEIVED') patch.status = 'OPEN';
    await snap.ref.update(patch);
  }
  await audit('FOUNDER_MESSAGE_VIEWED', adminUid, { messageId });
  return (await snap.ref.get()).data();
}

export async function adminReplyFounderMessage(adminUid: string, messageId: string, body: string) {
  await assertFounderAccess(adminUid);
  const text = String(body || '').trim().slice(0, 8000);
  if (!text) throw new Error('Reply body required.');
  const ref = db.collection('founderMessages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Message not found.');
  const x = snap.data()!;
  const now = Date.now();
  const entry = {
    entryId: crypto.randomBytes(6).toString('hex'),
    authorUid: adminUid,
    authorRole: 'FOUNDER_TEAM',
    body: text,
    createdAt: now,
  };
  const updates: Record<string, unknown> = {
    status: 'AWAITING_DRIVER',
    updatedAt: now,
    thread: FieldValue.arrayUnion(entry),
  };
  if (!x.firstRepliedAt) updates.firstRepliedAt = now;
  await ref.update(updates);
  await audit('FOUNDER_MESSAGE_REPLY', adminUid, { messageId });
  sendNotificationToUser(
    x.driverUid,
    'DRIVER',
    {
      title: 'Founder team replied',
      body: `Reply on ${x.referenceNumber}. Open Talk to the Founder for details.`,
    },
    {
      eventType: 'FOUNDER_REPLY',
      idempotencyKey: `FOUNDER_REPLY-${messageId}-${now}`,
    }
  ).catch(() => {});
  return (await ref.get()).data();
}

export async function adminPatchFounderMessage(
  adminUid: string,
  messageId: string,
  body: { status?: FounderMessageStatus; markRead?: boolean; assignedStaffUid?: string | null }
) {
  await assertFounderAccess(adminUid);
  const ref = db.collection('founderMessages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Message not found.');
  const updates: Record<string, unknown> = { updatedAt: Date.now() };
  if (body.status) {
    const allowed: FounderMessageStatus[] = [
      'RECEIVED',
      'OPEN',
      'IN_PROGRESS',
      'AWAITING_DRIVER',
      'RESOLVED',
    ];
    if (!allowed.includes(body.status)) throw new Error('Invalid status.');
    updates.status = body.status;
    if (body.status === 'RESOLVED') updates.resolvedAt = Date.now();
  }
  if (body.markRead && !snap.data()?.firstOpenedAt) updates.firstOpenedAt = Date.now();
  if (body.assignedStaffUid !== undefined) {
    // Only founder roles may assign; assignees still need FOUNDER_DELEGATE to read
    updates.assignedStaffUid = body.assignedStaffUid;
  }
  await ref.update(updates);
  await audit('FOUNDER_MESSAGE_PATCH', adminUid, { messageId, updates });
  return (await ref.get()).data();
}

export async function adminEscalateFounderMessage(adminUid: string, messageId: string, reason: string) {
  await assertFounderAccess(adminUid);
  const ref = db.collection('founderMessages').doc(messageId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Message not found.');
  await ref.update({
    escalated: true,
    escalateReason: String(reason || '').slice(0, 500),
    escalatedAt: Date.now(),
    escalatedByUid: adminUid,
    updatedAt: Date.now(),
    status: 'IN_PROGRESS',
  });
  await audit('FOUNDER_MESSAGE_ESCALATED', adminUid, { messageId, reason });
  return (await ref.get()).data();
}

export async function founderInboxMetrics() {
  // Whole collection, streamed in pages (never a capped sample): exact status counts via server-side aggregation and exact
  // averages via a running sum, so the metrics stay correct beyond any page limit.
  const col = db.collection('founderMessages');
  const STATUSES = ['RECEIVED', 'OPEN', 'IN_PROGRESS', 'AWAITING_DRIVER', 'RESOLVED'] as const;
  const [total, ...statusCounts] = await Promise.all([
    countOf(col),
    ...STATUSES.map((s) => countOf(col.where('status', '==', s))),
  ]);
  let firstReplySum = 0;
  let firstReplyN = 0;
  let resolutionSum = 0;
  let resolutionN = 0;
  await scanAll(
    col,
    (d) => {
      const r = d.data();
      if (r.firstRepliedAt && r.createdAt) {
        firstReplySum += r.firstRepliedAt - r.createdAt;
        firstReplyN += 1;
      }
      if (r.resolvedAt && r.createdAt) {
        resolutionSum += r.resolvedAt - r.createdAt;
        resolutionN += 1;
      }
    },
    { label: 'founder-inbox-metrics', ceiling: 100_000 }
  );
  const byStatus: Record<string, number> = {};
  STATUSES.forEach((s, i) => (byStatus[s] = statusCounts[i]));
  return {
    total,
    byStatus,
    avgFirstReplyMs: firstReplyN ? firstReplySum / firstReplyN : null,
    avgResolutionMs: resolutionN ? resolutionSum / resolutionN : null,
    note: 'Metrics from the complete founderMessages collection. Not fabricated.',
  };
}

// ─── 2. Smart auto-accept ─────────────────────────────────────────────────────

export interface AutoAcceptSettings {
  enabled: boolean;
  paused: boolean;
  tripCategories: string[];
  maxPickupRadiusKm: number | null;
  destinationModeRequired: boolean;
  minDriverNetCents: number | null;
  updatedAt: number;
}

export const DEFAULT_AUTO_ACCEPT: AutoAcceptSettings = {
  enabled: false,
  paused: false,
  tripCategories: ['LOCAL', 'CITY_TO_CITY'],
  maxPickupRadiusKm: null,
  destinationModeRequired: false,
  minDriverNetCents: null,
  updatedAt: 0,
};

export async function getAutoAcceptSettings(driverUid: string): Promise<AutoAcceptSettings> {
  const snap = await db.collection('users').doc(driverUid).get();
  const raw = snap.data()?.autoAccept ?? {};
  return { ...DEFAULT_AUTO_ACCEPT, ...raw, enabled: !!raw.enabled, paused: !!raw.paused };
}

export async function setAutoAcceptSettings(
  driverUid: string,
  body: Partial<AutoAcceptSettings>
): Promise<AutoAcceptSettings> {
  const current = await getAutoAcceptSettings(driverUid);
  const next: AutoAcceptSettings = {
    ...current,
    enabled: body.enabled === true,
    paused: body.paused === true,
    tripCategories: Array.isArray(body.tripCategories)
      ? body.tripCategories.filter((c) => c === 'LOCAL' || c === 'CITY_TO_CITY').slice(0, 2)
      : current.tripCategories,
    maxPickupRadiusKm:
      body.maxPickupRadiusKm == null
        ? current.maxPickupRadiusKm
        : Math.min(30, Math.max(5, Math.floor(Number(body.maxPickupRadiusKm)))),
    destinationModeRequired: body.destinationModeRequired === true,
    minDriverNetCents:
      body.minDriverNetCents == null
        ? null
        : Math.max(0, Math.floor(Number(body.minDriverNetCents))),
    updatedAt: Date.now(),
  };
  if (!next.enabled) next.paused = false;
  await db.collection('users').doc(driverUid).set({ autoAccept: next }, { merge: true });
  await db.collection('users').doc(driverUid).collection('autoAcceptAudit').add({
    event: 'SETTINGS_UPDATED',
    settings: next,
    at: Date.now(),
  });
  return next;
}

export async function evaluateAutoAcceptOffer(
  driverUid: string,
  offer: {
    tripId: string;
    tripCategory: string;
    pickupDistanceKm: number;
    estimatedDriverNetCents: number | null;
    destinationLat?: number;
    destinationLng?: number;
  }
): Promise<{ accept: boolean; reason: string }> {
  const settings = await getAutoAcceptSettings(driverUid);
  if (!settings.enabled) return { accept: false, reason: 'AUTO_ACCEPT_DISABLED' };
  if (settings.paused) return { accept: false, reason: 'AUTO_ACCEPT_PAUSED' };

  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  if (user.verificationStatus !== 'APPROVED') return { accept: false, reason: 'DRIVER_NOT_APPROVED' };
  if (user.isOnline !== true) return { accept: false, reason: 'DRIVER_OFFLINE' };

  const work = await getWorkSessionSummary(driverUid);
  if (!work.canReceiveNewOffers) return { accept: false, reason: 'WORK_REST_BLOCK' };

  const prefs = await getDriverPreferences(driverUid);
  if (!prefs.tripCategories.includes(offer.tripCategory as any)) {
    return { accept: false, reason: 'CATEGORY_FILTER' };
  }
  if (!settings.tripCategories.includes(offer.tripCategory)) {
    return { accept: false, reason: 'AUTO_ACCEPT_CATEGORY' };
  }
  const radius = settings.maxPickupRadiusKm ?? prefs.pickupRadiusKm;
  if (offer.pickupDistanceKm > radius) return { accept: false, reason: 'PICKUP_RADIUS' };

  if (settings.minDriverNetCents != null) {
    if (offer.estimatedDriverNetCents == null) {
      return { accept: false, reason: 'NET_EARNINGS_UNRELIABLE' };
    }
    if (offer.estimatedDriverNetCents < settings.minDriverNetCents) {
      return { accept: false, reason: 'BELOW_MIN_NET' };
    }
  }

  if (settings.destinationModeRequired || (await getDestinationMode(driverUid)).enabled) {
    const dest = await getDestinationMode(driverUid);
    if (dest.enabled) {
      if (offer.destinationLat == null || offer.destinationLng == null) {
        return { accept: false, reason: 'DESTINATION_UNKNOWN' };
      }
      const d = haversineKm(dest.latitude!, dest.longitude!, offer.destinationLat, offer.destinationLng);
      if (d > dest.radiusKm) return { accept: false, reason: 'OUTSIDE_DESTINATION_MODE' };
    }
  }

  // Active trip → never auto-accept (reservation handles next trip)
  const active = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', 'in', ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'])
    .limit(1)
    .get()
    .catch(async () => {
      const allDocs = await collectAll(db.collection('trips').where('driverUid', '==', driverUid), { label: 'auto-accept-active-fallback', ceiling: 50_000 });
      const all = { docs: allDocs };
      const hit = all.docs.find((d) =>
        ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(d.data().status)
      );
      return { docs: hit ? [hit] : [], empty: !hit };
    });
  if (active.docs.length > 0) return { accept: false, reason: 'HAS_ACTIVE_TRIP' };

  return { accept: true, reason: 'MATCHED_AUTO_ACCEPT_RULES' };
}

export async function recordAutoAcceptDecision(
  driverUid: string,
  tripId: string,
  accepted: boolean,
  reason: string
) {
  await db.collection('users').doc(driverUid).collection('autoAcceptAudit').add({
    tripId,
    accepted,
    reason,
    at: Date.now(),
  });
}

// ─── 3. Next-trip reservation ─────────────────────────────────────────────────

const RESERVATION_TTL_MS = 15 * 60 * 1000;

export async function reserveNextTrip(driverUid: string, tripId: string) {
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  if (user.verificationStatus !== 'APPROVED') throw new Error('Driver must be approved.');

  // The driver's ACTIVE trip is found by status (was: any 30 trips of all time, so a driver with a long history could be
  // told they have no current trip, or be allowed to reserve/promote while one was still running).
  const activeSnap = await db
    .collection('trips')
    .where('driverUid', '==', driverUid)
    .where('status', 'in', ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'])
    .get();
  const active = activeSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .find((t: any) => ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(t.status));
  if (!active) throw new Error('Reserve only while finishing a current trip.');

  const reservedSnap = await collectAll(db.collection('trips').where('reservedByUid', '==', driverUid), {
    label: 'driver-reservations',
    ceiling: 5000,
  });
  const existingRes = reservedSnap
    .map((d) => ({ id: d.id, ...d.data() }))
    .find(
      (t: any) =>
        t.reservedByUid === driverUid &&
        t.reservationStatus === 'RESERVED' &&
        (t.reservationExpiresAt ?? 0) > Date.now()
    );
  if (existingRes && existingRes.id !== tripId) {
    throw new Error('You already have one active next-trip reservation.');
  }

  const work = await getWorkSessionSummary(driverUid);
  if (!work.canReceiveNewOffers) throw new Error('Work/rest policy blocks new reservations.');

  return db.runTransaction(async (tx) => {
    const tripRef = db.collection('trips').doc(tripId);
    const tripSnap = await tx.get(tripRef);
    if (!tripSnap.exists) throw new Error('Trip not found.');
    const t = tripSnap.data()!;
    if (t.status !== 'REQUESTED' || (t.driverUid != null && t.driverUid !== '')) {
      throw new Error('Trip is no longer available for reservation.');
    }
    if (t.reservedByUid && t.reservedByUid !== driverUid && (t.reservationExpiresAt ?? 0) > Date.now()) {
      throw new Error('Trip is reserved by another driver.');
    }
    const now = Date.now();
    const expiresAt = now + RESERVATION_TTL_MS;
    tx.update(tripRef, {
      reservedByUid: driverUid,
      reservationStatus: 'RESERVED',
      reservationExpiresAt: expiresAt,
      reservedAt: now,
      updatedAt: now,
      // Do NOT assign as ACCEPTED yet — one active trip maximum
      noteReservation: 'Reserved for after current trip completes. Not started.',
    });
    return {
      tripId,
      reservationStatus: 'RESERVED',
      expiresAt,
      currentTripId: active.id,
      note: 'Reservation held until expiry or release. Trip will not start until current trip completes and you confirm availability.',
    };
  });
}

export async function releaseReservation(driverUid: string, tripId: string) {
  return db.runTransaction(async (tx) => {
    const tripRef = db.collection('trips').doc(tripId);
    const snap = await tx.get(tripRef);
    if (!snap.exists) throw new Error('Trip not found.');
    const t = snap.data()!;
    if (t.reservedByUid !== driverUid) throw new Error('Not your reservation.');
    tx.update(tripRef, {
      reservedByUid: null,
      reservationStatus: 'RELEASED',
      reservationExpiresAt: null,
      updatedAt: Date.now(),
    });
    return { tripId, reservationStatus: 'RELEASED' };
  });
}

export async function getActiveReservation(driverUid: string) {
  const snap = { docs: await collectAll(db.collection('trips').where('reservedByUid', '==', driverUid), { label: 'driver-active-reservation', ceiling: 5000 }) };
  const now = Date.now();
  for (const doc of snap.docs) {
    const t = doc.data();
    if (t.reservationStatus === 'RESERVED' && (t.reservationExpiresAt ?? 0) > now) {
      return {
        tripId: doc.id,
        expiresAt: t.reservationExpiresAt,
        pickupAddress: t.pickupLocation?.address ?? '',
        destinationAddress: t.destination?.address ?? '',
        reservationStatus: 'RESERVED',
      };
    }
    if (t.reservationStatus === 'RESERVED' && (t.reservationExpiresAt ?? 0) <= now) {
      await doc.ref.update({
        reservedByUid: null,
        reservationStatus: 'EXPIRED',
        updatedAt: now,
      });
    }
  }
  return null;
}

export async function promoteReservationIfReady(driverUid: string) {
  const res = await getActiveReservation(driverUid);
  if (!res) return { promoted: false, reason: 'NO_RESERVATION' };

  const activeSnap = await db.collection('trips').where('driverUid', '==', driverUid).where('status', 'in', ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS']).get();
  const stillActive = activeSnap.docs.some((d) =>
    ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(d.data().status)
  );
  if (stillActive) return { promoted: false, reason: 'CURRENT_TRIP_ACTIVE' };

  // Revalidate then accept via lifecycle
  const { acceptTripRequest } = await import('./tripLifecycle');
  // Clear reservation fields first inside accept path — accept requires REQUESTED + no driver
  await db.collection('trips').doc(res.tripId).update({
    reservedByUid: null,
    reservationStatus: 'PROMOTING',
    updatedAt: Date.now(),
  });
  try {
    const result = await acceptTripRequest(res.tripId, driverUid);
    await db.collection('trips').doc(res.tripId).set(
      { reservationStatus: 'PROMOTED', reservationPromotedAt: Date.now() },
      { merge: true }
    );
    return { promoted: true, result };
  } catch (e: any) {
    await db.collection('trips').doc(res.tripId).set(
      {
        reservationStatus: 'FAILED_PROMOTE',
        reservedByUid: null,
        updatedAt: Date.now(),
        promoteError: String(e.message || e).slice(0, 200),
      },
      { merge: true }
    );
    return { promoted: false, reason: e.message };
  }
}

// ─── 5. Destination mode ──────────────────────────────────────────────────────

export async function getDestinationMode(driverUid: string) {
  const snap = await db.collection('users').doc(driverUid).get();
  const d = snap.data()?.destinationMode ?? {};
  return {
    enabled: !!d.enabled,
    latitude: typeof d.latitude === 'number' ? d.latitude : null,
    longitude: typeof d.longitude === 'number' ? d.longitude : null,
    label: d.label ?? '',
    radiusKm: typeof d.radiusKm === 'number' ? Math.min(30, Math.max(5, d.radiusKm)) : 15,
    updatedAt: d.updatedAt ?? 0,
    note: 'When enabled, matching prefers trips ending near your chosen destination. Not a guaranteed demand signal.',
  };
}

export async function setDestinationMode(
  driverUid: string,
  body: { enabled: boolean; latitude?: number; longitude?: number; label?: string; radiusKm?: number }
) {
  if (body.enabled) {
    if (typeof body.latitude !== 'number' || typeof body.longitude !== 'number') {
      throw new Error('latitude and longitude required when enabling destination mode.');
    }
  }
  const doc = {
    enabled: !!body.enabled,
    latitude: body.enabled ? body.latitude : null,
    longitude: body.enabled ? body.longitude : null,
    label: String(body.label || '').slice(0, 80),
    radiusKm: Math.min(30, Math.max(5, Math.floor(body.radiusKm ?? 15))),
    updatedAt: Date.now(),
  };
  await db.collection('users').doc(driverUid).set({ destinationMode: doc }, { merge: true });
  return getDestinationMode(driverUid);
}

// ─── 6. City-to-city return trip finder ────────────────────────────────────────

export async function findReturnTrips(driverUid: string) {
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  const loc = user.lastKnownLocation as { latitude?: number; longitude?: number } | undefined;
  if (loc?.latitude == null || loc?.longitude == null) {
    return {
      offers: [],
      note: 'Waiting for GPS before listing return trips toward home/base.',
    };
  }
  const home = user.homeBase as { latitude?: number; longitude?: number; label?: string } | undefined;
  const destMode = await getDestinationMode(driverUid);
  const targetLat = destMode.enabled && destMode.latitude != null ? destMode.latitude : home?.latitude;
  const targetLng =
    destMode.enabled && destMode.longitude != null ? destMode.longitude : home?.longitude;
  if (targetLat == null || targetLng == null) {
    return {
      offers: [],
      note: 'Set a home base or enable destination mode to find return trips. No invented demand.',
    };
  }

  const prefs = await getDriverPreferences(driverUid);
  const trips = await db.collection('trips').where('status', '==', 'REQUESTED').limit(80).get();
  const offers = [];
  for (const doc of trips.docs) {
    const t = doc.data();
    if (t.driverUid) continue;
    const dest = t.destination ?? {};
    const dlat = Number(dest.latitude);
    const dlng = Number(dest.longitude);
    if (!Number.isFinite(dlat) || !Number.isFinite(dlng)) continue;
    const distanceKm = typeof t.distanceKm === 'number' ? t.distanceKm : null;
    const category =
      t.rideCategory === 'CITY_TO_CITY' || t.rideCategory === 'LOCAL'
        ? t.rideCategory
        : inferTripCategory(distanceKm);
    if (category !== 'CITY_TO_CITY') continue;
    if (!prefs.tripCategories.includes('CITY_TO_CITY' as any)) continue;
    const towardHomeKm = haversineKm(dlat, dlng, targetLat, targetLng);
    if (towardHomeKm > (destMode.radiusKm || 30)) continue;
    const pickup = t.pickupLocation ?? {};
    const plat = Number(pickup.latitude);
    const plng = Number(pickup.longitude);
    if (!Number.isFinite(plat) || !Number.isFinite(plng)) continue;
    const pickupDistanceKm = haversineKm(loc.latitude!, loc.longitude!, plat, plng);
    if (pickupDistanceKm > prefs.pickupRadiusKm) continue;
    offers.push({
      tripId: doc.id,
      pickupAddress: String(pickup.address ?? ''),
      destinationAddress: String(dest.address ?? ''),
      towardTargetKm: Math.round(towardHomeKm * 10) / 10,
      pickupDistanceKm: Math.round(pickupDistanceKm * 10) / 10,
      fareEstimateCents: t.fareEstimateCents ?? null,
      tripCategory: 'CITY_TO_CITY',
      note: 'Real REQUESTED trip ending near your target — not invented demand.',
    });
  }
  offers.sort((a, b) => a.towardTargetKm - b.towardTargetKm);
  return {
    offers: offers.slice(0, 20),
    targetLabel: destMode.label || home?.label || 'Home/base',
    note: 'Only live REQUESTED city-to-city trips near your target are listed.',
  };
}

// ─── 4. Verification studio (slot confirmations) ───────────────────────────────

export const VERIFICATION_SLOTS = [
  'IDENTITY_DOCUMENT',
  'SELFIE',
  'LICENCE',
  'PRDP',
  'VEHICLE_FRONT',
  'VEHICLE_REAR',
  'VEHICLE_LEFT',
  'VEHICLE_RIGHT',
  'VEHICLE_INTERIOR',
  'NUMBER_PLATE',
  'REGISTRATION',
] as const;

/**
 * Documents submitted with the driver registration form live on the user profile
 * (driver_documents/{uid}/...). They are the evidence Admin reviews before approval,
 * so they satisfy the matching studio slot unless a studio upload supersedes them.
 */
function registrationDocuments(driverUid: string, user: Record<string, any>): Record<string, string> {
  const owned = (value: unknown) =>
    typeof value === 'string' && value.startsWith(`driver_documents/${driverUid}/`) ? value : '';
  const licence = user.licenceInfo || {};
  const docs: Record<string, string> = {
    IDENTITY_DOCUMENT: owned(user.idDocumentPath),
    SELFIE: owned(user.selfiePath),
    LICENCE: owned(licence.licenceDocumentPath),
    PRDP: owned(licence.prdpDocumentPath),
  };
  for (const key of Object.keys(docs)) if (!docs[key]) delete docs[key];
  return docs;
}

export async function listVerificationStudio(driverUid: string) {
  const [snap, userSnap] = await Promise.all([
    db.collection('users').doc(driverUid).collection('verificationStudio').limit(40).get(),
    db.collection('users').doc(driverUid).get(),
  ]);
  const user = userSnap.data() || {};
  const bySlot: Record<string, any> = {};
  for (const d of snap.docs) bySlot[d.id] = d.data();
  const registration = registrationDocuments(driverUid, user);
  const review = user.documentReview ?? {};
  const licence = user.licenceInfo ?? {};
  /** Account approval must never auto-approve individual documents. */
  const registrationReviewStatus = (slot: string): string => {
    const fromReview =
      slot === 'IDENTITY_DOCUMENT'
        ? review.identity?.status
        : slot === 'SELFIE'
          ? review.selfie?.status
          : slot === 'LICENCE'
            ? review.licence?.status ?? licence.licenceReviewStatus
            : slot === 'PRDP'
              ? review.prdp?.status ?? licence.prdpReviewStatus
              : null;
    const raw = String(fromReview ?? '').toUpperCase();
    if (raw === 'APPROVED' || raw === 'VERIFIED') return 'APPROVED';
    if (raw === 'REJECTED' || raw === 'DOCS_REJECTED') return 'REJECTED';
    if (raw === 'EXPIRED') return 'EXPIRED';
    // Has a registration file but no individual approval → still pending.
    return 'PENDING_REVIEW';
  };
  return {
    slots: VERIFICATION_SLOTS.map((slot) => {
      const studio = bySlot[slot];
      if (studio) {
        return {
          slot,
          status: studio.status ?? 'MISSING',
          storagePath: studio.storagePath ?? null,
          uploadedAt: studio.uploadedAt ?? null,
          reviewStatus: studio.reviewStatus ?? null,
          expiryAt: studio.expiryAt ?? null,
          source: 'VERIFICATION_STUDIO',
        };
      }
      if (registration[slot]) {
        return {
          slot,
          status: 'UPLOADED',
          storagePath: registration[slot],
          uploadedAt: null,
          reviewStatus: registrationReviewStatus(slot),
          source: 'REGISTRATION',
        };
      }
      return { slot, status: 'MISSING', storagePath: null, uploadedAt: null, reviewStatus: null, source: null };
    }),
    note: 'Uploads require Admin review. Confirmation does not auto-approve the driver. Account approval is not document approval.',
    consentRequired: true,
  };
}

export async function confirmVerificationSlot(
  driverUid: string,
  body: { slot: string; storagePath: string; consent: boolean }
) {
  if (!body.consent) throw new Error('Explicit consent is required to upload verification evidence.');
  const slot = String(body.slot || '').toUpperCase();
  if (!(VERIFICATION_SLOTS as readonly string[]).includes(slot)) throw new Error('Invalid slot.');
  const path = String(body.storagePath || '');
  if (!path.startsWith(`verification_studio/${driverUid}/`)) {
    throw new Error('storagePath must be under verification_studio/{uid}/');
  }
  try {
    const { getStorage } = await import('firebase-admin/storage');
    const storage = getStorage();
    const primary = storage.bucket();
    const [existsPrimary] = await primary.file(path).exists();
    if (!existsPrimary) {
      // Android SDK bucket is *.firebasestorage.app; older pilot seeds used *.appspot.com.
      const projectId = process.env.FIREBASE_PROJECT_ID;
      if (!projectId) {
        throw new Error('FIREBASE_PROJECT_ID is required to resolve the Storage bucket. Refusing to guess a project.');
      }
      const altName = primary.name.endsWith('.appspot.com')
        ? `${projectId}.firebasestorage.app`
        : `${projectId}.appspot.com`;
      const [existsAlt] =
        altName === primary.name
          ? [false]
          : await storage.bucket(altName).file(path).exists();
      if (!existsAlt) throw new Error('Storage object does not exist.');
    }
  } catch (e: any) {
    if (String(e.message).includes('does not exist')) throw e;
  }
  const { inspectStoredUpload } = await import('../documents/storedUploadInspection');
  const inspection = await inspectStoredUpload(driverUid, slot, path);
  const doc = {
    slot,
    storagePath: path,
    status: 'UPLOADED',
    reviewStatus: 'PENDING_REVIEW',
    uploadedAt: Date.now(),
    consentAt: Date.now(),
    autoApprove: false,
    inspection,
  };
  await db.collection('users').doc(driverUid).collection('verificationStudio').doc(slot).set(doc);
  await audit('VERIFICATION_SLOT_CONFIRMED', driverUid, { slot, path });
  return { ...doc, note: 'Pending Admin review — does not approve the driver.' };
}

// ─── 18. Dispute / protection centre ──────────────────────────────────────────

export async function createDispute(
  driverUid: string,
  body: { category: string; subject: string; description: string; tripId?: string | null }
) {
  const id = crypto.randomBytes(8).toString('hex');
  const referenceNumber = refCode('DSP');
  const doc = {
    disputeId: id,
    referenceNumber,
    driverUid,
    category: String(body.category || 'TRIP').slice(0, 40),
    subject: String(body.subject || '').slice(0, 160),
    description: String(body.description || '').slice(0, 4000),
    tripId: body.tripId ?? null,
    status: 'OPEN',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    channel: 'DISPUTE_CENTRE',
    note: 'Separate from founder messages and emergency SOS.',
  };
  if (!doc.subject || !doc.description) throw new Error('Subject and description required.');
  await db.collection('driverDisputes').doc(id).set(doc);
  return doc;
}

export async function listDriverDisputes(driverUid: string) {
  const snap = await db.collection('driverDisputes').where('driverUid', '==', driverUid).limit(40).get();
  return snap.docs.map((d) => d.data()).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export async function adminListDisputes(page?: PageRequest): Promise<Paged<any>> {
  const p = await readPage(db.collection('driverDisputes'), page ?? parsePageRequest({}, { limit: 100 }));
  const rows = p.docs.map((d) => d.data()).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return toPaged(p, rows);
}

// ─── 14. Safe stopping guidance ───────────────────────────────────────────────

export function getSafeStopGuidance() {
  return {
    tips: [
      'Prefer well-lit public areas for pickup and drop-off when safe and legal.',
      'Do not stop in active traffic lanes, intersections, or restricted curb zones.',
      'Use map routing as guidance — local road rules and temporary closures always override the app.',
      'Straight-line distances are never verified road routes.',
    ],
    emergencyNote: 'Elite Go does not provide emergency dispatch from this screen.',
  };
}

// ─── Admin excellence lists ───────────────────────────────────────────────────

export async function adminListAutoAcceptAudit(limitN = 100) {
  // Collection-group style scan via recent users is expensive; use dedicated audit collection if present
  const snap = await db.collection('autoAcceptAuditGlobal').orderBy('at', 'desc').limit(limitN).get().catch(async () => {
    return { docs: [] as FirebaseFirestore.QueryDocumentSnapshot[] };
  });
  return snap.docs.map((d) => d.data());
}

export async function adminListReservations(page?: PageRequest): Promise<Paged<any>> {
  const p = await readPage(
    db.collection('trips').where('reservationStatus', '==', 'RESERVED'),
    page ?? parsePageRequest({}, { limit: 100 })
  );
  const rows = p.docs.map((d) => {
    const t = d.data();
    return {
      tripId: d.id,
      reservedByUid: t.reservedByUid,
      expiresAt: t.reservationExpiresAt,
      status: t.status,
      reservationStatus: t.reservationStatus,
    };
  });
  return toPaged(p, rows);
}
