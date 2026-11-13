/**
 * Booking-scoped messaging fabric.
 * Conversations are keyed by (serviceType, bookingId) — never reuse a Ride Now trip
 * conversation for Elite Request or Courier.
 */
import crypto from 'crypto';
import { db } from '../config/firebase';

export const BOOKING_SERVICE_TYPES = [
  'RIDE_NOW',
  'SCHEDULE_STANDARD',
  'SHARE',
  'CITY_TO_CITY',
  'ELITE_REQUEST',
  'COURIER',
  'ELITE_SEND',
  'TAXI',
] as const;

export type BookingServiceType = (typeof BOOKING_SERVICE_TYPES)[number];

function conversationDocId(serviceType: string, bookingId: string): string {
  return crypto
    .createHash('sha256')
    .update(`${serviceType}:${bookingId}`)
    .digest('hex')
    .slice(0, 40);
}

async function resolveParticipants(
  serviceType: BookingServiceType,
  bookingId: string
): Promise<{ participantUids: string[]; roles: Record<string, string>; statusGate: string[] }> {
  if (serviceType === 'RIDE_NOW' || serviceType === 'SCHEDULE_STANDARD' || serviceType === 'SHARE' || serviceType === 'CITY_TO_CITY') {
    const snap = await db.collection('trips').doc(bookingId).get();
    if (!snap.exists) throw Object.assign(new Error('Booking not found.'), { status: 404 });
    const t = snap.data()!;
    const passengerUid = String(t.passengerUid || '');
    const driverUid = String(t.driverUid || '');
    if (!passengerUid) throw Object.assign(new Error('Invalid booking.'), { status: 400 });
    const roles: Record<string, string> = { [passengerUid]: 'PASSENGER' };
    const participantUids = [passengerUid];
    if (driverUid) {
      roles[driverUid] = 'DRIVER';
      participantUids.push(driverUid);
    }
    return {
      participantUids,
      roles,
      statusGate: ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'SCHEDULED'],
    };
  }

  if (serviceType === 'ELITE_REQUEST') {
    const snap = await db.collection('journey_bookings').doc(bookingId).get();
    if (!snap.exists) throw Object.assign(new Error('Booking not found.'), { status: 404 });
    const b = snap.data()!;
    const passengerUid = String(b.passengerUid || '');
    const driverUid = String(b.driverUid || '');
    const roles: Record<string, string> = { [passengerUid]: 'PASSENGER', [driverUid]: 'DRIVER' };
    return {
      participantUids: [passengerUid, driverUid].filter(Boolean),
      roles,
      statusGate: ['ACCEPTED', 'CONFIRMED', 'AT_RISK', 'BOARDED'],
    };
  }

  if (serviceType === 'COURIER' || serviceType === 'ELITE_SEND') {
    const snap = await db.collection('elite_send_deliveries').doc(bookingId).get();
    if (!snap.exists) throw Object.assign(new Error('Delivery not found.'), { status: 404 });
    const d = snap.data()!;
    const senderUid = String(d.passengerUid || d.senderUid || '');
    const driverUid = String(d.driverUid || '');
    const roles: Record<string, string> = { [senderUid]: 'SENDER' };
    const participantUids = [senderUid];
    if (driverUid) {
      roles[driverUid] = 'DRIVER';
      participantUids.push(driverUid);
    }
    return {
      participantUids: participantUids.filter(Boolean),
      roles,
      // Must match eliteSendService statuses — not invented ASSIGNED/OUT_FOR_DELIVERY labels.
      statusGate: [
        'SEARCHING_FOR_DRIVER',
        'DRIVER_ASSIGNED',
        'DRIVER_ARRIVING',
        'COLLECTED',
        'IN_TRANSIT',
        'ARRIVED_AT_DESTINATION',
      ],
    };
  }

  if (serviceType === 'TAXI') {
    const snap = await db.collection('taxi_bookings').doc(bookingId).get();
    if (!snap.exists) throw Object.assign(new Error('Taxi booking not found.'), { status: 404 });
    const b = snap.data()!;
    const passengerUid = String(b.passengerUid || '');
    const driverUid = String(b.driverUid || '');
    const roles: Record<string, string> = { [passengerUid]: 'PASSENGER' };
    const participantUids = [passengerUid];
    if (driverUid) {
      roles[driverUid] = 'DRIVER';
      participantUids.push(driverUid);
    }
    return {
      participantUids: participantUids.filter(Boolean),
      roles,
      statusGate: ['CONFIRMED', 'BOARDED', 'IN_PROGRESS', 'ASSIGNED'],
    };
  }

  throw Object.assign(new Error('Unsupported serviceType.'), { status: 400 });
}

async function assertParticipant(uid: string, serviceType: BookingServiceType, bookingId: string) {
  const { participantUids, roles, statusGate } = await resolveParticipants(serviceType, bookingId);
  if (!participantUids.includes(uid)) {
    throw Object.assign(new Error('Not a participant on this booking.'), { status: 403 });
  }
  return { participantUids, roles, statusGate };
}

export async function openOrGetConversation(
  uid: string,
  serviceType: string,
  bookingId: string
) {
  const st = String(serviceType || '').toUpperCase() as BookingServiceType;
  if (!BOOKING_SERVICE_TYPES.includes(st)) {
    throw Object.assign(new Error('Invalid serviceType.'), { status: 400 });
  }
  if (!bookingId?.trim()) throw Object.assign(new Error('bookingId required.'), { status: 400 });

  const { participantUids, roles, statusGate } = await assertParticipant(uid, st, bookingId);
  const id = conversationDocId(st, bookingId);
  const ref = db.collection('booking_conversations').doc(id);
  const existing = await ref.get();
  const now = Date.now();

  if (existing.exists) {
    const data = existing.data()!;
    return {
      conversationId: id,
      serviceType: st,
      bookingId,
      status: data.status || 'OPEN',
      participantUids: data.participantUids || participantUids,
      roles: data.roles || roles,
      calling: {
        available: false,
        reason: 'PROTECTED_CALLING_PROVIDER_NOT_CONFIGURED',
        message: 'In-app calling is unavailable in this pilot. Use secure chat.',
      },
    };
  }

  // Require an assigned counterpart before opening chat (except taxi/courier searching edge).
  if (participantUids.length < 2 && st !== 'COURIER' && st !== 'ELITE_SEND') {
    throw Object.assign(new Error('Chat opens after a driver is assigned.'), { status: 409 });
  }

  await ref.set({
    conversationId: id,
    serviceType: st,
    bookingId,
    participantUids,
    roles,
    status: 'OPEN',
    statusGate,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: null,
  });

  return {
    conversationId: id,
    serviceType: st,
    bookingId,
    status: 'OPEN',
    participantUids,
    roles,
    calling: {
      available: false,
      reason: 'PROTECTED_CALLING_PROVIDER_NOT_CONFIGURED',
      message: 'In-app calling is unavailable in this pilot. Use secure chat.',
    },
  };
}

export async function listMessages(uid: string, conversationId: string, limit = 80) {
  const ref = db.collection('booking_conversations').doc(conversationId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
  const c = snap.data()!;
  const participants: string[] = c.participantUids || [];
  if (!participants.includes(uid)) {
    throw Object.assign(new Error('Not a participant.'), { status: 403 });
  }
  const msgs = await ref
    .collection('messages')
    .orderBy('createdAt', 'asc')
    .limit(Math.min(200, Math.max(1, limit)))
    .get();
  return {
    conversationId,
    serviceType: c.serviceType,
    bookingId: c.bookingId,
    status: c.status,
    messages: msgs.docs.map((d) => {
      const m = d.data();
      return {
        messageId: d.id,
        senderUid: m.senderUid,
        body: m.body,
        createdAt: m.createdAt,
        readBy: m.readBy || [],
      };
    }),
  };
}

export async function sendMessage(uid: string, conversationId: string, body: string) {
  const text = String(body || '').trim();
  if (!text) throw Object.assign(new Error('Message cannot be empty.'), { status: 400 });
  if (text.length > 1000) throw Object.assign(new Error('Message too long.'), { status: 400 });

  const ref = db.collection('booking_conversations').doc(conversationId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
  const c = snap.data()!;
  if (c.status === 'CLOSED') {
    throw Object.assign(new Error('Conversation is closed.'), { status: 409 });
  }
  const participants: string[] = c.participantUids || [];
  if (!participants.includes(uid)) {
    throw Object.assign(new Error('Not a participant.'), { status: 403 });
  }

  const now = Date.now();
  const msgRef = ref.collection('messages').doc();
  await msgRef.set({
    messageId: msgRef.id,
    senderUid: uid,
    body: text,
    createdAt: now,
    readBy: [uid],
  });
  await ref.update({ lastMessageAt: now, updatedAt: now, status: 'OPEN' });

  // Push/inbox for other participants — body never includes message text (privacy).
  try {
    const { notifyChatMessage } = await import('./notificationService');
    const others = participants.filter((p) => p !== uid);
    await Promise.all(
      others.map((recipientUid) =>
        notifyChatMessage(recipientUid, 'USER', conversationId, msgRef.id)
      )
    );
  } catch (err: any) {
    console.warn('[bookingConversation] chat notify failed:', err?.message);
  }

  return {
    messageId: msgRef.id,
    conversationId,
    senderUid: uid,
    body: text,
    createdAt: now,
  };
}

export async function markRead(uid: string, conversationId: string, messageIds: string[]) {
  const ref = db.collection('booking_conversations').doc(conversationId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
  const c = snap.data()!;
  if (!(c.participantUids || []).includes(uid)) {
    throw Object.assign(new Error('Not a participant.'), { status: 403 });
  }
  const ids = (messageIds || []).slice(0, 50);
  for (const mid of ids) {
    const mRef = ref.collection('messages').doc(String(mid));
    const mSnap = await mRef.get();
    if (!mSnap.exists) continue;
    const readBy: string[] = mSnap.data()?.readBy || [];
    if (!readBy.includes(uid)) {
      await mRef.update({ readBy: [...readBy, uid] });
    }
  }
  return { ok: true, marked: ids.length };
}

/** Passenger-facing driver connection card for an Elite Request booking. */
export async function getEliteRequestDriverCard(passengerUid: string, bookingId: string) {
  const snap = await db.collection('journey_bookings').doc(bookingId).get();
  if (!snap.exists) throw Object.assign(new Error('Booking not found.'), { status: 404 });
  const b = snap.data()!;
  if (String(b.passengerUid) !== passengerUid) {
    throw Object.assign(new Error('Booking ownership mismatch.'), { status: 403 });
  }
  const driverUid = String(b.driverUid || '');
  if (!driverUid) {
    return {
      serviceType: 'ELITE_REQUEST',
      bookingId,
      bookingReference: b.bookingReference || null,
      status: b.status,
      driver: null,
      calling: {
        available: false,
        reason: 'PROTECTED_CALLING_PROVIDER_NOT_CONFIGURED',
        message: 'In-app calling is unavailable in this pilot. Use secure chat.',
      },
    };
  }
  const contactable = ['ACCEPTED', 'CONFIRMED', 'AT_RISK', 'BOARDED'].includes(String(b.status || ''));
  const driverSnap = await db.collection('users').doc(driverUid).get();
  const d = driverSnap.exists ? driverSnap.data()! : {};
  const vehicle = d.vehicleInfo || d.vehicle || {};
  return {
    serviceType: 'ELITE_REQUEST',
    bookingId,
    bookingReference: b.bookingReference || null,
    status: b.status,
    contactAllowed: contactable,
    driver: {
      uid: driverUid,
      displayName: d.fullName || d.displayName || 'Elite Driver',
      photoUrl: d.photoUrl || d.profilePhotoUrl || null,
      verified: d.verificationStatus === 'APPROVED',
      ratingAverage: typeof d.ratingAverage === 'number' ? d.ratingAverage : null,
      ratingCount: typeof d.ratingCount === 'number' ? d.ratingCount : null,
      completedTrips: typeof d.completedTrips === 'number' ? d.completedTrips : null,
      vehicle: {
        make: vehicle.make || null,
        model: vehicle.model || null,
        color: vehicle.color || vehicle.colour || null,
        registrationNumber: vehicle.registrationNumber || vehicle.plate || null,
      },
    },
    calling: {
      available: false,
      reason: 'PROTECTED_CALLING_PROVIDER_NOT_CONFIGURED',
      message: 'In-app calling is unavailable in this pilot. Use secure chat.',
    },
  };
}

/** Driver-facing passenger connection card for an assigned booking. */
export async function getPublicPassengerCard(driverUid: string, serviceType: string, bookingId: string) {
  const st = String(serviceType || '').toUpperCase() as BookingServiceType;
  const { participantUids, roles } = await resolveParticipants(st, bookingId);
  if (!participantUids.includes(driverUid) || roles[driverUid] !== 'DRIVER') {
    throw Object.assign(new Error('Only the assigned driver can view this card.'), { status: 403 });
  }
  const passengerUid =
    Object.entries(roles).find(([, r]) => r === 'PASSENGER' || r === 'SENDER')?.[0] || '';
  if (!passengerUid) {
    return { serviceType: st, bookingId, passenger: null };
  }
  const userSnap = await db.collection('users').doc(passengerUid).get();
  const u = userSnap.exists ? userSnap.data()! : {};
  let specialInstructions: string | null = null;
  let seats: number | null = null;
  if (st === 'ELITE_REQUEST') {
    const b = (await db.collection('journey_bookings').doc(bookingId).get()).data();
    specialInstructions = b?.luggageNotes ? String(b.luggageNotes) : null;
    seats = Number(b?.seatsRequested || 1);
  } else if (st.startsWith('SCHEDULE') || st === 'RIDE_NOW' || st === 'SHARE' || st === 'CITY_TO_CITY') {
    const t = (await db.collection('trips').doc(bookingId).get()).data();
    specialInstructions = t?.specialTravelInstructions ? String(t.specialTravelInstructions) : null;
    seats = Number(t?.passengerCount || t?.seatsRequested || 1);
  }
  return {
    serviceType: st,
    bookingId,
    passenger: {
      uid: passengerUid,
      displayName: u.fullName || u.displayName || 'Passenger',
      photoUrl: u.photoUrl || u.profilePhotoUrl || null,
      verified: u.accountStatus === 'ACTIVE' || u.isVerified === true,
      seats,
      specialInstructions,
    },
  };
}
