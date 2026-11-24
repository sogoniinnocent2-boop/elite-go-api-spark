/**
 * Ride Now trip chat — persisted under trips/{tripId}/messages with delivery + FCM notify.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';

const ACTIVE = new Set(['ACCEPTED', 'ARRIVED', 'IN_PROGRESS']);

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

  const tripSnap = await db.collection('trips').doc(input.tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  const passengerUid = String(trip.passengerUid || '');
  const driverUid = String(trip.driverUid || '');
  if (!passengerUid || !driverUid) {
    throw Object.assign(new Error('Chat requires an assigned driver and passenger.'), { status: 400 });
  }
  if (input.senderUid !== passengerUid && input.senderUid !== driverUid) {
    throw Object.assign(new Error('Only trip participants can message.'), { status: 403 });
  }
  const status = String(trip.status || '').toUpperCase();
  if (!ACTIVE.has(status)) {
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

  // Best-effort delivered mark when write succeeds (recipient device will mark READ).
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
    createdAt: now
  };
}

export async function markTripMessagesRead(input: {
  tripId: string;
  readerUid: string;
}) {
  const tripSnap = await db.collection('trips').doc(input.tripId).get();
  if (!tripSnap.exists) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  const trip = tripSnap.data()!;
  const passengerUid = String(trip.passengerUid || '');
  const driverUid = String(trip.driverUid || '');
  if (input.readerUid !== passengerUid && input.readerUid !== driverUid) {
    throw Object.assign(new Error('Only trip participants can mark messages read.'), { status: 403 });
  }
  const unread = await db
    .collection('trips')
    .doc(input.tripId)
    .collection('messages')
    .where('recipientUid', '==', input.readerUid)
    .where('isRead', '==', false)
    .limit(100)
    .get();
  if (unread.empty) return { updated: 0 };
  const batch = db.batch();
  const now = Date.now();
  unread.docs.forEach((doc) => {
    batch.update(doc.ref, {
      isRead: true,
      deliveryStatus: 'READ',
      readAt: now
    });
  });
  await batch.commit();
  return { updated: unread.size };
}

export const PASSENGER_QUICK_MESSAGES = [
  'I am at the pickup point.',
  'I am wearing a black jacket.',
  'Please call me.',
  'I am running a few minutes late.',
  'I cannot see the vehicle.'
];

export const DRIVER_QUICK_MESSAGES = [
  'I am on my way.',
  'I have arrived.',
  'Please come outside.',
  'I am at the pickup point.',
  'Please confirm your pickup location.'
];
