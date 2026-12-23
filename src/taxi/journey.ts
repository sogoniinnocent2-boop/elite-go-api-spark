import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { DEFAULT_GRACE_MS, TaxiError, departureEpoch } from './domain';
import { COL } from './engine';

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function now(): number {
  return Date.now();
}

async function notify(db: TaxiDb, uid: string, type: string, title: string, body: string) {
  const { taxiNotify } = await import('./notify');
  return taxiNotify(db, uid, type, title, body);
}

async function audit(db: TaxiDb, actorUid: string, action: string, details: Record<string, unknown>) {
  const auditId = id('aud');
  await db.set(COL.audit, auditId, {
    auditId,
    actorUid,
    action,
    details,
    createdAt: now(),
  });
}

async function bookingForParty(db: TaxiDb, uid: string, bookingId: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  const departure = booking.departureId ? await db.get(COL.departures, booking.departureId) : null;
  const driverUid = departure?.operatorUid || booking.operatorUid;
  if (uid !== booking.passengerUid && uid !== driverUid) {
    throw new TaxiError(403, 'NOT_YOUR_BOOKING', 'Only the passenger and the assigned driver can use this booking.');
  }
  return { booking, departure, driverUid };
}

export async function postMessage(db: TaxiDb, uid: string, bookingId: string, body: Record<string, any>) {
  const { booking, driverUid } = await bookingForParty(db, uid, bookingId);
  const text = String(body.text || '').trim();
  if (text.length < 1 || text.length > 500) throw new TaxiError(400, 'BAD_MESSAGE', 'Enter a message of up to 500 characters.');
  const requestKey = String(body.clientRequestId || '').slice(0, 80);
  if (requestKey) {
    const prior = (await db.list(COL.messages, { field: 'bookingId', value: bookingId })).map((row) => row.data).find((row) => row.bookingId === bookingId && row.clientRequestId === requestKey);
    if (prior) {
      return {
        ...prior,
        replayed: true,
        deliveryStatus: prior.deliveryStatus,
        pushDelivery: 'UNAVAILABLE',
      } as Record<string, any>;
    }
  }
  const messageId = id('msg');
  const other = uid === booking.passengerUid ? driverUid : booking.passengerUid;
  const message = {
    messageId,
    bookingId,
    senderUid: uid,
    recipientUid: other || null,
    senderRole: uid === booking.passengerUid ? 'PASSENGER' : 'DRIVER',
    text,
    clientRequestId: requestKey || null,
    deliveryStatus: 'RECORDED_IN_APP',
    readAt: null,
    createdAt: now(),
  };
  await db.set(COL.messages, messageId, message);
  if (other) await notify(db, other, 'BOOKING_MESSAGE', 'New booking message', 'A message was recorded on this booking. Push delivery is not available.');
  return {
    ...message,
    replayed: false,
    pushDelivery: 'UNAVAILABLE',
    note: 'Recorded in the app. This is not proof the other phone received it.',
  };
}

export async function listMessages(db: TaxiDb, uid: string, bookingId: string) {
  await bookingForParty(db, uid, bookingId);
  const rows = (await db.list(COL.messages, { field: 'bookingId', value: bookingId })).map((row) => row.data).filter((row) => row.bookingId === bookingId);
  return { messages: rows.sort((a, b) => a.createdAt - b.createdAt), pushDelivery: 'UNAVAILABLE' };
}

export async function reportMessage(db: TaxiDb, uid: string, messageId: string, reason: string) {
  const message = await db.get(COL.messages, messageId);
  if (!message) throw new TaxiError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');
  await bookingForParty(db, uid, message.bookingId);
  if (!reason || reason.trim().length < 4) throw new TaxiError(400, 'REASON_REQUIRED', 'A short reason is required.');
  message.report = { by: uid, reason: reason.trim().slice(0, 300), at: now() };
  await db.set(COL.messages, messageId, message);
  return { messageId, status: 'REPORTED' };
}

export async function callTarget(db: TaxiDb, uid: string, bookingId: string) {
  const { booking, departure, driverUid } = await bookingForParty(db, uid, bookingId);
  const callerIsPassenger = uid === booking.passengerUid;
  const otherUid = callerIsPassenger ? driverUid : booking.passengerUid;
  const other = otherUid ? await db.get(COL.operators, otherUid) : null;
  const passengerPhone = callerIsPassenger ? null : booking.passengers?.[0]?.phone || null;
  const phone = callerIsPassenger ? other?.phone || departure?.operatorPhone || null : passengerPhone;
  return {
    mode: 'DEVICE_DIALER',
    numberMasking: 'UNAVAILABLE',
    phone: phone || null,
    notice: phone
      ? 'Number masking is not available. This uses the phone\'s normal calling service and shows the real number.'
      : 'No callable number is stored on this booking. Use the in-app message instead.',
  };
}

export async function markPassengerArrived(db: TaxiDb, uid: string, bookingId: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  booking.passengerArrivedAt = now();
  await db.set(COL.bookings, bookingId, booking);
  if (booking.operatorUid) await notify(db, booking.operatorUid, 'PASSENGER_ARRIVED', 'Passenger at pickup', `${booking.passengerName || 'Passenger'} marked that they are at the pickup point.`);
  return { bookingId, passengerArrivedAt: booking.passengerArrivedAt };
}

export async function markDriverArrived(db: TaxiDb, uid: string, departureId: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'Only the assigned driver can mark arrival at the pickup.');
  departure.driverAtPickupAt = now();
  await db.set(COL.departures, departureId, departure);
  const bookings = (await db.list(COL.bookings, { field: 'departureId', value: departureId })).map((row) => row.data).filter((row) => row.departureId === departureId && !['CANCELLED', 'EXPIRED', 'DECLINED'].includes(row.status));
  for (const booking of bookings) {
    await notify(db, booking.passengerUid, 'DRIVER_AT_PICKUP', 'Driver at pickup', `${departure.origin} to ${departure.destination}. The driver marked arrival at the pickup point.`);
  }
  return { departureId, driverAtPickupAt: departure.driverAtPickupAt, notified: bookings.length, pushDelivery: 'UNAVAILABLE' };
}

export async function reportNoShow(db: TaxiDb, uid: string, bookingId: string, body: Record<string, any>) {
  const requestKey = String(body.clientRequestId || `noshow:${bookingId}`).slice(0, 80);
  const { booking, departure, driverUid } = await bookingForParty(db, uid, bookingId);
  if (uid !== driverUid) throw new TaxiError(403, 'NOT_YOUR_BOOKING', 'Only the assigned driver can record a no-show.');
  if (booking.noShowRequestId === requestKey) return { ...booking, replayed: true };
  if (booking.boardedAt || ['BOARDED', 'DEPARTED', 'COMPLETED', 'CANCELLED'].includes(booking.status)) {
    throw new TaxiError(409, 'TOO_LATE', 'This passenger can no longer be marked absent.');
  }
  if (!departure) throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'Departure not found.');
  const leaves = departureEpoch(departure.travelDate, departure.departureTime);
  const grace = Number(departure.graceMs || DEFAULT_GRACE_MS);
  if (!Number.isFinite(leaves) || now() < leaves + grace) {
    throw new TaxiError(409, 'TOO_EARLY', 'A no-show can be recorded only after departure time plus the grace period.');
  }
  if (body.contacted !== true) throw new TaxiError(400, 'CONTACT_REQUIRED', 'Record that the passenger was contacted before a no-show.');
  const reason = String(body.reason || '').trim();
  if (reason.length < 8) throw new TaxiError(400, 'REASON_REQUIRED', 'Record why the passenger is absent.');
  booking.status = 'MISSED_DEPARTURE';
  booking.noShow = { reason, contacted: true, at: now(), by: uid };
  booking.noShowRequestId = requestKey;
  await db.set(COL.bookings, bookingId, booking);
  if (departure.seats) {
    departure.seats = (departure.seats || []).map((seat: any) => seat.bookingId === bookingId || seat.holdBookingId === bookingId
      ? { ...seat, status: 'AVAILABLE', bookingId: null, holdBy: null, holdBookingId: null, holdExpiresAt: null }
      : seat);
    await db.set(COL.departures, departure.departureId, departure);
  }
  await notify(db, booking.passengerUid, 'NO_SHOW', 'Booking marked absent', 'The driver recorded a no-show after the departure grace period. The seat was released.');
  const offer = await offerWaitlist(db, departure);
  return { bookingId, status: booking.status, waitlistOffer: offer, replayed: false };
}

async function offerWaitlist(db: TaxiDb, departure: Record<string, any>) {
  const next = (await db.list(COL.waitlist, { field: 'departureId', value: departure.departureId })).map((row) => row.data)
    .filter((row) => row.departureId === departure.departureId && row.status === 'WAITING')
    .sort((a, b) => a.createdAt - b.createdAt)[0];
  if (!next) return null;
  next.status = 'OFFERED';
  next.offeredAt = now();
  await db.set(COL.waitlist, next.waitId, next);
  await notify(db, next.passengerUid, 'SEAT_OFFERED', 'A seat opened', 'A seat may be available. This offer does not reserve it until you book.');
  return { waitId: next.waitId, status: 'OFFERED' };
}

export async function joinWaitlist(db: TaxiDb, uid: string, departureId: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.status !== 'PUBLISHED') throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'That departure is not open.');
  const existing = (await db.list(COL.waitlist, { field: 'departureId', value: departureId })).map((row) => row.data).find((row) => row.departureId === departureId && row.passengerUid === uid && row.status !== 'CANCELLED');
  if (existing) return { ...existing, replayed: true };
  const waitId = id('wait');
  const entry = { waitId, departureId, passengerUid: uid, status: 'WAITING', createdAt: now() };
  await db.set(COL.waitlist, waitId, entry);
  return { ...entry, note: 'You are waiting. A cancellation does not reserve the seat for you.' };
}

export async function createShare(db: TaxiDb, uid: string, bookingId: string, body: Record<string, any>) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  const raw = randomBytes(18).toString('hex');
  const shareId = id('shr');
  const share = {
    shareId,
    tokenHash: hash(raw),
    bookingId,
    ownerUid: uid,
    trustedContact: String(body.contactName || '').slice(0, 80),
    status: 'ACTIVE',
    expiresAt: now() + 24 * 60 * 60 * 1000,
    liveLocation: 'UNAVAILABLE',
    createdAt: now(),
  };
  await db.set(COL.shares, shareId, share);
  return {
    shareId,
    token: raw,
    link: `elitego://journey/${raw}`,
    expiresAt: share.expiresAt,
    liveLocation: 'UNAVAILABLE',
    note: 'This link shows journey status only. It does not share live location.',
  };
}

export async function publicShare(db: TaxiDb, token: string) {
  const share = (await db.list(COL.shares)).map((row) => row.data).find((row) => row.tokenHash === hash(token));
  if (!share || share.status !== 'ACTIVE' || share.expiresAt < now()) {
    throw new TaxiError(404, 'SHARE_CLOSED', 'This journey link is expired or revoked.');
  }
  const booking = await db.get(COL.bookings, share.bookingId);
  const departure = booking?.departureId ? await db.get(COL.departures, booking.departureId) : null;
  return {
    reference: booking?.reference || booking?.bookingId,
    route: booking ? `${booking.origin || booking.pickup} to ${booking.destination}` : null,
    vehicle: departure?.vehicleRegistration || booking?.vehicleRegistration || null,
    driverName: departure?.operatorName || booking?.driverName || null,
    scheduled: booking ? `${booking.travelDate || ''} ${booking.departureTime || ''}`.trim() : null,
    status: booking?.status || 'UNKNOWN',
    lastUpdate: departure?.departedAt || departure?.driverAtPickupAt || booking?.confirmedAt || null,
    liveLocation: 'UNAVAILABLE',
  };
}

export async function revokeShare(db: TaxiDb, uid: string, shareId: string) {
  const share = await db.get(COL.shares, shareId);
  if (!share || share.ownerUid !== uid) throw new TaxiError(404, 'SHARE_NOT_FOUND', 'Journey link not found.');
  share.status = 'REVOKED';
  share.revokedAt = now();
  await db.set(COL.shares, shareId, share);
  return { shareId, status: 'REVOKED' };
}

export async function openLostItem(db: TaxiDb, uid: string, bookingId: string, description: string) {
  await bookingForParty(db, uid, bookingId);
  if (!description || description.trim().length < 4) throw new TaxiError(400, 'DESCRIPTION_REQUIRED', 'Describe the lost item.');
  const caseId = id('lost');
  const record = { caseId, bookingId, openedBy: uid, description: description.trim().slice(0, 400), status: 'OPEN', createdAt: now() };
  await db.set(COL.lostItems, caseId, record);
  return record;
}

export async function setBreak(db: TaxiDb, uid: string, until: number) {
  const operator = await db.get(COL.operators, uid);
  if (!operator || operator.accountKind === 'FLEET_OWNER') throw new TaxiError(403, 'NOT_A_DRIVER', 'Only a driver can set a break.');
  operator.breakUntil = until;
  operator.operationalStatus = 'ON_BREAK';
  await db.set(COL.operators, uid, operator);
  return { operationalStatus: 'ON_BREAK', breakUntil: until };
}

export async function replaceVehicle(db: TaxiDb, uid: string, departureId: string, vehicleId: string) {
  const departure = await db.get(COL.departures, departureId);
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'Only the assigned driver can request a replacement.');
  if (!vehicle || vehicle.freshCertified !== true || vehicle.operatingStatus !== 'FRESH_CERTIFIED') {
    throw new TaxiError(409, 'VEHICLE_NOT_CERTIFIED', 'The replacement taxi must be Fresh Certified.');
  }
  departure.replacementVehicleId = vehicleId;
  departure.vehicleRegistration = vehicle.registration;
  departure.vehicleLabel = vehicle.makeModel || departure.vehicleLabel;
  await db.set(COL.departures, departureId, departure);
  const bookings = (await db.list(COL.bookings, { field: 'departureId', value: departureId })).map((row) => row.data).filter((row) => row.departureId === departureId);
  for (const booking of bookings) {
    await notify(db, booking.passengerUid, 'VEHICLE_CHANGED', 'Taxi changed', `The vehicle is now ${vehicle.registration}. This does not change your fare.`);
  }
  return { departureId, vehicleRegistration: vehicle.registration, notified: bookings.length };
}

export async function saveTrustedContact(db: TaxiDb, uid: string, body: Record<string, any>) {
  if (!body.name || !body.phone) throw new TaxiError(400, 'MISSING_FIELD', 'A name and mobile number are required.');
  const contactId = id('ctc');
  const contact = { contactId, uid, name: String(body.name).slice(0, 80), phone: String(body.phone).slice(0, 20), createdAt: now() };
  await db.set(COL.trustedContacts, contactId, contact);
  return contact;
}

export async function reliability(db: TaxiDb, uid: string) {
  const departures = (await db.list(COL.departures, { field: 'operatorUid', value: uid })).map((row) => row.data).filter((row) => row.operatorUid === uid && row.departedAt);
  const late = departures.filter((row) => {
    const leaves = departureEpoch(row.travelDate, row.departureTime);
    return Number.isFinite(leaves) && row.departedAt > leaves + 5 * 60 * 1000;
  }).length;
  return {
    departed: departures.length,
    departedMoreThanFiveMinutesLate: late,
    note: 'Counted only from recorded departure times. This is not a public rating.',
  };
}

export async function issueRankTicket(db: TaxiDb, uid: string, body: Record<string, any>) {
  if (!body.rankId || !body.passengerName) throw new TaxiError(400, 'MISSING_FIELD', 'A rank and passenger name are required.');
  const ticketId = id('rnq');
  const record = {
    ticketId,
    rankId: body.rankId,
    passengerName: String(body.passengerName).slice(0, 80),
    issuedBy: uid,
    status: 'ISSUED',
    reference: `RQ${randomBytes(3).toString('hex').toUpperCase()}`,
    createdAt: now(),
    note: 'A queue reference for a walk-in. It is not a confirmed seat.',
  };
  await db.set(COL.rankTickets, ticketId, record);
  return record;
}

export async function latePassengers(db: TaxiDb, uid: string, departureId: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'This departure is not yours.');
  const rows = (await db.list(COL.bookings, { field: 'departureId', value: departureId })).map((row) => row.data).filter((row) =>
    row.departureId === departureId && ['AWAITING_CASH_AT_BOARDING', 'CONFIRMED', 'BOARDING', 'REQUESTED'].includes(row.status) && !row.passengerArrivedAt && !row.boardedAt
  );
  return { passengers: rows.map((row) => ({ bookingId: row.bookingId, name: row.passengerName || row.passengers?.[0]?.fullName || 'Passenger', status: row.status })) };
}

export async function recordBoardingException(db: TaxiDb, actorUid: string, bookingId: string, reason: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  if (!reason || reason.trim().length < 8) throw new TaxiError(400, 'REASON_REQUIRED', 'Record why boarding is allowed before cash is recorded.');
  booking.boardingException = { authorised: true, by: actorUid, reason: reason.trim().slice(0, 300), at: now() };
  await db.set(COL.bookings, bookingId, booking);
  await audit(db, actorUid, 'BOARDING_EXCEPTION', {
    bookingId,
    reason: booking.boardingException.reason,
    cashStatus: booking.cashStatus || null,
  });
  return { bookingId, boardingException: booking.boardingException, note: 'This exception is an audit record. It does not mark the cash as received.' };
}
