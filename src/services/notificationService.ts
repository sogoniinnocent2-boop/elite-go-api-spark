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
import { FieldValue } from 'firebase-admin/firestore';
import crypto from 'crypto';

// ─── Types ────────────────────────────────────────────────────────────────────

export type NotificationEventType =
  | 'TRIP_REQUESTED'
  | 'TRIP_ACCEPTED'
  | 'DRIVER_ARRIVED'
  | 'TRIP_STARTED'
  | 'TRIP_COMPLETED'
  | 'TRIP_CANCELLED_BY_DRIVER'
  | 'TRIP_CANCELLED_BY_PASSENGER'
  | 'TRIP_REQUEST_CANCELLED'
  | 'BROADCAST_ANNOUNCEMENT'
  | 'FOUNDER_REPLY';

export type NotificationStatus =
  | 'QUEUED'
  | 'SENT'
  | 'PARTIAL'
  | 'FAILED'
  | 'EMULATOR_SKIP'
  | 'NO_TOKENS';

export interface NotificationPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface SendToUserOptions {
  tripId?: string;
  eventType: NotificationEventType;
  idempotencyKey?: string;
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

/**
 * Sends a push notification to all active devices for a single user.
 * Never throws — failures are logged and swallowed so trip operations are not blocked.
 */
export async function sendNotificationToUser(
  uid: string,
  recipientRole: string,
  payload: NotificationPayload,
  options: SendToUserOptions
): Promise<NotificationStatus> {
  const idempotencyKey =
    options.idempotencyKey ??
    `${options.eventType}-${uid}-${options.tripId ?? 'no-trip'}-${Date.now()}`;
  const logId = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20);

  try {
    // Dedup check
    const existing = await db.collection('notificationLogs').doc(logId).get();
    if (existing.exists && existing.data()?.status === 'SENT') {
      return 'SENT'; // Already delivered — skip
    }

    const tokens = await getActiveTokensForUser(uid);

    if (isEmulatorMode()) {
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: payload.title,
        body: payload.body,
        status: 'EMULATOR_SKIP',
        fcmMessageIds: [],
        failureReasons: ['FCM not available in emulator environment'],
        tokenCount: tokens.length,
      });
      console.log(
        `[NotificationService] EMULATOR_SKIP — ${options.eventType} to ${uid} (${tokens.length} tokens)`
      );
      return 'EMULATOR_SKIP';
    }

    if (tokens.length === 0) {
      await writeNotificationLog(logId, {
        eventType: options.eventType,
        tripId: options.tripId,
        recipientUid: uid,
        recipientRole,
        title: payload.title,
        body: payload.body,
        status: 'NO_TOKENS',
        fcmMessageIds: [],
        failureReasons: ['No active device tokens registered for this user'],
        tokenCount: 0,
      });
      return 'NO_TOKENS';
    }

    const message: admin.messaging.MulticastMessage = {
      tokens,
      notification: {
        title: payload.title,
        body: payload.body,
      },
      data: {
        ...payload.data,
        eventType: options.eventType,
        tripId: options.tripId ?? '',
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'trip_updates',
          priority: 'max',
          defaultSound: true,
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

    // Clean up invalid tokens (best-effort, non-blocking)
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
      title: payload.title,
      body: payload.body,
      status,
      fcmMessageIds: successIds,
      failureReasons,
      tokenCount: tokens.length,
    });
    return status;
  } catch (err: any) {
    console.error(`[NotificationService] Unexpected error for ${options.eventType} → ${uid}:`, err.message);
    // Attempt to log the failure without re-throwing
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
        const { evaluateEliteDriverEligibility, loadDriverDiscs } = await import('./driverOnlineEligibility');
        const driversSnap = await db
          .collection('users')
          .where('role', '==', 'DRIVER')
          .where('isOnline', '==', true)
          .where('verificationStatus', '==', 'APPROVED')
          .get();

        type DriverCandidate = { uid: string; distanceKm: number; data: FirebaseFirestore.DocumentData };
        const allCandidates: DriverCandidate[] = driversSnap.docs.map((doc) => {
          const data = doc.data() || {};
          const loc = data.lastKnownLocation as
            | { latitude?: number; longitude?: number }
            | undefined;
          const plat = Number(options?.pickupLatitude);
          const plng = Number(options?.pickupLongitude);
          const dlat = Number(loc?.latitude);
          const dlng = Number(loc?.longitude);
          let distanceKm = Number.POSITIVE_INFINITY;
          if (
            Number.isFinite(plat) &&
            Number.isFinite(plng) &&
            Number.isFinite(dlat) &&
            Number.isFinite(dlng)
          ) {
            // Inline haversine — avoid circular import with driverPortalService.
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

        const nowMs = Date.now();
        const candidates: DriverCandidate[] = [];
        for (const c of nearby) {
          if (candidates.length >= TRIP_REQUEST_NOTIFY_MAX_DRIVERS) break;
          const discs = await loadDriverDiscs(c.uid);
          if (evaluateEliteDriverEligibility(c.data, discs, nowMs).eligible) candidates.push(c);
        }

        const isFaster = (options?.rideCategory || '').toLowerCase() === 'faster';
        const driverUids = candidates.map((c) => c.uid);
        const bodyFor = (c: DriverCandidate) => tripRequestBody(options?.rideCategory, c.distanceKm);

        if (isEmulatorMode()) {
          console.log(
            `[NotificationService] EMULATOR_SKIP — TRIP_REQUESTED to ${driverUids.length} eligible nearby drivers`
          );
          // Still log one representative entry
          const logId = crypto.createHash('sha256')
            .update(`TRIP_REQUESTED-${tripId}-broadcast`)
            .digest('hex')
            .slice(0, 20);
          await writeNotificationLog(logId, {
            eventType: 'TRIP_REQUESTED',
            tripId,
            recipientUid: 'BROADCAST_DRIVERS',
            recipientRole: 'DRIVER',
            title: 'New Trip Request',
            body: tripRequestBody(options?.rideCategory, candidates[0]?.distanceKm ?? Number.POSITIVE_INFINITY),
            status: 'EMULATOR_SKIP',
            fcmMessageIds: [],
            failureReasons: ['FCM not available in emulator environment'],
            tokenCount: driverUids.length,
          });
          return;
        }

        // Sequential for faster (closer first); parallel otherwise — same recipients either way.
        const send = (c: DriverCandidate) =>
          sendNotificationToUser(
            c.uid,
            'DRIVER',
            {
              title: '🚗 New Trip Request',
              body: bodyFor(c),
              data: { screen: 'DriverHome', tripId },
            },
            {
              tripId,
              eventType: 'TRIP_REQUESTED',
              idempotencyKey: `TRIP_REQUESTED-${tripId}-${c.uid}`,
            }
          );
        if (isFaster) {
          for (const c of candidates) await send(c);
        } else {
          await Promise.all(candidates.map(send));
        }
      } catch (err: any) {
        console.warn('[NotificationService] notifyTripRequested error:', err.message);
      }
    })()
  );
}

export async function notifyTripAccepted(
  tripId: string,
  passengerUid: string
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: '✅ Driver Assigned',
      body: 'Your driver has accepted the trip and is on the way.',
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
      title: '📍 Driver Arrived',
      body: 'Your driver is at the pickup location. Please confirm your PIN.',
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'DRIVER_ARRIVED',
      idempotencyKey: `DRIVER_ARRIVED-${tripId}`,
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
  finalFare: number
): Promise<void> {
  await sendNotificationToUser(
    passengerUid,
    'PASSENGER',
    {
      title: '🏁 Trip Completed',
      body: `Your trip is complete. Fare: R${finalFare.toFixed(2)}`,
      data: { screen: 'PassengerHome', tripId },
    },
    {
      tripId,
      eventType: 'TRIP_COMPLETED',
      idempotencyKey: `TRIP_COMPLETED-${tripId}`,
    }
  );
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

// ─── Device token management ──────────────────────────────────────────────────

export async function registerDeviceToken(
  uid: string,
  token: string,
  platform: 'ANDROID' | 'IOS' | 'WEB',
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
