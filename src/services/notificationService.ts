/**
 * Elite Go — Notification Service (Stage 5)
 *
 * Sends FCM push notifications via Firebase Admin SDK.
 * All sends originate from trusted backend code; clients never call FCM directly.
 *
 * FCM Emulator limitation: Firebase Emulator Suite does NOT include a Cloud Messaging
 * emulator. When USE_EMULATOR=true the service stores a log entry with
 * status=EMULATOR_SKIP and returns without contacting FCM. Token registration in
 * Firestore still works correctly via the Firestore emulator.
 */

import { admin, db } from '../config/firebase';
import { collectAll } from './firestoreScan';
import { FieldValue } from 'firebase-admin/firestore';
import crypto from 'crypto';
import { channelForEvent, categoryForEvent, screenHintForEvent } from './alertChannels';
import { evaluateNotificationGate, getNotificationPreferences, nextQuietHoursEndMs } from './notificationPreferences';
import {
  isPrivacySensitiveEvent,
  privacySafePreview,
} from './notificationEventCatalogue';

// ─── Types ────────────────────────────────────────────────────────────────────

export type NotificationEventType =
  | 'TRIP_REQUESTED'
  | 'TRIP_SUBMITTED'
  | 'FINDING_DRIVER'
  | 'TRIP_ACCEPTED'
  | 'DRIVER_APPROACHING'
  | 'DRIVER_NEARBY'
  | 'DRIVER_ARRIVED'
  | 'DRIVER_ARRIVAL_UNVERIFIED'
  | 'DRIVER_WAITING'
  | 'TRIP_STARTED'
  | 'TRIP_COMPLETED'
  | 'TRIP_CANCELLED_BY_DRIVER'
  | 'TRIP_CANCELLED_BY_PASSENGER'
  | 'TRIP_REQUEST_CANCELLED'
  | 'TRIP_OFFER_EXPIRED'
  | 'NO_DRIVER_AVAILABLE'
  | 'PICKUP_CHANGED'
  | 'SCHEDULED_RIDE_REMINDER'
  | 'CHAT_MESSAGE'
  | 'CHAT_ACCESS_CHANGED'
  | 'INCOMING_CALL'
  | 'RATING_REQUESTED'
  | 'RATING_RECEIVED'
  | 'SUPPORT_CASE_CREATED'
  | 'SUPPORT_CASE_UPDATED'
  | 'SUPPORT_CASE_RESOLVED'
  | 'LOST_ITEM_CASE_UPDATED'
  | 'SAFETY_REPORT_RECEIVED'
  | 'SAFETY_REPORT_UPDATED'
  | 'SAFETY_REPORT_RESOLVED'
  | 'PAYMENT_SUCCESS'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_REFUND'
  | 'RECEIPT_READY'
  | 'EARNINGS_UPDATE'
  | 'TAXI_BOOKING'
  | 'TAXI_CANCEL'
  | 'TAXI_BOARDING'
  | 'TAXI_DEPARTURE'
  | 'FLEET_INVITE'
  | 'FLEET_ACTIVATION'
  | 'SAFETY_SOS'
  | 'SAFETY_UPDATE'
  | 'SAFETY_OPS'
  | 'ACCOUNT_VERIFICATION'
  | 'DOCUMENT_EXPIRY'
  | 'VEHICLE_COMPLIANCE_REMINDER'
  | 'PICKUP_HOURS_REMINDER'
  | 'ELITE_PLAY_DAILY_CHALLENGE'
  | 'GROWTH_REWARD'
  | 'PROMOTION_UPDATE'
  | 'DRIVER_CARE_ALERT'
  | 'SUBSCRIPTION_REMINDER'
  | 'INSPECTION_UPDATE'
  | 'SERVICE_FAILURE'
  | 'BROADCAST_ANNOUNCEMENT'
  | 'FOUNDER_REPLY'
  | 'FARE_OFFER_INCREASED'
  | 'FARE_PROPOSAL_PENDING'
  // Elite Send / Courier — kept distinct from ride TRIP_* (no product merge)
  | 'ELITE_SEND_CREATED'
  | 'ELITE_SEND_ASSIGNED'
  | 'ELITE_SEND_DRIVER_ARRIVING'
  | 'ELITE_SEND_COLLECTED'
  | 'ELITE_SEND_IN_TRANSIT'
  | 'ELITE_SEND_ARRIVED_DEST'
  | 'ELITE_SEND_DELIVERED'
  | 'ELITE_SEND_FAILED'
  | 'ELITE_SEND_CANCELLED'
  | 'ELITE_COURIER_CREATED'
  | 'ELITE_COURIER_ASSIGNED'
  | 'ELITE_COURIER_DRIVER_ARRIVING'
  | 'ELITE_COURIER_COLLECTED'
  | 'ELITE_COURIER_IN_TRANSIT'
  | 'ELITE_COURIER_ARRIVED_DEST'
  | 'ELITE_COURIER_DELIVERED'
  | 'ELITE_COURIER_FAILED'
  | 'ELITE_COURIER_CANCELLED';

export type NotificationStatus =
  | 'QUEUED'
  | 'DEFERRED'
  | 'SENT'
  | 'PARTIAL'
  | 'FAILED'
  | 'EMULATOR_SKIP'
  | 'NO_TOKENS'
  | 'SUPPRESSED'
  | 'INBOX_ONLY';

export interface NotificationPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface SendToUserOptions {
  tripId?: string;
  eventType: NotificationEventType;
  /** Required for stable dedup. If omitted, derived from eventType+uid+tripId (+ subjectId). */
  idempotencyKey?: string;
  subjectId?: string;
  /** Offer expiry epoch ms for ride requests (client cancels repeating alert). */
  offerExpiresAt?: number;
  skipInbox?: boolean;
  /** Optional clock override for deterministic quiet-hours / scheduling evaluation. */
  nowMs?: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isEmulatorMode(): boolean {
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST
  );
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
}

async function getActiveTokensForUser(uid: string): Promise<string[]> {
  try {
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('deviceTokens')
      .where('isActive', '==', true)
      .get();
    return snap.docs.map((d) => d.data().token as string).filter(Boolean);
  } catch {
    return [];
  }
}

async function deactivateToken(uid: string, token: string): Promise<void> {
  try {
    const tokenHash = hashToken(token);
    await db
      .collection('users')
      .doc(uid)
      .collection('deviceTokens')
      .doc(tokenHash)
      .update({ isActive: false, deactivatedAt: FieldValue.serverTimestamp() });
  } catch {
    // Best-effort; don't throw
  }
}

async function writeNotificationLog(
  logId: string,
  {
    eventType,
    tripId,
    recipientUid,
    recipientRole,
    title,
    body,
    status,
    fcmMessageIds,
    failureReasons,
    tokenCount,
  }: {
    eventType: NotificationEventType;
    tripId?: string;
    recipientUid: string;
    recipientRole: string;
    title: string;
    body: string;
    status: NotificationStatus;
    fcmMessageIds: string[];
    failureReasons: string[];
    tokenCount: number;
  }
): Promise<void> {
  try {
    await db.collection('notificationLogs').doc(logId).set({
      logId,
      eventType,
      tripId: tripId ?? null,
      recipientUid,
      recipientRole,
      title,
      body,
      status,
      fcmMessageIds,
      failureReasons,
      tokenCount,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.warn('[NotificationService] Failed to write notification log:', err);
  }
}

// ─── Core send function ───────────────────────────────────────────────────────

async function writeInboxItem(
  uid: string,
  payload: NotificationPayload,
  options: SendToUserOptions,
  eventId: string
): Promise<void> {
  if (options.skipInbox) return;
  try {
    const category = categoryForEvent(options.eventType);
    const ref = db
      .collection('user_notifications')
      .doc(uid)
      .collection('items')
      .doc(eventId);
    await ref.set(
      {
        eventId,
        title: payload.title.slice(0, 120),
        body: payload.body.slice(0, 500),
        type: options.eventType,
        category,
        tripId: options.tripId ?? null,
        subjectId: options.subjectId ?? null,
        screen: payload.data?.screen ?? screenHintForEvent(options.eventType, 'USER'),
        offerExpiresAt: options.offerExpiresAt ?? null,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('[NotificationService] Inbox write failed:', err);
  }
}

/**
 * Sends a push notification to all active devices for a single user.
 * Always attempts an inbox write first. Never throws — failures are logged.
 */
export async function sendNotificationToUser(
  uid: string,
  recipientRole: string,
  payload: NotificationPayload,
  options: SendToUserOptions
): Promise<NotificationStatus> {
  return trackNotificationWork(sendNotificationToUserInternal(uid, recipientRole, payload, options));
}

async function sendNotificationToUserInternal(
  uid: string,
  recipientRole: string,
  payload: NotificationPayload,
  options: SendToUserOptions
): Promise<NotificationStatus> {
  const idempotencyKey =
    options.idempotencyKey ??
    `${options.eventType}-${uid}-${options.tripId ?? options.subjectId ?? 'nosubject'}`;
  const logId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20);
  const eventId = logId;
  const channelId = channelForEvent(options.eventType);

  try {
    // Memory-only Jest suites must not wait on a down Firestore emulator.
    if (process.env.NODE_ENV === 'test' && process.env.ELITE_JEST_FIRESTORE_REACHABLE === 'false') {
      return 'EMULATOR_SKIP';
    }
    // Dedup: any prior terminal-ish attempt for this key skips re-send (inbox already present).
    const existing = await db.collection('notificationLogs').doc(logId).get();
    if (existing.exists) {
      const st = existing.data()?.status as NotificationStatus | undefined;
      if (st === 'SENT' || st === 'EMULATOR_SKIP' || st === 'SUPPRESSED' || st === 'INBOX_ONLY' || st === 'PARTIAL') {
        return st;
      }
    }

    const enriched: NotificationPayload = {
      ...payload,
      data: {
        screen: screenHintForEvent(options.eventType, recipientRole),
        category: categoryForEvent(options.eventType),
        channelId,
        eventId,
        ...(options.offerExpiresAt ? { offerExpiresAt: String(options.offerExpiresAt) } : {}),
        ...payload.data,
        eventType: options.eventType,
        tripId: options.tripId ?? '',
      },
    };

    const nowMs = options.nowMs ?? Date.now();
    const gate = await evaluateNotificationGate(uid, options.eventType, nowMs);
    if (gate === 'DEFER') {
      const prefs = await getNotificationPreferences(uid);
      const deliverAfterMs = nextQuietHoursEndMs(prefs, nowMs);
      const deferRef = db.collection('deferredNotifications').doc(logId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(deferRef);
        if (snap.exists) return;
        tx.create(deferRef, {
          deferId: logId,
          uid,
          recipientRole,
          payload: enriched,
          options: {
            tripId: options.tripId ?? null,
            eventType: options.eventType,
            idempotencyKey,
            subjectId: options.subjectId ?? null,
            skipInbox: options.skipInbox === true,
          },
          reason: 'QUIET_HOURS',
          status: 'PENDING',
          attempts: 0,
          deliverAfterMs,
          expiresAtMs: nowMs + 12 * 60 * 60 * 1000,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });
      });
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: enriched.title,
        body: enriched.body,
        status: 'DEFERRED',
        fcmMessageIds: [],
        failureReasons: [`Deferred until quiet hours end (${deliverAfterMs})`],
        tokenCount: 0,
      });
      return 'DEFERRED';
    }

    await writeInboxItem(uid, enriched, options, eventId);

    if (gate === 'SUPPRESS') {
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: enriched.title,
        body: enriched.body,
        status: 'SUPPRESSED',
        fcmMessageIds: [],
        failureReasons: ['Suppressed by user notification preferences'],
        tokenCount: 0,
      });
      return 'SUPPRESSED';
    }

    const silent = gate === 'ALLOW_SILENT';
    const tokens = await getActiveTokensForUser(uid);

    // Lock-screen / shade: never leak chat/safety/support detail. Prefer prefs HIDDEN for all.
    let pushTitle = enriched.title;
    let pushBody = enriched.body;
    try {
      const prefs = await getNotificationPreferences(uid);
      if (prefs.lockScreenPreview === 'HIDDEN' || isPrivacySensitiveEvent(options.eventType)) {
        const safe = privacySafePreview(options.eventType);
        pushTitle = safe.title;
        pushBody = safe.body;
      }
    } catch {
      if (isPrivacySensitiveEvent(options.eventType)) {
        const safe = privacySafePreview(options.eventType);
        pushTitle = safe.title;
        pushBody = safe.body;
      }
    }

    if (isEmulatorMode()) {
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: enriched.title,
        body: enriched.body,
        status: 'EMULATOR_SKIP',
        fcmMessageIds: [],
        failureReasons: ['FCM not available in emulator environment — inbox written'],
        tokenCount: tokens.length,
      });
      console.log(
        `[NotificationService] EMULATOR_SKIP — ${options.eventType} to ${uid} (${tokens.length} tokens, inbox ok)`
      );
      return 'EMULATOR_SKIP';
    }

    if (tokens.length === 0) {
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: enriched.title,
        body: enriched.body,
        status: 'NO_TOKENS',
        fcmMessageIds: [],
        failureReasons: ['No active device tokens — inbox only'],
        tokenCount: 0,
      });
      return 'NO_TOKENS';
    }

    const message: admin.messaging.MulticastMessage = {
      tokens,
      notification: silent
        ? undefined
        : {
            title: pushTitle,
            body: pushBody,
          },
      data: {
        ...enriched.data,
        title: enriched.title,
        body: enriched.body,
        silent: silent ? '1' : '0',
      },
      android: {
        priority: silent ? 'normal' : 'high',
        notification: silent
          ? undefined
          : {
              channelId,
              priority: options.eventType === 'TRIP_REQUESTED' || options.eventType.startsWith('SAFETY_') ? 'max' : 'high',
              defaultSound: true,
              visibility: 'private',
            },
      },
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    const successIds: string[] = [];
    const failureReasons: string[] = [];
    const invalidTokens: string[] = [];

    response.responses.forEach((r, i) => {
      if (r.success && r.messageId) {
        successIds.push(r.messageId);
      } else {
        const errCode = r.error?.code ?? 'unknown';
        failureReasons.push(`token[${i}]: ${errCode}`);
        if (
          errCode === 'messaging/registration-token-not-registered' ||
          errCode === 'messaging/invalid-registration-token'
        ) {
          invalidTokens.push(tokens[i]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      Promise.all(invalidTokens.map((t) => deactivateToken(uid, t))).catch(() => {});
    }

    const status: NotificationStatus =
      successIds.length === tokens.length
        ? 'SENT'
        : successIds.length > 0
        ? 'PARTIAL'
        : 'FAILED';

    await writeNotificationLog(logId, {
      eventType: options.eventType,
      tripId: options.tripId,
      recipientUid: uid,
      recipientRole,
      title: enriched.title,
      body: enriched.body,
      status,
      fcmMessageIds: successIds,
      failureReasons,
      tokenCount: tokens.length,
    });
    return status;
  } catch (err: any) {
    console.error(`[NotificationService] Unexpected error for ${options.eventType} → ${uid}:`, err.message);
    try {
      await db.collection('notificationLogs').doc(logId).set({
        logId,
        eventType: options.eventType,
        tripId: options.tripId ?? null,
        recipientUid: uid,
        recipientRole,
        title: payload.title,
        body: payload.body,
        status: 'FAILED',
        fcmMessageIds: [],
        failureReasons: [err.message ?? 'Unknown error'],
        tokenCount: 0,
        createdAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch { /* swallow */ }
    return 'FAILED';
  }
}

// ─── Trip lifecycle notification helpers ─────────────────────────────────────

export const TRIP_REQUEST_NOTIFY_RADIUS_KM = 25;
export const TRIP_REQUEST_NOTIFY_MAX_DRIVERS = 25;

const CATEGORY_LABELS: Record<string, string> = {
  standard: 'Standard',
  faster: 'Faster',
  female_only: 'Female Only',
  xl: 'XL',
  van: 'Van',
  premium: 'Premium',
};

/** Driver-facing trip request text. Never includes pickup or drop-off addresses. */
export function tripRequestBody(rideCategory: string | null | undefined, distanceKm: number): string {
  const label = CATEGORY_LABELS[String(rideCategory || '').toLowerCase()] ?? 'trip';
  const subject = label === 'trip' ? 'New trip request' : `New ${label} request`;
  if (!Number.isFinite(distanceKm)) return `${subject} nearby`;
  return `${subject} about ${Math.max(1, Math.round(distanceKm))} km away`;
}

/** Inflight fire-and-forget notification work — drain in Jest afterAll for clean exit. */
const pendingNotificationWork = new Set<Promise<unknown>>();

function trackNotificationWork<T>(work: Promise<T>): Promise<T> {
  pendingNotificationWork.add(work);
  void work.finally(() => pendingNotificationWork.delete(work));
  return work;
}

/** Await outstanding notification side-effects (used by tests; safe in production). */
export async function drainPendingNotifications(): Promise<void> {
  // Loop in case a drained task schedules more work.
  for (let i = 0; i < 10 && pendingNotificationWork.size > 0; i += 1) {
    await Promise.allSettled([...pendingNotificationWork]);
  }
}

export async function notifyTripRequested(
  tripId: string,
  passengerUid: string,
  pickupAddress: string,
  options?: {
    rideCategory?: string | null;
    pickupLatitude?: number | null;
    pickupLongitude?: number | null;
  }
): Promise<void> {
  // Best effort, fire-and-forget. Only drivers who could actually accept are
  // notified, and the message never carries the pickup address.
  void pickupAddress;
  return trackNotificationWork(
    (async () => {
      try {
        const { isCategoryEligible } = await import('./dispatchEligibility');
        const {
          checkEliteDriverOnlineEligibility,
          forceOfflineIfIneligible,
        } = await import('./driverOnlineEligibility');
        const driversSnap = await db
          .collection('users')
          .where('role', '==', 'DRIVER')
          .where('isOnline', '==', true)
          .where('verificationStatus', '==', 'APPROVED')
          .get();

        // Offer FCM must use the same GPS basis as getMatchedOffers: prefer fresh
        // matchingLocation (pilot hub) when present, else real lastKnownLocation.
        // Nearby passenger maps still use lastKnownLocation only — do not change that.
        const { resolveMatchingGps } = await import('./driverPortalService');
        type DriverCandidate = { uid: string; distanceKm: number; data: FirebaseFirestore.DocumentData };
        const allCandidates: DriverCandidate[] = driversSnap.docs.map((doc) => {
          const data = doc.data() || {};
          const gps = resolveMatchingGps(
            data.lastKnownLocation as
              | { latitude?: number; longitude?: number; updatedAt?: number }
              | undefined,
            data.matchingLocation as
              | { latitude?: number; longitude?: number; updatedAt?: number }
              | undefined
          );
          const plat = Number(options?.pickupLatitude);
          const plng = Number(options?.pickupLongitude);
          const dlat = gps.ok ? gps.latitude : Number.NaN;
          const dlng = gps.ok ? gps.longitude : Number.NaN;
          let distanceKm = Number.POSITIVE_INFINITY;
          if (
            Number.isFinite(plat) &&
            Number.isFinite(plng) &&
            Number.isFinite(dlat) &&
            Number.isFinite(dlng)
          ) {
            // Inline haversine — keep notify path free of hard circular imports at module load.
            const toRad = (deg: number) => (deg * Math.PI) / 180;
            const R = 6371;
            const dLat = toRad(dlat - plat);
            const dLon = toRad(dlng - plng);
            const a =
              Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(plat)) * Math.cos(toRad(dlat)) * Math.sin(dLon / 2) ** 2;
            distanceKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          }
          return { uid: doc.id, distanceKm, data };
        });

        const pickupKnown =
          Number.isFinite(Number(options?.pickupLatitude)) && Number.isFinite(Number(options?.pickupLongitude));
        const nearby = allCandidates
          .filter((c) => isCategoryEligible(c.data, options?.rideCategory))
          .filter((c) => !pickupKnown || c.distanceKm <= TRIP_REQUEST_NOTIFY_RADIUS_KM)
          .sort((a, b) => a.distanceKm - b.distanceKm);

        // Full eligibility (account standing + Identity Shield PENDING + docs/disc).
        // evaluateEliteDriverEligibility alone previously missed open Identity Shield challenges,
        // so restricted/PENDING drivers still received "New Trip Request" pushes.
        const candidates: DriverCandidate[] = [];
        for (const c of nearby) {
          if (candidates.length >= TRIP_REQUEST_NOTIFY_MAX_DRIVERS) break;
          const standing = String(c.data.accountStatus || c.data.status || 'ACTIVE').toUpperCase();
          if (['SUSPENDED', 'RESTRICTED', 'DISABLED', 'UNDER_REVIEW'].includes(standing)) {
            await forceOfflineIfIneligible(
              c.uid,
              {
                eligible: false,
                reasons: [
                  {
                    requirement: 'ACCOUNT',
                    code: `ACCOUNT_${standing}`,
                    status: standing,
                    message: 'Account standing blocks new ride requests.',
                  },
                ],
                checkedAt: Date.now(),
              },
              c.data
            );
            continue;
          }
          const eligibility = await checkEliteDriverOnlineEligibility(c.uid, c.data);
          if (!eligibility.eligible) {
            await forceOfflineIfIneligible(c.uid, eligibility, c.data);
            continue;
          }
          candidates.push(c);
        }

        const isFaster = (options?.rideCategory || '').toLowerCase() === 'faster';
        const bodyFor = (c: DriverCandidate) => tripRequestBody(options?.rideCategory, c.distanceKm);
        const offerExpiresAt = Date.now() + 90_000;

        // Always per-driver send (emulator path writes inbox + EMULATOR_SKIP; never claims device delivery).
        const send = (c: DriverCandidate) =>
          sendNotificationToUser(
            c.uid,
            'DRIVER',
            {
              title: 'New Trip Request',
              body: bodyFor(c),
              data: { screen: 'DriverHome', tripId },
            },
            {
              tripId,
              eventType: 'TRIP_REQUESTED',
              idempotencyKey: `TRIP_REQUESTED-${tripId}-${c.uid}`,
              offerExpiresAt,
            }
          );
        if (isFaster) {
          for (const c of candidates) await send(c);
        } else {
          await Promise.all(candidates.map(send));
        }

        // Audit summary for the fan-out (not a device push). tokenCount = drivers notified.
        // Idempotency key TRIP_REQUESTED-{tripId}-broadcast is what eligibility tests assert.
        const broadcastKey = `TRIP_REQUESTED-${tripId}-broadcast`;
        const broadcastLogId = crypto.createHash('sha256').update(broadcastKey).digest('hex').slice(0, 20);
        const summaryBody =
          candidates.length === 0
            ? 'No eligible drivers notified'
            : tripRequestBody(options?.rideCategory, candidates[0]?.distanceKm);
        await writeNotificationLog(broadcastLogId, {
          eventType: 'TRIP_REQUESTED',
          tripId,
          recipientUid: 'BROADCAST',
          recipientRole: 'DRIVER',
          title: 'New Trip Request',
          body: summaryBody,
          status: isEmulatorMode() ? 'EMULATOR_SKIP' : candidates.length > 0 ? 'SENT' : 'NO_TOKENS',
          fcmMessageIds: [],
          failureReasons:
            candidates.length === 0
              ? ['No category/radius/eligibility-qualified online drivers']
              : isEmulatorMode()
                ? ['FCM not available in emulator environment — per-driver inbox written']
                : [],
          tokenCount: candidates.length,
        });
        await db.collection('trips').doc(tripId).set(
          {
            notifiedDriverUids: candidates.map((c) => c.uid),
            notifiedAt: Date.now(),
            offerExpiresAt,
            updatedAt: Date.now(),
          },
          { merge: true }
        );
      } catch (err: any) {
        console.warn('[NotificationService] notifyTripRequested error:', err.message);
      }
    })()
  );
}

export async function notifyTripSubmitted(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Ride request submitted',
      body: 'We received your request. Looking for a nearby Elite Go driver.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_SUBMITTED',
      idempotencyKey: `TRIP_SUBMITTED-${tripId}`,
    }
  );
}

export async function notifyFindingDriver(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Finding a driver',
      body: 'Matching you with an available Elite Go driver near your pickup.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'FINDING_DRIVER',
      idempotencyKey: `FINDING_DRIVER-${tripId}`,
    }
  );
}

export async function notifyTripAccepted(
  tripId: string,
  passengerUid: string,
  driverDisplayName?: string | null,
  options?: { scheduledReservation?: boolean }
): Promise<void> {
  const name = (driverDisplayName || '').trim();
  const body = options?.scheduledReservation
    ? name
      ? `Your scheduled ride has been accepted by ${name}. Driver and vehicle details are now available.`
      : 'Your scheduled ride has been accepted. Driver and vehicle details are now available.'
    : name
      ? `Your ride has been accepted. Your driver is ${name}. View driver details.`
      : 'Your ride has been accepted. Your driver is on the way. View driver details.';
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Driver accepted',
      body,
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_ACCEPTED',
      idempotencyKey: `TRIP_ACCEPTED-${tripId}`,
    }
  );
}

export async function notifyDriverArrived(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Driver arrived',
      body: 'Your driver has arrived. Please meet them at your pickup point and share your PIN.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'DRIVER_ARRIVED',
      idempotencyKey: `DRIVER_ARRIVED-${tripId}`,
    }
  );
}

export async function notifyDriverArrivalUnverified(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Driver reports arrival',
      body: 'Your driver says they are at pickup, but we could not confirm their location. Check the vehicle and plate before you get in.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'DRIVER_ARRIVAL_UNVERIFIED',
      idempotencyKey: `DRIVER_ARRIVAL_UNVERIFIED-${tripId}`,
    }
  );
}

export async function notifyDriverWaiting(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Driver is waiting',
      body: 'Your driver is waiting at pickup. Please come outside when ready.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'DRIVER_WAITING',
      idempotencyKey: `DRIVER_WAITING-${tripId}`,
    }
  );
}

export async function notifyTripStarted(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: '🚀 Trip Started',
      body: 'Your ride is underway. Sit back and enjoy.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_STARTED',
      idempotencyKey: `TRIP_STARTED-${tripId}`,
    }
  );
}

export async function notifyTripCompleted(
  tripId: string,
  passengerUid: string,
  finalFare: number,
  driverUid?: string | null
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Trip completed',
      body: `Your trip is complete. Fare: R${finalFare.toFixed(2)}. Your receipt is ready.`,
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_COMPLETED',
      idempotencyKey: `TRIP_COMPLETED-${tripId}`,
    }
  );
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Receipt ready',
      body: 'Open Elite Go to view your trip receipt.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'RECEIPT_READY',
      idempotencyKey: `RECEIPT_READY-${tripId}`,
    }
  );
  // Rating request only when the trip is actually rateable (COMPLETED path).
  await notifyRatingRequested(tripId, passengerUid, 'PASSENGER');
  if (driverUid) {
    await notifyRatingRequested(tripId, driverUid, 'DRIVER');
  }
}

export async function notifyTripCancelled(
  tripId: string,
  cancelledBy: 'PASSENGER' | 'DRIVER',
  passengerUid: string,
  driverUid: string | null
): Promise<void> {
  if (cancelledBy === 'DRIVER' && passengerUid) {
    await sendNotificationToUser(
      passengerUid,
      'PASSENGER',
      {
        title: '❌ Trip Cancelled',
        body: 'Your driver has cancelled the trip. Please book a new ride.',
        data: { screen: 'PassengerHome', tripId },
      },
      {
        tripId,
        eventType: 'TRIP_CANCELLED_BY_DRIVER',
        idempotencyKey: `TRIP_CANCELLED_BY_DRIVER-${tripId}`,
      }
    );
  } else if (cancelledBy === 'PASSENGER' && driverUid) {
    await sendNotificationToUser(
      driverUid,
      'DRIVER',
      {
        title: '❌ Trip Cancelled',
        body: 'The passenger has cancelled the trip.',
        data: { screen: 'DriverHome', tripId },
      },
      {
        tripId,
        eventType: 'TRIP_CANCELLED_BY_PASSENGER',
        idempotencyKey: `TRIP_CANCELLED_BY_PASSENGER-${tripId}`,
      }
    );
  }
}

export async function notifyDriverApproaching(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Driver approaching',
      body: 'Your driver is nearby. Please be ready at the pickup point.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'DRIVER_APPROACHING',
      idempotencyKey: `DRIVER_APPROACHING-${tripId}`,
    }
  );
}

export async function notifyTripOfferExpired(
  tripId: string,
  driverUid: string
): Promise<void> {
  await sendNotificationToUser(
    driverUid,
    'DRIVER',
    {
      title: 'Request expired',
      body: 'That trip request is no longer available.',
      data: { screen: 'DriverHome', tripId, stopRideAlert: '1' },
    },
    {
      tripId,
      eventType: 'TRIP_OFFER_EXPIRED',
      idempotencyKey: `TRIP_OFFER_EXPIRED-${tripId}-${driverUid}`,
    }
  );
}

export async function notifyTripRequestClosedForDriver(
  tripId: string,
  driverUid: string,
  reason: 'accepted' | 'cancelled' | 'expired' = 'accepted'
): Promise<void> {
  const bodyByReason: Record<'accepted' | 'cancelled' | 'expired', string> = {
    accepted: 'This request is no longer available.',
    cancelled: 'This request was cancelled.',
    expired: 'This request expired.',
  };
  await sendNotificationToUser(
    driverUid,
    'DRIVER',
    {
      title: 'Request closed',
      body: bodyByReason[reason],
      data: { screen: 'DriverHome', tripId, stopRideAlert: '1' },
    },
    {
      tripId,
      eventType: 'TRIP_REQUEST_CANCELLED',
      idempotencyKey: `TRIP_REQUEST_CANCELLED-${tripId}-${driverUid}-${reason}`,
    }
  );
}

export async function notifyScheduledRideReminder(
  tripId: string,
  passengerUid: string,
  whenLabel: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Upcoming scheduled ride',
      body: `Reminder: your scheduled ride is ${whenLabel}.`,
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'SCHEDULED_RIDE_REMINDER',
      idempotencyKey: `SCHEDULED_RIDE_REMINDER-${tripId}`,
    }
  );
}

/** Passenger confirm at Schedule create — no FINDING_DRIVER / TRIP_REQUESTED until activation. */
export async function notifyScheduledBookingConfirmed(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Scheduled ride booked',
      body: 'Your scheduled ride is reserved. We will remind you before pickup and match a driver when it is time.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_SUBMITTED',
      idempotencyKey: `SCHEDULED_BOOKING_CONFIRMED-${tripId}`,
    }
  );
}

export async function notifyChatMessage(
  recipientUid: string,
  recipientRole: string,
  conversationId: string,
  messageId: string
): Promise<void> {
  await sendNotificationToUser(
    recipientUid,
    recipientRole,
    {
      title: 'New message',
      body: 'You have a new message about your booking.',
      data: { screen: 'TripChat', conversationId },
    },
    {
      subjectId: conversationId,
      eventType: 'CHAT_MESSAGE',
      idempotencyKey: `CHAT_MESSAGE-${conversationId}-${messageId}`,
    }
  );
}

export async function notifyTripChatMessage(
  recipientUid: string,
  recipientRole: string,
  tripId: string,
  messageId: string
): Promise<void> {
  const screen = recipientRole === 'DRIVER' ? 'DriverHome' : 'PassengerHome';
  await sendNotificationToUser(
    recipientUid,
    recipientRole,
    {
      title: 'New trip message',
      body: 'You have a new message about your ride. Open chat to reply.',
      data: { screen, tripId, openChat: '1' },
    },
    {
      tripId,
      eventType: 'CHAT_MESSAGE',
      idempotencyKey: `CHAT_MESSAGE-trip-${tripId}-${messageId}`,
    }
  );
}

export async function notifyNoDriverAvailable(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'No driver available',
      body: 'We could not find a driver nearby. Try again or adjust your pickup.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'NO_DRIVER_AVAILABLE',
      idempotencyKey: `NO_DRIVER_AVAILABLE-${tripId}`,
    }
  );
}

export async function notifyPaymentEvent(
  uid: string,
  role: string,
  kind: 'PAYMENT_SUCCESS' | 'PAYMENT_FAILED' | 'PAYMENT_REFUND' | 'EARNINGS_UPDATE',
  subjectId: string,
  body: string
): Promise<void> {
  const titles: Record<typeof kind, string> = {
    PAYMENT_SUCCESS: 'Payment successful',
    PAYMENT_FAILED: 'Payment failed',
    PAYMENT_REFUND: 'Refund update',
    EARNINGS_UPDATE: 'Earnings update',
  };
  await sendNotificationToUser(
    uid,
    role,
    { title: titles[kind], body, data: { screen: 'Wallet' } },
    { eventType: kind, subjectId, idempotencyKey: `${kind}-${uid}-${subjectId}` }
  );
}

export async function notifySafetySosToOps(
  incidentId: string,
  passengerUid: string,
  tripId?: string | null
): Promise<void> {
  // Notify the passenger (ack) + ops admins. No coordinates in push body.
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Safety alert recorded',
      body: 'Your SOS was recorded for Elite Go operations. If you are in danger call 10111 or 112.',
      data: { screen: 'Safety', incidentId },
    },
    {
      eventType: 'SAFETY_SOS',
      subjectId: incidentId,
      tripId: tripId || undefined,
      idempotencyKey: `SAFETY_SOS-passenger-${incidentId}`,
    }
  );

  try {
    const roles = ['SUPER_ADMIN', 'OPERATIONS_ADMIN', 'SAFETY_ADMIN'];
    const snaps = await Promise.all(
      roles.map(async (role) => ({ docs: await collectAll(db.collection('users').where('role', '==', role), { label: 'sos-ops-recipients', ceiling: 5000 }) }))
    );
    const uids = new Set<string>();
    snaps.forEach((s) => s.docs.forEach((d) => uids.add(d.id)));
    await Promise.all(
      [...uids].map((adminUid) =>
        sendNotificationToUser(
          adminUid,
          'ADMIN',
          {
            title: 'SOS incident',
            body: 'A passenger SOS was submitted. Open Safety Support to review.',
            data: { screen: 'AdminSafety', incidentId },
          },
          {
            eventType: 'SAFETY_OPS',
            subjectId: incidentId,
            tripId: tripId || undefined,
            idempotencyKey: `SAFETY_OPS-${incidentId}-${adminUid}`,
          }
        )
      )
    );
  } catch (err: any) {
    console.warn('[NotificationService] notifySafetySosToOps admin fan-out:', err.message);
  }
}

export async function notifySafetyUpdate(
  passengerUid: string,
  incidentId: string,
  statusLabel: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: 'Safety incident update',
      body: `Your safety incident status is now ${statusLabel}.`,
      data: { screen: 'Safety', incidentId },
    },
    {
      eventType: 'SAFETY_UPDATE',
      subjectId: incidentId,
      idempotencyKey: `SAFETY_UPDATE-${incidentId}-${statusLabel}`,
    }
  );
}

export async function notifyAccountEvent(
  uid: string,
  role: string,
  kind: 'ACCOUNT_VERIFICATION' | 'DOCUMENT_EXPIRY' | 'SUBSCRIPTION_REMINDER' | 'INSPECTION_UPDATE',
  subjectId: string,
  title: string,
  body: string
): Promise<void> {
  await sendNotificationToUser(
    uid,
    role,
    { title, body, data: { screen: 'Account' } },
    { eventType: kind, subjectId, idempotencyKey: `${kind}-${uid}-${subjectId}` }
  );
}

/** After COMPLETED — rating CTA is available within the real rating window. */
export async function notifyRatingRequested(
  tripId: string,
  recipientUid: string,
  recipientRole: 'PASSENGER' | 'DRIVER'
): Promise<void> {
  if (!recipientUid) return;
  const screen = recipientRole === 'DRIVER' ? 'DriverRatePassenger' : 'PassengerRateTrip';
  await sendNotificationToUser(
    recipientUid,
    recipientRole,
    {
      title: 'Rate your trip',
      body:
        recipientRole === 'DRIVER'
          ? 'Your trip is complete. You can rate the passenger in Elite Go.'
          : 'Your trip is complete. You can rate your driver in Elite Go.',
      data: { screen, tripId },
    },
    {
      tripId,
      eventType: 'RATING_REQUESTED',
      idempotencyKey: `RATING_REQUESTED-${tripId}-${recipientRole}`,
    }
  );
}

/** Counterpart was rated — never include free-text comments in push. */
export async function notifyRatingReceived(
  tripId: string,
  recipientUid: string,
  recipientRole: 'PASSENGER' | 'DRIVER'
): Promise<void> {
  if (!recipientUid) return;
  await sendNotificationToUser(
    recipientUid,
    recipientRole,
    {
      title: 'New trip rating',
      body: 'You received a rating for a recent Elite Go trip.',
      data: { screen: recipientRole === 'DRIVER' ? 'DriverHome' : 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'RATING_RECEIVED',
      idempotencyKey: `RATING_RECEIVED-${tripId}-${recipientRole}`,
    }
  );
}

export async function notifySupportCaseEvent(input: {
  caseId: string;
  recipientUid: string;
  recipientRole: 'PASSENGER' | 'DRIVER';
  category?: string | null;
  status: string;
  kind: 'CREATED' | 'UPDATED' | 'RESOLVED';
}): Promise<void> {
  if (!input.recipientUid) return;
  const cat = String(input.category || '').toUpperCase();
  const isLost = cat === 'LOST_ITEM';
  const isSafety =
    cat.startsWith('SAFETY') ||
    [
      'PERSONAL_SAFETY',
      'HARASSMENT',
      'PHYSICAL_INCIDENT',
      'DANGEROUS_DRIVING',
      'VEHICLE_DRIVER_CONCERN',
      'ROUTE_TRIP_SAFETY',
      'THEFT_PROPERTY',
      'EMERGENCY',
      'OTHER_SAFETY',
    ].includes(cat);

  let eventType: NotificationEventType = 'SUPPORT_CASE_UPDATED';
  if (input.kind === 'CREATED') {
    eventType = isSafety ? 'SAFETY_REPORT_RECEIVED' : 'SUPPORT_CASE_CREATED';
  } else if (input.kind === 'RESOLVED') {
    eventType = isSafety ? 'SAFETY_REPORT_RESOLVED' : isLost ? 'LOST_ITEM_CASE_UPDATED' : 'SUPPORT_CASE_RESOLVED';
  } else if (isLost) {
    eventType = 'LOST_ITEM_CASE_UPDATED';
  } else if (isSafety) {
    eventType = 'SAFETY_REPORT_UPDATED';
  }

  const titles: Record<string, string> = {
    SUPPORT_CASE_CREATED: 'Support case received',
    SUPPORT_CASE_UPDATED: 'Support case update',
    SUPPORT_CASE_RESOLVED: 'Support case resolved',
    LOST_ITEM_CASE_UPDATED: 'Lost item case update',
    SAFETY_REPORT_RECEIVED: 'Safety report received',
    SAFETY_REPORT_UPDATED: 'Safety report update',
    SAFETY_REPORT_RESOLVED: 'Safety report resolved',
  };
  const bodies: Record<string, string> = {
    SUPPORT_CASE_CREATED: 'Your support case was recorded. Elite Go operations will review it.',
    SUPPORT_CASE_UPDATED: 'Your support case has an update. Open Elite Go for status.',
    SUPPORT_CASE_RESOLVED: 'Your support case was marked resolved.',
    LOST_ITEM_CASE_UPDATED: 'Your lost-item case has an update. Recovery is not guaranteed.',
    SAFETY_REPORT_RECEIVED:
      'Your safety report was recorded for Elite Go operations. Elite Go does not contact emergency services.',
    SAFETY_REPORT_UPDATED: 'Your safety report has an update. Open Elite Go for status.',
    SAFETY_REPORT_RESOLVED: 'Your safety report was marked resolved.',
  };

  await sendNotificationToUser(
    input.recipientUid,
    input.recipientRole,
    {
      title: titles[eventType] || 'Support update',
      body: bodies[eventType] || 'Your support case has an update.',
      data: {
        screen: isSafety ? 'Safety' : 'Support',
        caseId: input.caseId,
        status: input.status,
      },
    },
    {
      eventType,
      subjectId: input.caseId,
      idempotencyKey: `${eventType}-${input.caseId}-${input.status}-${input.kind}`,
    }
  );
}

export async function notifyChatAccessChanged(
  tripId: string,
  recipientUid: string,
  recipientRole: 'PASSENGER' | 'DRIVER',
  access: 'READ_ONLY' | 'CLOSED'
): Promise<void> {
  if (!recipientUid) return;
  await sendNotificationToUser(
    recipientUid,
    recipientRole,
    {
      title: access === 'CLOSED' ? 'Trip chat closed' : 'Trip chat is read-only',
      body:
        access === 'CLOSED'
          ? 'Messaging for this trip is no longer available.'
          : 'You can still read messages for a limited time. Sending is closed.',
      data: { screen: recipientRole === 'DRIVER' ? 'DriverHome' : 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'CHAT_ACCESS_CHANGED',
      idempotencyKey: `CHAT_ACCESS_CHANGED-${tripId}-${access}-${recipientRole}`,
    }
  );
}

// ─── Device token management ──────────────────────────────────────────────────

export async function registerDeviceToken(
  uid: string,
  token: string,
  platform: 'ANDROID' | 'IOS' | 'WEB' | 'UNKNOWN',
  replacedToken?: string | null
): Promise<void> {
  if (!token || token.length < 10) throw new Error('Invalid FCM token.');
  if (replacedToken && replacedToken !== token) {
    await deregisterDeviceToken(uid, replacedToken);
  }
  const tokenHash = hashToken(token);
  const ref = db.collection('users').doc(uid).collection('deviceTokens').doc(tokenHash);

  await ref.set(
    {
      tokenHash,
      platform,
      isActive: true,
      updatedAt: FieldValue.serverTimestamp(),
      // token stored separately — not logged, not exposed to admin dashboard
    },
    { merge: true }
  );

  // Store token in a separate secured field (never returned in list queries to admin)
  await ref.update({ token });

  // Ensure createdAt only set on first write
  const snap = await ref.get();
  if (!snap.data()?.createdAt) {
    await ref.update({ createdAt: FieldValue.serverTimestamp() });
  }
}

export async function deregisterDeviceToken(uid: string, token: string): Promise<void> {
  if (!token) return;
  const tokenHash = hashToken(token);
  await db
    .collection('users')
    .doc(uid)
    .collection('deviceTokens')
    .doc(tokenHash)
    .set(
      { isActive: false, deactivatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
}

/**
 * Enqueue a non-critical notification for later delivery when a driver is currently
 * driving or on an active trip (prevents distraction while preserving idempotency).
 */
/** Returns true when a driver is currently on an active trip OR moving at driving speed. */
export async function isDriverActivelyDriving(
  uid: string,
  userData?: Record<string, any> | null,
  nowMs = Date.now()
): Promise<boolean> {
  const { ACTIVE_DRIVER_STATUSES } = await import('./tripLifecycle');
  const { isDrivingNow } = await import('./pickupHoursPolicy');
  const u = userData ?? (await db.collection('users').doc(uid).get()).data() ?? {};
  if (isDrivingNow(u.lastKnownLocation, nowMs)) return true;
  const activeTripSnap = await db
    .collection('trips')
    .where('driverUid', '==', uid)
    .where('status', 'in', ACTIVE_DRIVER_STATUSES)
    .limit(1)
    .get();
  return !activeTripSnap.empty;
}

export async function deferNotificationForDriving(params: {
  uid: string;
  recipientRole: string;
  payload: NotificationPayload;
  options: SendToUserOptions;
  deliverAfterMs?: number;
  reason?: string;
}): Promise<'DEFERRED'> {
  const nowMs = params.options.nowMs ?? Date.now();
  const idempotencyKey =
    params.options.idempotencyKey ??
    `${params.options.eventType}-${params.uid}-${params.options.tripId ?? params.options.subjectId ?? 'nosubject'}`;
  const logId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20);
  const deliverAfterMs = Math.max(nowMs + 60_000, params.deliverAfterMs ?? nowMs + 15 * 60 * 1000);
  const deferRef = db.collection('deferredNotifications').doc(logId);

  const created = await db.runTransaction(async (tx) => {
    const snap = await tx.get(deferRef);
    if (snap.exists) return false;
    tx.create(deferRef, {
      deferId: logId,
      uid: params.uid,
      recipientRole: params.recipientRole,
      payload: params.payload,
      options: {
        tripId: params.options.tripId ?? null,
        eventType: params.options.eventType,
        idempotencyKey,
        subjectId: params.options.subjectId ?? null,
        skipInbox: params.options.skipInbox === true,
      },
      reason: params.reason ?? 'ACTIVE_DRIVING',
      status: 'PENDING',
      attempts: 0,
      deliverAfterMs,
      expiresAtMs: nowMs + 12 * 60 * 60 * 1000,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    return true;
  });

  if (created) {
    await writeNotificationLog(logId, {
      eventType: params.options.eventType,
      tripId: params.options.tripId,
      recipientUid: params.uid,
      recipientRole: params.recipientRole,
      title: params.payload.title,
      body: params.payload.body,
      status: 'DEFERRED',
      fcmMessageIds: [],
      failureReasons: [`Deferred (${params.reason ?? 'ACTIVE_DRIVING'})`],
      tokenCount: 0,
    });
  }
  return 'DEFERRED';
}

export async function processDeferredNotificationsTick(nowMs = Date.now()): Promise<{
  checked: number;
  delivered: number;
  reDeferred: number;
  expired: number;
}> {
  const summary = { checked: 0, delivered: 0, reDeferred: 0, expired: 0 };
  const snap = await db
    .collection('deferredNotifications')
    .where('status', '==', 'PENDING')
    .where('deliverAfterMs', '<=', nowMs)
    .orderBy('deliverAfterMs', 'asc')
    .limit(100)
    .get()
    .catch(async () =>
      db.collection('deferredNotifications').where('status', '==', 'PENDING').limit(100).get()
    );

  const { ACTIVE_DRIVER_STATUSES } = await import('./tripLifecycle');
  const { isDrivingNow } = await import('./pickupHoursPolicy');

  for (const doc of snap.docs) {
    const preview = doc.data() ?? {};
    if (Number(preview.deliverAfterMs ?? 0) > nowMs) continue;
    summary.checked += 1;

    const claimed = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      if (!fresh.exists) return null;
      const d = fresh.data()!;
      if (d.status !== 'PENDING' || Number(d.deliverAfterMs ?? 0) > nowMs) return null;
      tx.update(doc.ref, { status: 'PROCESSING', processingStartedAtMs: nowMs });
      return d;
    });
    if (!claimed) continue;

    if (Number(claimed.expiresAtMs ?? 0) > 0 && nowMs > Number(claimed.expiresAtMs)) {
      await doc.ref.set({ status: 'EXPIRED', updatedAtMs: nowMs }, { merge: true });
      summary.expired += 1;
      continue;
    }

    const uid = String(claimed.uid);
    const recipientRole = String(claimed.recipientRole ?? 'PASSENGER');
    const eventType = String(claimed.options?.eventType ?? 'BROADCAST_ANNOUNCEMENT') as NotificationEventType;
    const attempts = Number(claimed.attempts ?? 0) + 1;

    // For drivers, verify they are neither actively driving nor on an active trip before flushing.
    if (recipientRole === 'DRIVER') {
      const [userSnap, activeTripSnap] = await Promise.all([
        db.collection('users').doc(uid).get(),
        db.collection('trips').where('driverUid', '==', uid).where('status', 'in', ACTIVE_DRIVER_STATUSES).limit(1).get(),
      ]);
      const user = userSnap.data() ?? {};
      const driving = !activeTripSnap.empty || isDrivingNow(user.lastKnownLocation, nowMs);
      if (driving) {
        if (attempts >= 12) {
          await doc.ref.set({ status: 'EXPIRED', reason: 'DRIVING_EXPIRED', updatedAtMs: nowMs }, { merge: true });
          summary.expired += 1;
        } else {
          await doc.ref.set(
            { status: 'PENDING', attempts, deliverAfterMs: nowMs + 15 * 60 * 1000, updatedAtMs: nowMs },
            { merge: true }
          );
          summary.reDeferred += 1;
        }
        continue;
      }
    }

    const gate = await evaluateNotificationGate(uid, eventType, nowMs);
    if (gate === 'DEFER') {
      const prefs = await getNotificationPreferences(uid);
      const nextMs = nextQuietHoursEndMs(prefs, nowMs);
      if (attempts >= 12) {
        await doc.ref.set({ status: 'EXPIRED', reason: 'QUIET_HOURS_EXPIRED', updatedAtMs: nowMs }, { merge: true });
        summary.expired += 1;
      } else {
        await doc.ref.set({ status: 'PENDING', attempts, deliverAfterMs: nextMs, updatedAtMs: nowMs }, { merge: true });
        summary.reDeferred += 1;
      }
      continue;
    }

    const sendStatus = await sendNotificationToUser(
      uid,
      recipientRole,
      claimed.payload as NotificationPayload,
      {
        tripId: claimed.options?.tripId ?? undefined,
        eventType,
        idempotencyKey: claimed.options?.idempotencyKey ?? undefined,
        subjectId: claimed.options?.subjectId ?? undefined,
        skipInbox: claimed.options?.skipInbox === true,
        nowMs,
      }
    );
    await doc.ref.set(
      { status: 'DELIVERED', pushStatus: sendStatus, deliveredAtMs: nowMs, updatedAtMs: nowMs },
      { merge: true }
    );
    summary.delivered += 1;
  }

  return summary;
}
