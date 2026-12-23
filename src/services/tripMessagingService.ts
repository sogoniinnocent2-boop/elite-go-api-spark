/**
 * Ride Now trip chat — persisted under trips/{tripId}/messages with delivery + FCM notify.
 */
import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { collectAll } from './firestoreScan';

const ACTIVE = new Set(['ACCEPTED', 'ARRIVED', 'IN_PROGRESS']);
/** Hours after COMPLETED during which participants may read history (send blocked). */
export const POST_TRIP_CHAT_READ_ONLY_HOURS = 24;

export type TripChatAccess = 'SEND' | 'READ_ONLY' | 'CLOSED';

export function resolveTripChatAccess(
  statusRaw: string,
  completedAtMs: number | null | undefined,
  nowMs: number = Date.now(),
  windowHours: number = POST_TRIP_CHAT_READ_ONLY_HOURS
): TripChatAccess {
  const status = String(statusRaw || '').toUpperCase();
  if (ACTIVE.has(status)) return 'SEND';
  if (status === 'COMPLETED') {
    const completedAt =
      typeof completedAtMs === 'number' && completedAtMs > 0 ? completedAtMs : null;
    if (completedAt == null) return 'READ_ONLY';
    const windowMs = Math.max(1, windowHours) * 60 * 60 * 1000;
    return nowMs - completedAt <= windowMs ? 'READ_ONLY' : 'CLOSED';
  }
  return 'CLOSED';
}

async function loadTripOrThrow(tripId: string) {
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  return { ref: tripSnap.ref, data: tripSnap.data()! };
}

function assertParticipant(trip: Record<string, any>, uid: string) {
  const passengerUid = String(trip.passengerUid || '');
  const driverUid = String(trip.driverUid || '');
  if (!passengerUid || !driverUid) {
    throw Object.assign(new Error('Chat requires an assigned driver and passenger.'), { status: 400 });
  }
  if (uid !== passengerUid && uid !== driverUid) {
    throw Object.assign(new Error('Only trip participants can message.'), { status: 403 });
  }
  return { passengerUid, driverUid };
}

export async function postTripMessage(input: {
  tripId: string;
  senderUid: string;
  text: string;
}) {
  const text = String(input.text || '').trim();
  if (!text) throw Object.assign(new Error('Message cannot be empty.'), { status: 400 });
  if (text.length > 1000) {
    throw Object.assign(new Error('Message is too long (max 1000 characters).'), { status: 400 });
  }

  const { data: trip } = await loadTripOrThrow(input.tripId);
  const { passengerUid, driverUid } = assertParticipant(trip, input.senderUid);
  const access = resolveTripChatAccess(String(trip.status || ''), Number(trip.completedAt) || null);
  if (access === 'READ_ONLY') {
    throw Object.assign(
      new Error(
        'This trip is complete. Chat is read-only — use Support for lost items or payment questions.'
      ),
      { status: 400, code: 'CHAT_READ_ONLY' }
    );
  }
  if (access !== 'SEND') {
    throw Object.assign(new Error('Chat is only available on an active assigned trip.'), { status: 400 });
  }

  const recipientUid = input.senderUid === passengerUid ? driverUid : passengerUid;
  const msgRef = db.collection('trips').doc(input.tripId).collection('messages').doc();
  const now = Date.now();
  const record = {
    messageId: msgRef.id,
    senderUid: input.senderUid,
    recipientUid,
    text,
    timestamp: FieldValue.serverTimestamp(),
    createdAt: now,
    isRead: false,
    deliveryStatus: 'SENT',
    deliveredAt: null as number | null,
    readAt: null as number | null
  };
  await msgRef.set(record);

  // Best-effort delivered mark when write succeeds (recipient device marks READ).
  await msgRef.set({ deliveryStatus: 'DELIVERED', deliveredAt: Date.now() }, { merge: true });

  const recipientRole = recipientUid === driverUid ? 'DRIVER' : 'PASSENGER';
  try {
    const { notifyTripChatMessage } = await import('./notificationService');
    await notifyTripChatMessage(recipientUid, recipientRole, input.tripId, msgRef.id);
  } catch {
    // Non-fatal — message is persisted
  }

  return {
    messageId: msgRef.id,
    tripId: input.tripId,
    senderUid: input.senderUid,
    recipientUid,
    text,
    deliveryStatus: 'DELIVERED',
    createdAt: now,
    chatAccess: 'SEND' as TripChatAccess
  };
}

export async function markTripMessagesRead(input: {
  tripId: string;
  readerUid: string;
}) {
  const { data: trip } = await loadTripOrThrow(input.tripId);
  assertParticipant(trip, input.readerUid);
  const access = resolveTripChatAccess(String(trip.status || ''), Number(trip.completedAt) || null);
  if (access === 'CLOSED') {
    throw Object.assign(new Error('Chat history for this trip is no longer available.'), { status: 400 });
  }
  const unread = {
    docs: await collectAll(
      db
        .collection('trips')
        .doc(input.tripId)
        .collection('messages')
        .where('recipientUid', '==', input.readerUid)
        .where('isRead', '==', false),
      { label: 'unread-trip-messages', ceiling: 20000 }
    ),
  };
  if (unread.docs.length === 0) return { updated: 0 };
  const now = Date.now();
  for (let i = 0; i < unread.docs.length; i += 400) {
    const batch = db.batch();
    unread.docs.slice(i, i + 400).forEach((doc) => {
      batch.update(doc.ref, {
        isRead: true,
        deliveryStatus: 'READ',
        readAt: now
      });
    });
    await batch.commit();
  }
  return { updated: unread.docs.length };
}

export async function reportTripMessage(input: {
  tripId: string;
  messageId: string;
  reporterUid: string;
  reason?: string;
}) {
  const { data: trip } = await loadTripOrThrow(input.tripId);
  const { passengerUid, driverUid } = assertParticipant(trip, input.reporterUid);
  const msgRef = db.collection('trips').doc(input.tripId).collection('messages').doc(input.messageId);
  const msgSnap = await msgRef.get();
  if (!msgSnap.exists) {
    throw Object.assign(new Error('Message not found.'), { status: 404 });
  }
  const msg = msgSnap.data()!;
  const reason = String(input.reason || 'Reported from trip chat').trim().slice(0, 300);
  if (reason.length < 4) {
    throw Object.assign(new Error('A short reason is required.'), { status: 400 });
  }

  const report = {
    by: input.reporterUid,
    reason,
    at: Date.now()
  };
  await msgRef.set({ report }, { merge: true });

  const caseId = crypto.randomBytes(10).toString('hex');
  const supportRecord = {
    caseId,
    passengerUid,
    driverUid,
    reporterUid: input.reporterUid,
    subject: 'Reported trip chat message',
    category: 'CONDUCT',
    message: `Message ${input.messageId}: ${reason}`,
    tripId: input.tripId,
    relatedMessageId: input.messageId,
    status: 'OPEN',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  await db.collection('support_cases').doc(caseId).set(supportRecord);

  return { messageId: input.messageId, status: 'REPORTED', caseId };
}

export async function getTripChatAccess(tripId: string, uid: string) {
  const { data: trip } = await loadTripOrThrow(tripId);
  assertParticipant(trip, uid);
  const access = resolveTripChatAccess(String(trip.status || ''), Number(trip.completedAt) || null);
  return {
    tripId,
    status: String(trip.status || ''),
    chatAccess: access,
    postTripReadOnlyHours: POST_TRIP_CHAT_READ_ONLY_HOURS
  };
}

/** Phase F passenger templates — server is source of truth for the app. */
export const PASSENGER_QUICK_MESSAGES = [
  "I'm outside",
  "I'm coming",
  'Please wait',
  "I can't see your car",
  'Where are you?'
];

/** Phase F driver templates. */
export const DRIVER_QUICK_MESSAGES = [
  "I'm arriving",
  "I've arrived",
  'Please share your PIN',
  'Where exactly are you?',
  "I'm waiting at the pickup point"
];
