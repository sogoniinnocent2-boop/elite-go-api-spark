import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import {
  TaxiError,
  assertLocalTransition,
  assertRequestsOpen,
  cashLabel,
  normalizeWorkPaymentModel,
  paymentLabel,
  paymentModelLabel,
  publicTicketPayload,
  remainingCapacity,
} from './domain';
import {
  COL,
  billingFor,
  assertDepartureOperable,
  explainOnlineEligibility,
  listOperatorVehicles,
  listPendingFleetInvitations,
  myNotifications,
  publicOperator,
} from './engine';
import { deliverWorkInvite } from './deliveryProviders';
import {
  recordSchoolConsent,
  recordWorkConsent,
  requireEmployerConsentEvidence,
  requireGuardianConsentEvidence,
  schoolTransportTodayIsoDate,
  verifyAndConsumeSchoolDailyPin,
  workConsentIsActive,
} from './schoolSafeguarding';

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
  await taxiNotify(db, uid, type, title, body);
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

function publicLocal(booking: Record<string, any>) {
  return {
    bookingId: booking.bookingId,
    serviceType: 'LOCAL',
    status: booking.status,
    // Display alias: LOCAL REQUESTED is the same approval stage as LD PENDING_APPROVAL.
    approvalStatus: booking.status === 'REQUESTED' ? 'PENDING_APPROVAL' : booking.status,
    reference: booking.reference || null,
    passengerName: booking.passengerName,
    driverName: booking.driverName,
    driverVerified: booking.driverVerified === true,
    vehicleLabel: booking.vehicleLabel,
    vehicleRegistration: booking.vehicleRegistration,
    pickup: booking.pickup,
    destination: booking.destination,
    route: `${booking.pickup} → ${booking.destination}`,
    seatCount: booking.seatCount,
    farePerPassengerCents: booking.farePerPassengerCents,
    totalFareCents: booking.totalFareCents,
    departureTime: booking.departureTime,
    travelDate: booking.travelDate,
    cashStatus: booking.cashStatus,
    cashLabel: cashLabel(booking.cashStatus),
    operatorName: booking.operatorName,
    boardingInstructions:
      booking.status === 'CONFIRMED' || booking.status === 'BOARDING' || booking.status === 'BOARDED'
        ? 'Show this reference to the driver. Pay the fare in cash. Elite Go does not collect it.'
        : 'This request is not a confirmed seat until the driver accepts.',
    receiptReady: ['CONFIRMED', 'BOARDING', 'BOARDED', 'DEPARTED', 'COMPLETED'].includes(booking.status),
  };
}

function publicPendingApproval(booking: Record<string, any>) {
  return {
    bookingId: booking.bookingId,
    serviceType: booking.serviceType || 'LONG_DISTANCE',
    status: booking.status,
    approvalStatus: 'PENDING_APPROVAL',
    reference: booking.reference || null,
    passengerUid: booking.passengerUid,
    seatNumbers: booking.seatNumbers || [],
    seatCount: Array.isArray(booking.seatNumbers) ? booking.seatNumbers.length : Number(booking.seatCount || 0),
    origin: booking.origin,
    destination: booking.destination,
    route: `${booking.origin || ''} → ${booking.destination || ''}`,
    farePerPassengerCents: booking.farePerPassengerCents,
    totalFareCents: booking.totalFareCents,
    departureTime: booking.departureTime,
    travelDate: booking.travelDate,
    departureId: booking.departureId,
    cashStatus: booking.cashStatus,
    cashLabel: cashLabel(booking.cashStatus),
    operatorName: booking.operatorName,
    vehicleLabel: booking.vehicleLabel,
    boardingInstructions: 'Accept to confirm seats and issue the boarding QR. Pay cash is still collected at boarding.',
  };
}

/** Expire REQUESTED local offers when the departure request window has closed. */
export async function expireStaleLocalRequests(db: TaxiDb, departureId?: string) {
  const clock = now();
  const rows = (await db.list(COL.bookings))
    .map((row) => row.data)
    .filter((row) => row.serviceType === 'LOCAL' && row.status === 'REQUESTED' && (!departureId || row.departureId === departureId));
  let expired = 0;
  for (const booking of rows) {
    const departure = await db.get(COL.departures, booking.departureId);
    if (!departure) continue;
    try {
      assertRequestsOpen(departure, clock);
    } catch {
      try {
        assertLocalTransition(booking.status, 'EXPIRED');
        booking.status = 'EXPIRED';
        booking.expiredAt = clock;
        booking.expireReason = 'Request window closed before the driver accepted.';
        await db.set(COL.bookings, booking.bookingId, booking);
        await notify(db, booking.passengerUid, 'LOCAL_EXPIRED', 'Local taxi request expired', booking.expireReason);
        expired += 1;
      } catch {
        // Ignore bookings that cannot transition.
      }
    }
  }
  return { expired };
}

export async function createLocalRequest(db: TaxiDb, uid: string, body: Record<string, any>) {
  await assertPassengerNotSuspended(db, uid);
  const departure = await db.get(COL.departures, body.departureId);
  if (!departure || departure.status !== 'PUBLISHED' || departure.serviceType !== 'LOCAL') {
    throw new TaxiError(404, 'NO_LOCAL_DEPARTURE', 'No published local taxi matches this request.');
  }
  await expireStaleLocalRequests(db, body.departureId);
  assertRequestsOpen(departure, now());
  const seatCount = Math.max(1, Number(body.seatCount || 1));
  const capacity = Array.isArray(departure.seats) ? departure.seats.length : 0;
  const accepted = Number(departure.acceptedSeatCount || 0);
  if (!remainingCapacity(capacity, accepted, seatCount)) {
    throw new TaxiError(409, 'CAPACITY', 'This taxi does not have enough seats left for that request.');
  }
  if (!body.passengerName) throw new TaxiError(400, 'MISSING_FIELD', 'Passenger name is required.');
  const stableId = body.clientRequestId ? `bkg_${hash(`${uid}:${body.clientRequestId}`).slice(0, 24)}` : id('bkg');
  const booking = await db.transact(async (tx) => {
    if (body.clientRequestId) {
      const prior = await tx.get(COL.bookings, stableId);
      if (prior?.passengerUid === uid) return { ...publicLocal(prior), replayed: true };
    }
    const current = await tx.get(COL.departures, body.departureId);
    if (!current || current.status !== 'PUBLISHED') {
      throw new TaxiError(404, 'NO_LOCAL_DEPARTURE', 'No published local taxi matches this request.');
    }
    const acceptedNow = Number(current.acceptedSeatCount || 0);
    if (!remainingCapacity(capacity, acceptedNow, seatCount)) {
      throw new TaxiError(409, 'CAPACITY', 'This taxi does not have enough seats left for that request.');
    }
    const created = {
      bookingId: stableId,
      serviceType: 'LOCAL',
      status: 'REQUESTED',
      passengerUid: uid,
      passengerName: String(body.passengerName).slice(0, 120),
      operatorUid: current.operatorUid,
      departureId: current.departureId,
      driverName: current.operatorName,
      driverVerified: current.driverVerified === true,
      vehicleLabel: current.vehicleLabel,
      vehicleRegistration: current.vehicleRegistration,
      operatorName: current.operatorName,
      pickup: current.origin,
      destination: current.destination,
      origin: current.origin,
      seatCount,
      farePerPassengerCents: current.farePerPassengerCents,
      totalFareCents: current.farePerPassengerCents * seatCount,
      currency: 'ZAR',
      departureTime: current.departureTime,
      travelDate: current.travelDate,
      cashStatus: 'FARE_DUE',
      paymentMethod: 'CASH',
      paymentStatus: 'UNPAID_CASH_TO_DRIVER',
      clientRequestId: body.clientRequestId || null,
      createdAt: now(),
    };
    tx.set(COL.bookings, stableId, created);
    return { ...created, replayed: false };
  });
  if (!booking.replayed) {
    await notify(db, departure.operatorUid, 'LOCAL_REQUEST', 'Local taxi request', `${booking.pickup} to ${booking.destination}, ${seatCount} seat(s).`);
  }
  return { ...publicLocal(booking), replayed: booking.replayed === true };
}

export async function acceptLocalRequest(db: TaxiDb, operatorUid: string, bookingId: string) {

  await expireStaleLocalRequests(db);
  {
    const pre = await db.get(COL.bookings, bookingId);
    const preDeparture = pre && pre.serviceType === 'LOCAL' && pre.operatorUid === operatorUid ? await db.get(COL.departures, pre.departureId) : null;
    if (preDeparture) await assertDepartureOperable(db, preDeparture);
  }  const result = await db.transact(async (tx) => {
    const booking = await tx.get(COL.bookings, bookingId);
    if (!booking || booking.serviceType !== 'LOCAL') throw new TaxiError(404, 'REQUEST_NOT_FOUND', 'Local request not found.');
    if (booking.operatorUid !== operatorUid) throw new TaxiError(403, 'NOT_YOUR_REQUEST', 'Another driver owns this request.');
    if (booking.status === 'CONFIRMED' && booking.acceptedAt) {
      return { booking, token: booking.ticketToken || '', replayed: true };
    }
    assertLocalTransition(booking.status, 'CONFIRMED');
    const departure = await tx.get(COL.departures, booking.departureId);
    if (!departure || departure.status !== 'PUBLISHED') {
      throw new TaxiError(409, 'DEPARTURE_CLOSED', 'This taxi is no longer open.');
    }
    assertRequestsOpen(departure, now());
    const capacity = Array.isArray(departure.seats) ? departure.seats.length : 0;
    const accepted = Number(departure.acceptedSeatCount || 0);
    if (!remainingCapacity(capacity, accepted, booking.seatCount)) {
      throw new TaxiError(409, 'CAPACITY', 'Accepting this request would exceed the vehicle capacity.');
    }
    let marked = 0;
    departure.seats = (departure.seats || []).map((seat: any) => {
      if (marked >= booking.seatCount || seat.status !== 'AVAILABLE') return seat;
      marked += 1;
      return { ...seat, status: 'BOOKED', bookingId };
    });
    if (marked < booking.seatCount) throw new TaxiError(409, 'CAPACITY', 'Not enough open seats remain.');
    departure.acceptedSeatCount = accepted + booking.seatCount;
    const token = randomBytes(18).toString('hex');
    booking.status = 'CONFIRMED';
    booking.reference = `EG${randomBytes(4).toString('hex').toUpperCase()}`;
    booking.tokenHash = hash(token);
    booking.ticketToken = token;
    booking.acceptedAt = now();
    tx.set(COL.departures, departure.departureId, departure);
    tx.set(COL.bookings, bookingId, booking);
    return { booking, token, replayed: false };
  });
  if (!result.replayed) {
    await notify(
      db,
      result.booking.passengerUid,
      'LOCAL_ACCEPTED',
      'Driver accepted your local taxi',
      `Reference ${result.booking.reference}. ${result.booking.vehicleRegistration}. Pay cash to the driver.`
    );
  }
  return {
    ...publicLocal(result.booking),
    qrPayload: result.token ? publicTicketPayload(bookingId, result.token) : null,
    replayed: result.replayed === true,
  };
}

export async function declineLocalRequest(db: TaxiDb, operatorUid: string, bookingId: string, reason: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.operatorUid !== operatorUid) throw new TaxiError(403, 'NOT_YOUR_REQUEST', 'You cannot decline this request.');
  assertLocalTransition(booking.status, 'DECLINED');
  booking.status = 'DECLINED';
  booking.declineReason = String(reason || 'Driver declined').slice(0, 240);
  await db.set(COL.bookings, bookingId, booking);
  await notify(db, booking.passengerUid, 'LOCAL_DECLINED', 'Driver declined', booking.declineReason);
  return publicLocal(booking);
}

export async function driverInbox(db: TaxiDb, operatorUid: string) {
  await expireStaleLocalRequests(db);
  const bookings = (await db.list(COL.bookings)).map((row) => row.data);
  const myDepartureIds = new Set(
    (await db.list(COL.departures, { field: 'operatorUid', value: operatorUid }))
      .map((row) => row.data)
      .filter((row) => row.operatorUid === operatorUid)
      .map((row) => row.departureId)
  );
  const local = bookings.filter(
    (row) => row.operatorUid === operatorUid && row.status === 'REQUESTED' && row.serviceType === 'LOCAL'
  );
  const pendingApproval = bookings.filter(
    (row) =>
      row.status === 'PENDING_APPROVAL' &&
      row.serviceType !== 'LOCAL' &&
      (row.operatorUid === operatorUid || myDepartureIds.has(row.departureId))
  );
  // Prefer operator-scoped open school/work requests when an operatorUid is already set.
  const school = (await db.list(COL.schoolRequests))
    .map((row) => row.data)
    .filter((row) => row.status === 'OPEN' && (!row.operatorUid || row.operatorUid === operatorUid));
  const work = (await db.list(COL.workRequests))
    .map((row) => row.data)
    .filter((row) => row.status === 'OPEN' && (!row.operatorUid || row.operatorUid === operatorUid));
  return {
    local: local.map(publicLocal),
    pendingApproval: pendingApproval.map(publicPendingApproval),
    school: school.map(publicSchoolRequest),
    work: work.map(publicWorkRequest),
  };
}

export async function watchRoute(db: TaxiDb, uid: string, body: Record<string, any>) {
  const watchId = id('wat');
  await db.set(COL.watches, watchId, {
    watchId,
    uid,
    serviceType: body.serviceType || 'LOCAL',
    origin: String(body.origin || ''),
    destination: String(body.destination || ''),
    createdAt: now(),
  });
  await notify(
    db,
    uid,
    'ROUTE_WATCH',
    'Route watch saved',
    'In-app only. Push notification delivery is not configured, so this will not arrive as a phone alert.'
  );
  return { watchId, pushDelivery: 'UNAVAILABLE' };
}

function publicSchoolRequest(request: Record<string, any>) {
  return {
    requestId: request.requestId,
    status: request.status,
    schoolName: request.schoolName,
    grade: request.grade || '',
    pickupArea: request.pickupArea,
    dropoffArea: request.dropoffArea,
    days: request.days,
    direction: request.direction,
    morningTime: request.morningTime || '',
    afternoonTime: request.afternoonTime || '',
    plan: request.plan,
    learnerCount: request.learnerCount,
    // Privacy: first name only on shapes drivers/inbox can see.
    learnerFirstName: request.learnerFirstName,
  };
}

function weekdayCode(isoDate: string): string {
  const day = new Date(`${isoDate}T12:00:00`).getDay();
  return ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][day] || 'MON';
}

function todayIsoDate(): string {
  return schoolTransportTodayIsoDate();
}

export async function saveLearner(db: TaxiDb, parentUid: string, body: Record<string, any>) {
  if (!body.firstName || !body.schoolName) throw new TaxiError(400, 'MISSING_FIELD', 'Learner first name and school are required.');
  const evidence = requireGuardianConsentEvidence(parentUid, body);
  const learnerId = id('lrn');
  const learner = {
    learnerId,
    parentUid,
    firstName: String(body.firstName).slice(0, 60),
    schoolName: String(body.schoolName).slice(0, 120),
    grade: String(body.grade || '').slice(0, 40),
    pickupArea: String(body.pickupArea || '').slice(0, 160),
    dropoffArea: String(body.dropoffArea || '').slice(0, 160),
    guardianConsent: true,
    guardianConsentAt: evidence.consentedAt,
    guardianFullName: evidence.guardianFullName,
    guardianRelationship: evidence.guardianRelationship,
    consentVersion: evidence.consentVersion,
    createdAt: now(),
  };
  await db.set(COL.learners, learnerId, learner);
  const consent = await recordSchoolConsent(db, parentUid, learnerId, evidence);
  return { ...learner, consentId: consent.consentId, consentNote: 'A checkbox alone is not legal proof of guardianship. Public learner launch remains closed.' };
}

export async function myLearners(db: TaxiDb, parentUid: string) {
  return (await db.list(COL.learners, { field: 'parentUid', value: parentUid })).map((row) => row.data).filter((row) => row.parentUid === parentUid);
}

export async function mySchoolRequests(db: TaxiDb, parentUid: string) {
  return (await db.list(COL.schoolRequests, { field: 'parentUid', value: parentUid }))
    .map((row) => row.data)
    .filter((row) => row.parentUid === parentUid)
    .map((row) => ({
      ...publicSchoolRequest(row),
      contractId: row.contractId || null,
      createdAt: row.createdAt,
    }));
}

async function schoolEligible(db: TaxiDb, operatorUid: string) {
  const operator = await db.get(COL.operators, operatorUid);
  const approved = operator?.servicesApproved || [];
  return operator?.accountStatus === 'ACTIVE' && approved.includes('SCHOOL');
}

export async function schoolOffers(db: TaxiDb, schoolName: string) {
  const operators = (await db.list(COL.operators)).map((row) => row.data).filter((row) => row.accountStatus === 'ACTIVE' && (row.servicesApproved || []).includes('SCHOOL'));
  return operators
    .filter((row) => !schoolName || String(row.schoolArea || row.authorisedRoute || '').toLowerCase().includes(schoolName.toLowerCase()) || !row.schoolArea)
    .map((row) => ({
      operatorUid: row.uid,
      driverName: row.fullName,
      driverVerified: true,
      weeklyCents: row.schoolWeeklyCents ?? null,
      monthlyCents: row.schoolMonthlyCents ?? null,
      note: row.schoolWeeklyCents == null ? 'This operator has not published a weekly or monthly price.' : 'Price is the operator\'s published figure. Selecting it does not mark a payment as received.',
    }));
}

export async function createSchoolRequest(db: TaxiDb, parentUid: string, body: Record<string, any>) {
  await assertPassengerNotSuspended(db, parentUid);
  const learnerId = String(body.learnerId || '').trim();
  if (!learnerId) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Create a learner profile first, then include learnerId.');
  }
  const learner = await db.get(COL.learners, learnerId);
  if (!learner || learner.parentUid !== parentUid) throw new TaxiError(403, 'NOT_YOUR_LEARNER', 'That learner profile is not on your account.');
  if (!['WEEKLY', 'MONTHLY'].includes(body.plan)) throw new TaxiError(400, 'BAD_PLAN', 'Choose a weekly or monthly plan.');
  const direction = String(body.direction || 'BOTH').toUpperCase();
  if (!['MORNING', 'AFTERNOON', 'BOTH'].includes(direction)) {
    throw new TaxiError(400, 'BAD_DIRECTION', 'Choose morning, afternoon or both.');
  }
  const requestId = id('srq');
  const request = {
    requestId,
    status: 'OPEN',
    parentUid,
    learnerId: learner.learnerId,
    learnerFirstName: learner.firstName,
    schoolName: body.schoolName ? String(body.schoolName).slice(0, 120) : learner.schoolName,
    grade: body.grade != null && String(body.grade).trim() ? String(body.grade).slice(0, 40) : learner.grade || '',
    pickupArea: body.pickupArea || learner.pickupArea,
    dropoffArea: body.dropoffArea || learner.dropoffArea,
    days: Array.isArray(body.days) && body.days.length ? body.days.map((d: any) => String(d).toUpperCase().slice(0, 3)) : ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    direction,
    morningTime: body.morningTime || '',
    afternoonTime: body.afternoonTime || '',
    plan: body.plan,
    learnerCount: 1,
    startDate: body.startDate || '',
    createdAt: now(),
  };
  await db.set(COL.schoolRequests, requestId, request);
  return publicSchoolRequest(request);
}

export async function acceptSchoolRequest(db: TaxiDb, operatorUid: string, requestId: string, priceCents: number) {
  if (!(await schoolEligible(db, operatorUid))) {
    throw new TaxiError(403, 'NOT_SCHOOL_DRIVER', 'Local taxi approval does not approve you for school transport.');
  }
  const contract = await db.transact(async (tx) => {
    const request = await tx.get(COL.schoolRequests, requestId);
    if (!request) throw new TaxiError(404, 'REQUEST_NOT_FOUND', 'School request not found.');
    if (request.status !== 'OPEN') throw new TaxiError(409, 'ALREADY_TAKEN', 'Another driver already accepted this request.');
    request.status = 'PROPOSED';
    request.operatorUid = operatorUid;
    const contractId = id('sct');
    const draft = {
      contractId,
      requestId,
      kind: 'SCHOOL',
      status: 'PROPOSED',
      parentUid: request.parentUid,
      operatorUid,
      learnerId: request.learnerId,
      learnerFirstName: request.learnerFirstName,
      schoolName: request.schoolName,
      grade: request.grade || '',
      pickupArea: request.pickupArea,
      dropoffArea: request.dropoffArea,
      days: request.days,
      direction: request.direction,
      morningTime: request.morningTime,
      afternoonTime: request.afternoonTime,
      plan: request.plan,
      priceCents: Number(priceCents || 0),
      paymentStatus: 'PENDING',
      startDate: request.startDate,
      createdAt: now(),
    };
    request.contractId = contractId;
    tx.set(COL.schoolRequests, requestId, request);
    tx.set(COL.schoolContracts, contractId, draft);
    return draft;
  });
  await notify(db, contract.parentUid, 'SCHOOL_PROPOSED', 'School transport offer', 'A verified school driver proposed a contract. It is not active until you confirm. Payment is still pending.');
  return { ...contract, paymentLabel: paymentLabel(contract.paymentStatus) };
}

export async function confirmSchoolContract(db: TaxiDb, parentUid: string, contractId: string) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.parentUid !== parentUid) throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot confirm this contract.');
  if (contract.status !== 'PROPOSED') throw new TaxiError(409, 'NOT_PROPOSED', 'This contract is not waiting for your confirmation.');
  contract.status = 'ACTIVE';
  contract.paymentStatus = 'DUE';
  contract.confirmedAt = now();
  contract.pinMode = 'DAILY_ROTATING';
  await db.set(COL.schoolContracts, contractId, contract);
  const consents = (await db.list(COL.consentRecords, { field: 'learnerId', value: contract.learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === contract.learnerId && row.kind === 'SCHOOL' && row.revoked !== true);
  for (const consent of consents) {
    if (!consent.contractId) {
      const audit = Array.isArray(consent.audit) ? consent.audit : [];
      audit.push({ at: now(), action: 'CONSENT_LINKED_TO_CONTRACT', actorUid: parentUid, contractId });
      await db.set(COL.consentRecords, consent.consentId, { ...consent, contractId, audit });
    }
  }
  const paymentId = id('pay');
  await db.set(COL.payments, paymentId, {
    paymentId,
    contractId,
    kind: 'SCHOOL',
    status: 'DUE',
    amountCents: contract.priceCents,
    plan: contract.plan,
    independentlyVerified: false,
    createdAt: now(),
  });
  await notify(db, contract.operatorUid, 'SCHOOL_CONFIRMED', 'Parent confirmed school transport', 'The contract is active. Payment is due, not received.');
  return {
    contractId,
    status: 'ACTIVE',
    paymentStatus: 'DUE',
    paymentLabel: paymentLabel('DUE'),
    learnerFirstName: contract.learnerFirstName,
    schoolName: contract.schoolName,
    plan: contract.plan,
    pinMode: 'DAILY_ROTATING',
    note: 'Issue a daily PICKUP and DROPOFF PIN before each handover. A PIN is not proof of attendance. Choosing weekly or monthly did not collect money.',
  };
}

export async function confirmSchoolPayment(
  db: TaxiDb,
  operatorUid: string,
  contractId: string,
  referenceOrBody: string | Record<string, any>
) {
  const body = typeof referenceOrBody === 'string' ? { reference: referenceOrBody } : referenceOrBody || {};
  const reference = String(body.reference || '');
  if (!reference || reference.trim().length < 3) throw new TaxiError(400, 'REFERENCE_REQUIRED', 'Record how the operator received the money.');
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid) throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot record payment on this contract.');
  if (contract.status !== 'ACTIVE') {
    throw new TaxiError(409, 'NOT_ACTIVE', 'Payment can only be recorded on an active school contract.');
  }
  if (['DISPUTED', 'CORRECTED', 'REVERSED'].includes(String(contract.paymentStatus || ''))) {
    throw new TaxiError(409, 'PAYMENT_LOCKED', 'This payment record is locked. Request an authorised correction. The original record cannot be edited.');
  }
  const expectedAmount = Number(contract.priceCents || 0);
  if (body.amountCents != null && Number(body.amountCents) !== expectedAmount) {
    throw new TaxiError(400, 'AMOUNT_MISMATCH', 'Recorded amount must match the contract price. Elite Go does not independently verify the money.');
  }
  if (body.currency != null && String(body.currency).toUpperCase() !== 'ZAR') {
    throw new TaxiError(400, 'BAD_CURRENCY', 'School payment records use ZAR only.');
  }
  const method = String(body.method || 'OPERATOR_ATTESTED').toUpperCase();
  if (!['OPERATOR_ATTESTED', 'CASH', 'EFT'].includes(method)) {
    throw new TaxiError(400, 'BAD_METHOD', 'Record cash, EFT, or an operator-attested reference. This is not a live charge.');
  }
  const trimmed = reference.trim();
  if (contract.paymentStatus === 'PAID_OPERATOR_CONFIRMED') {
    if (String(contract.paymentReference || '') === trimmed) {
      return {
        contractId,
        paymentStatus: contract.paymentStatus,
        paymentLabel: paymentLabel(contract.paymentStatus),
        independentlyVerified: false,
        replayed: true,
        paymentRecordedAt: contract.paymentRecordedAt || null,
        paymentRecordedBy: contract.paymentRecordedBy || operatorUid,
        amountCents: expectedAmount,
        currency: 'ZAR',
      };
    }
    throw new TaxiError(409, 'ALREADY_RECORDED', 'School payment is already recorded. Elite Go has not independently verified the money.');
  }
  const recordedAt = now();
  contract.paymentStatus = 'PAID_OPERATOR_CONFIRMED';
  contract.paymentReference = trimmed;
  contract.paymentRecordedBy = operatorUid;
  contract.paymentRecordedAt = recordedAt;
  contract.paymentMethod = method;
  contract.paymentAmountCents = expectedAmount;
  contract.paymentCurrency = 'ZAR';
  await db.set(COL.schoolContracts, contractId, contract);
  const dueRows = (await db.list(COL.payments, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.kind === 'SCHOOL');
  for (const row of dueRows) {
    await db.set(COL.payments, row.paymentId, {
      ...row,
      status: 'PAID_OPERATOR_CONFIRMED',
      reference: trimmed,
      recordedBy: operatorUid,
      recordedAt,
      amountCents: expectedAmount,
      currency: 'ZAR',
      method,
      independentlyVerified: false,
    });
  }
  return {
    contractId,
    paymentStatus: contract.paymentStatus,
    paymentLabel: paymentLabel(contract.paymentStatus),
    independentlyVerified: false,
    replayed: false,
    paymentRecordedAt: recordedAt,
    paymentRecordedBy: operatorUid,
    amountCents: expectedAmount,
    currency: 'ZAR',
    method,
    note: 'Elite Go has not independently verified that this money was received.',
  };
}

async function holidayDatesForContract(db: TaxiDb, contract: Record<string, any>): Promise<Set<string>> {
  const calendars = (await db.list(COL.schoolCalendars)).map((row) => row.data);
  const dates = new Set<string>();
  for (const cal of calendars) {
    const byContract = cal.contractId && cal.contractId === contract.contractId;
    const bySchool =
      cal.schoolName &&
      contract.schoolName &&
      String(cal.schoolName).toLowerCase() === String(contract.schoolName).toLowerCase();
    if (!byContract && !bySchool) continue;
    for (const d of Array.isArray(cal.dates) ? cal.dates : []) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(d))) dates.add(String(d));
    }
  }
  return dates;
}

export async function recordSchoolAttendance(db: TaxiDb, operatorUid: string, contractId: string, body: Record<string, any>) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid || contract.status !== 'ACTIVE') {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'No active school contract for this driver.');
  }
  const event = String(body.event || '');
  if (!['PICKUP', 'DROPOFF'].includes(event)) throw new TaxiError(400, 'BAD_EVENT', 'Record pickup or drop-off.');
  const attendanceDate =
    body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) ? String(body.date) : todayIsoDate();
  const holidays = await holidayDatesForContract(db, contract);
  if (holidays.has(attendanceDate)) {
    throw new TaxiError(409, 'HOLIDAY', 'This date is a school holiday on the calendar. Attendance was not recorded.');
  }
  const prior = (await db.list(COL.attendance, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.kind === 'SCHOOL' && row.event === event && String(row.date || '') === attendanceDate);
  if (prior.length) {
    throw new TaxiError(409, 'ALREADY_RECORDED', 'This school attendance event is already recorded for that date. A PIN is not reusable proof of a second handover.');
  }
  const attendanceId = id('att');
  const record = {
    attendanceId,
    contractId,
    kind: 'SCHOOL',
    event,
    date: attendanceDate,
    operatorUid,
    learnerFirstName: contract.learnerFirstName,
    at: now(),
    pinVerified: true,
    pinId: null as string | null,
    verifiedBy: null as string | null,
    verifiedAt: null as number | null,
    note: 'Attendance is the operator record after daily PIN check. The PIN itself is not proof of attendance.',
  };
  const verified = await verifyAndConsumeSchoolDailyPin(
    db,
    operatorUid,
    contract,
    { ...body, date: attendanceDate },
    record
  );
  record.pinId = verified.pinId;
  record.verifiedBy = verified.verifiedBy;
  record.verifiedAt = verified.verifiedAt;
  await notify(db, contract.parentUid, event === 'PICKUP' ? 'LEARNER_COLLECTED' : 'LEARNER_DROPPED', event === 'PICKUP' ? 'Learner collected' : 'Learner dropped off', `${contract.learnerFirstName} · ${event.toLowerCase()} recorded by the assigned driver.`);
  return record;
}

export async function reportSchoolAbsence(db: TaxiDb, parentUid: string, contractId: string, body: Record<string, any>) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.parentUid !== parentUid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You can only report absence on your own school contract.');
  }
  if (contract.status !== 'ACTIVE') {
    throw new TaxiError(409, 'NOT_ACTIVE', 'Absence can only be reported on an active school contract.');
  }
  const date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new TaxiError(400, 'BAD_DATE', 'Provide an absence date as YYYY-MM-DD.');
  }
  const reason = String(body.reason || '').trim().slice(0, 400);
  if (!reason) throw new TaxiError(400, 'MISSING_FIELD', 'An absence reason is required.');
  const absenceId = id('abs');
  const record = {
    absenceId,
    contractId,
    kind: 'SCHOOL',
    parentUid,
    operatorUid: contract.operatorUid,
    learnerFirstName: contract.learnerFirstName,
    schoolName: contract.schoolName,
    date,
    reason,
    createdAt: now(),
  };
  await db.set(COL.absences, absenceId, record);
  await notify(
    db,
    contract.operatorUid,
    'SCHOOL_ABSENCE',
    'Learner absence reported',
    `${contract.learnerFirstName} · ${date}: ${reason}. In-app only — push delivery is not configured.`
  );
  return record;
}

export async function schoolContractHistory(db: TaxiDb, uid: string, contractId: string) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract) throw new TaxiError(404, 'CONTRACT_NOT_FOUND', 'School contract not found.');
  if (contract.parentUid !== uid && contract.operatorUid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot view boarding history for this contract.');
  }
  const attendance = (await db.list(COL.attendance, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.kind === 'SCHOOL')
    .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
  const absences = (await db.list(COL.absences, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId)
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  return {
    contractId,
    learnerFirstName: contract.learnerFirstName,
    schoolName: contract.schoolName,
    status: contract.status,
    attendance,
    absences,
  };
}

export async function schoolDailyManifest(db: TaxiDb, operatorUid: string, date?: string) {
  const travelDate = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayIsoDate();
  const weekday = weekdayCode(travelDate);
  const absences = (await db.list(COL.absences, { field: 'operatorUid', value: operatorUid }))
    .map((row) => row.data)
    .filter((row) => row.operatorUid === operatorUid && row.date === travelDate);
  const absentContractIds = new Set(absences.map((row) => row.contractId));
  const contracts = (await db.list(COL.schoolContracts, { field: 'operatorUid', value: operatorUid }))
    .map((row) => row.data)
    .filter((row) => row.operatorUid === operatorUid && row.status === 'ACTIVE')
    .filter((row) => !Array.isArray(row.days) || row.days.includes(weekday) || !row.days?.length);
  const holidayExcluded: Array<Record<string, any>> = [];
  const activeForDay: Array<Record<string, any>> = [];
  for (const row of contracts) {
    const holidays = await holidayDatesForContract(db, row);
    if (holidays.has(travelDate)) {
      holidayExcluded.push({
        contractId: row.contractId,
        learnerFirstName: row.learnerFirstName,
        schoolName: row.schoolName,
        reason: 'HOLIDAY',
      });
      continue;
    }
    activeForDay.push(row);
  }
  const learners = activeForDay
    .filter((row) => !absentContractIds.has(row.contractId))
    .map((row) => ({
      contractId: row.contractId,
      learnerFirstName: row.learnerFirstName,
      schoolName: row.schoolName,
      grade: row.grade || '',
      pickupArea: row.pickupArea,
      dropoffArea: row.dropoffArea,
      direction: row.direction,
      morningTime: row.morningTime || '',
      afternoonTime: row.afternoonTime || '',
      plan: row.plan,
      paymentLabel: paymentLabel(row.paymentStatus),
    }));
  return {
    date: travelDate,
    weekday,
    learners,
    absent: absences.map((row) => ({
      absenceId: row.absenceId,
      contractId: row.contractId,
      learnerFirstName: row.learnerFirstName,
      reason: row.reason,
      date: row.date,
    })),
    holidayExcluded,
    note: 'First-name only. Holiday calendar dates are excluded — no silent pickups. Authorised collection uses the parent pickup code. Separate OTP SMS is not configured.',
  };
}

function publicWorkRequest(request: Record<string, any>) {
  return {
    requestId: request.requestId,
    status: request.status,
    employerId: request.employerId || null,
    employerName: request.employerName,
    workplace: request.workplace,
    pickupArea: request.pickupArea,
    shift: request.shift,
    days: request.days,
    direction: request.direction,
    startTime: request.startTime || '',
    endTime: request.endTime || '',
    plan: request.plan,
    employeeCount: request.employeeCount,
    paymentModel: request.paymentModel || 'EMPLOYEE_PAID',
    paymentModelLabel: paymentModelLabel(request.paymentModel),
  };
}

export async function saveEmployer(db: TaxiDb, uid: string, body: Record<string, any>) {
  const businessName = String(body.businessName || body.employerName || '').trim();
  if (!businessName) throw new TaxiError(400, 'MISSING_FIELD', 'Business name is required.');
  const evidence = requireEmployerConsentEvidence(uid, { ...body, businessName });
  const employerId = id('emp');
  const employer = {
    employerId,
    ownerUid: uid,
    businessName: businessName.slice(0, 120),
    registrationNumber: String(body.registrationNumber || '').trim().slice(0, 40),
    employerAuthorityConsent: true,
    employerAuthorityConsentAt: evidence.consentedAt,
    authorisedName: evidence.authorisedName,
    authorityRole: evidence.authorityRole,
    consentVersion: evidence.consentVersion,
    createdAt: now(),
  };
  await db.set(COL.employers, employerId, employer);
  const consent = await recordWorkConsent(db, uid, employerId, evidence);
  return { ...employer, consentId: consent.consentId, consentNote: 'A checkbox alone is not legal proof of employer authority.' };
}

export async function myEmployers(db: TaxiDb, uid: string) {
  return (await db.list(COL.employers, { field: 'ownerUid', value: uid })).map((row) => row.data).filter((row) => row.ownerUid === uid);
}

export async function myWorkRequests(db: TaxiDb, uid: string) {
  return (await db.list(COL.workRequests, { field: 'requesterUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.requesterUid === uid)
    .map((row) => ({
      ...publicWorkRequest(row),
      contractId: row.contractId || null,
      createdAt: row.createdAt,
    }));
}

export async function createWorkRequest(db: TaxiDb, uid: string, body: Record<string, any>) {
  await assertPassengerNotSuspended(db, uid);
  let employerName = String(body.employerName || '').trim();
  let employerId = body.employerId ? String(body.employerId) : '';
  if (employerId) {
    const employer = await db.get(COL.employers, employerId);
    if (!employer || employer.ownerUid !== uid) {
      throw new TaxiError(403, 'NOT_YOUR_EMPLOYER', 'That employer profile is not on your account.');
    }
    if (!workConsentIsActive(employer)) {
      throw new TaxiError(409, 'CONSENT_REVOKED', 'Employer authority is revoked. A work request was not created.');
    }
    employerName = employer.businessName;
  }
  if (!employerName || !body.workplace || !body.pickupArea) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Employer, workplace and pickup area are required.');
  }
  if (!['WEEKLY', 'MONTHLY'].includes(body.plan)) throw new TaxiError(400, 'BAD_PLAN', 'Choose a weekly or monthly plan.');
  const paymentModel = normalizeWorkPaymentModel(body.paymentModel);
  const requestId = id('wrq');
  const request = {
    requestId,
    status: 'OPEN',
    requesterUid: uid,
    employerId: employerId || null,
    employerName: employerName.slice(0, 120),
    workplace: String(body.workplace).slice(0, 160),
    pickupArea: String(body.pickupArea).slice(0, 160),
    shift: body.shift || 'DAY',
    days: Array.isArray(body.days) && body.days.length ? body.days.map((d: any) => String(d).toUpperCase().slice(0, 3)) : ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    direction: body.direction || 'BOTH',
    startTime: body.startTime || '',
    endTime: body.endTime || '',
    plan: body.plan,
    employeeCount: Math.max(1, Number(body.employeeCount || body.headcount || 1)),
    group: body.group === true || Math.max(1, Number(body.employeeCount || body.headcount || 1)) > 1,
    paymentModel,
    createdAt: now(),
  };
  await db.set(COL.workRequests, requestId, request);
  return publicWorkRequest(request);
}

export async function acceptWorkRequest(db: TaxiDb, operatorUid: string, requestId: string, priceCents: number) {
  const operator = await db.get(COL.operators, operatorUid);
  if (operator?.accountStatus !== 'ACTIVE' || !(operator.servicesApproved || []).includes('WORK')) {
    throw new TaxiError(403, 'NOT_WORK_DRIVER', 'School or local approval does not approve you for work transport.');
  }
  const result = await db.transact(async (tx) => {
    const request = await tx.get(COL.workRequests, requestId);
    if (!request || request.status !== 'OPEN') throw new TaxiError(409, 'ALREADY_TAKEN', 'This work request is no longer open.');
    request.status = 'PROPOSED';
    request.operatorUid = operatorUid;
    const contractId = id('wct');
    const draft = {
      contractId,
      requestId,
      kind: 'WORK',
      status: 'PROPOSED',
      requesterUid: request.requesterUid,
      operatorUid,
      employerId: request.employerId || null,
      employerName: request.employerName,
      workplace: request.workplace,
      pickupArea: request.pickupArea,
      shift: request.shift,
      days: request.days,
      direction: request.direction,
      startTime: request.startTime || '',
      endTime: request.endTime || '',
      plan: request.plan,
      employeeCount: request.employeeCount,
      paymentModel: request.paymentModel || 'EMPLOYEE_PAID',
      priceCents: Number(priceCents || 0),
      paymentStatus: 'PENDING',
      createdAt: now(),
    };
    request.contractId = contractId;
    tx.set(COL.workRequests, requestId, request);
    tx.set(COL.workContracts, contractId, draft);
    return {
      ...draft,
      paymentLabel: paymentLabel('PENDING'),
      paymentModelLabel: paymentModelLabel(draft.paymentModel),
    };
  });
  await notify(db, result.requesterUid, 'WORK_PROPOSED', 'Work transport offer', 'An approved work driver proposed a contract. Confirm it before the arrangement starts. Payment is still pending.');
  return result;
}

export async function confirmWorkContract(db: TaxiDb, uid: string, contractId: string) {
  const contract = await db.get(COL.workContracts, contractId);
  if (!contract || contract.requesterUid !== uid) throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot confirm this work contract.');
  if (contract.status !== 'PROPOSED') throw new TaxiError(409, 'NOT_PROPOSED', 'This contract is not waiting for confirmation.');
  const code = randomBytes(3).toString('hex').toUpperCase();
  contract.status = 'ACTIVE';
  contract.paymentStatus = 'DUE';
  contract.boardingCodeHash = hash(code);
  contract.confirmedAt = now();
  await db.set(COL.workContracts, contractId, contract);
  await notify(db, contract.operatorUid, 'WORK_CONFIRMED', 'Work transport confirmed', 'The contract is active. Payment is due, not received.');
  return {
    contractId,
    status: 'ACTIVE',
    paymentStatus: 'DUE',
    paymentLabel: paymentLabel('DUE'),
    paymentModel: contract.paymentModel || 'EMPLOYEE_PAID',
    paymentModelLabel: paymentModelLabel(contract.paymentModel),
    shift: contract.shift,
    workplace: contract.workplace,
    boardingCode: code,
    note: 'Show the boarding code (or its QR) to the assigned driver. paymentModel is an arrangement label only — no PSP settlement.',
  };
}

export async function recordWorkAttendance(db: TaxiDb, operatorUid: string, contractId: string, body: Record<string, any>) {
  const contract = await db.get(COL.workContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid || contract.status !== 'ACTIVE') {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'No active work contract for this driver.');
  }
  const event = String(body.event || '');
  if (!['PICKUP', 'DROPOFF'].includes(event)) throw new TaxiError(400, 'BAD_EVENT', 'Record pickup or drop-off.');
  const attendanceDate =
    body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) ? String(body.date) : todayIsoDate();
  const prior = (await db.list(COL.attendance, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.kind === 'WORK' && row.event === event && String(row.date || '') === attendanceDate);
  if (prior.length) {
    throw new TaxiError(409, 'ALREADY_RECORDED', 'This work attendance event is already recorded for that date.');
  }
  const attendanceId = id('att');
  const record = {
    attendanceId,
    contractId,
    date: attendanceDate,
    kind: 'WORK',
    event,
    operatorUid,
    workplace: contract.workplace,
    at: now(),
    pinVerified: true,
    note: 'Attendance is the operator record after PIN check. The PIN itself is not proof of attendance.',
  };
  await db.transact(async (tx) => {
    const live = await tx.get(COL.workContracts, contractId);
    if (!live || live.operatorUid !== operatorUid || live.status !== 'ACTIVE') {
      throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'No active work contract for this driver.');
    }
    if (live.employerId) {
      const employer = await tx.get(COL.employers, live.employerId);
      if (!workConsentIsActive(employer)) {
        throw new TaxiError(409, 'CONSENT_REVOKED', 'Employer authority is revoked. Work attendance was not recorded.');
      }
    }
    if (!live.boardingCodeHash || !body.code || hash(String(body.code).toUpperCase()) !== live.boardingCodeHash) {
      throw new TaxiError(403, 'BAD_CODE', 'The boarding code does not match. Attendance was not recorded.');
    }
    tx.set(COL.attendance, attendanceId, record);
  });
  await notify(db, contract.requesterUid, event === 'PICKUP' ? 'WORK_PICKUP' : 'WORK_DROPOFF', event === 'PICKUP' ? 'Work pickup recorded' : 'Work drop-off recorded', `${contract.workplace} · ${event.toLowerCase()}.`);
  return record;
}

export async function myRecurring(db: TaxiDb, uid: string) {
  const school = (await db.list(COL.schoolContracts, { field: 'parentUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.parentUid === uid)
    .map((row) => {
      const copy: Record<string, any> = {
        ...row,
        pickupCodeHash: undefined,
        paymentLabel: paymentLabel(row.paymentStatus),
      };
      delete copy.pickupCodeHash;
      return copy;
    });
  const work = (await db.list(COL.workContracts, { field: 'requesterUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.requesterUid === uid)
    .map((row) => {
      const copy: Record<string, any> = {
        ...row,
        paymentLabel: paymentLabel(row.paymentStatus),
        paymentModel: row.paymentModel || 'EMPLOYEE_PAID',
        paymentModelLabel: paymentModelLabel(row.paymentModel),
      };
      delete copy.boardingCodeHash;
      return copy;
    });
  return { school, work };
}

export async function adminContractSummaries(db: TaxiDb) {
  const school = (await db.list(COL.schoolContracts)).map((row) => ({
    contractId: row.data.contractId,
    kind: 'SCHOOL',
    schoolName: row.data.schoolName,
    learnerFirstName: row.data.learnerFirstName,
    status: row.data.status,
    plan: row.data.plan,
    paymentLabel: paymentLabel(row.data.paymentStatus),
    independentlyVerified: false,
    paymentRecordedAt: row.data.paymentRecordedAt || null,
    paymentRecordedBy: row.data.paymentRecordedBy || null,
    paymentAmountCents: row.data.paymentAmountCents ?? row.data.priceCents ?? null,
  }));
  const work = (await db.list(COL.workContracts)).map((row) => ({
    contractId: row.data.contractId,
    kind: 'WORK',
    employerName: row.data.employerName,
    status: row.data.status,
    plan: row.data.plan,
    paymentModel: row.data.paymentModel || 'EMPLOYEE_PAID',
    paymentModelLabel: paymentModelLabel(row.data.paymentModel),
    paymentLabel: paymentLabel(row.data.paymentStatus),
  }));
  return { school, work };
}

/** Group operator-scoped bookings for driver Bookings desk. Overlap across paid/unpaid vs confirmed is intentional. */
export function groupBookingsByStatus(bookings: Record<string, any>[]) {
  const statusOf = (row: Record<string, any>) => String(row.status || '').toUpperCase();
  const cashReported = (row: Record<string, any>) =>
    row.cashStatus === 'CASH_COLLECTED_DRIVER_REPORTED' || row.cashStatus === 'CASH_RECORDED_BY_DRIVER';
  const pending = bookings.filter((row) => ['REQUESTED', 'PENDING_APPROVAL'].includes(statusOf(row)));
  const confirmed = bookings.filter((row) =>
    ['CONFIRMED', 'AWAITING_CASH_AT_BOARDING', 'BOARDING', 'SEATS_HELD'].includes(statusOf(row))
  );
  const paid = bookings.filter(
    (row) => cashReported(row) && !['CANCELLED', 'DECLINED', 'EXPIRED'].includes(statusOf(row))
  );
  const unpaid = bookings.filter(
    (row) =>
      !cashReported(row) &&
      ['CONFIRMED', 'AWAITING_CASH_AT_BOARDING', 'BOARDING', 'SEATS_HELD', 'BOARDED'].includes(statusOf(row))
  );
  const boarded = bookings.filter((row) => ['BOARDED', 'DEPARTED', 'COMPLETED'].includes(statusOf(row)));
  const cancelled = bookings.filter((row) =>
    ['CANCELLED', 'DECLINED', 'EXPIRED', 'MISSED_DEPARTURE'].includes(statusOf(row))
  );
  return { pending, confirmed, paid, unpaid, boarded, cancelled };
}

export async function myWorkspace(db: TaxiDb, uid: string) {
  const operator = await db.get(COL.operators, uid);
  const vehicles = await listOperatorVehicles(db, uid);
  const inbox = await driverInbox(db, uid);
  const departures = (await db.list(COL.departures, { field: 'operatorUid', value: uid })).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    departureId: row.departureId,
    serviceType: row.serviceType,
    origin: row.origin,
    destination: row.destination,
    departureTime: row.departureTime,
    travelDate: row.travelDate,
    status: row.status,
    acceptedSeatCount: row.acceptedSeatCount || 0,
    seatCount: Array.isArray(row.seats) ? row.seats.length : 0,
    farePerPassengerCents: row.farePerPassengerCents || 0,
  }));
  const bookings = (await db.list(COL.bookings, { field: 'operatorUid', value: uid })).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => {
    const copy: Record<string, any> = { ...row, cashLabel: cashLabel(row.cashStatus) };
    delete copy.tokenHash;
    delete copy.ticketToken;
    return copy;
  });
  const bookingsByStatus = groupBookingsByStatus(bookings);
  const school = (await db.list(COL.schoolContracts, { field: 'operatorUid', value: uid })).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    contractId: row.contractId,
    status: row.status,
    schoolName: row.schoolName,
    grade: row.grade || '',
    learnerFirstName: row.learnerFirstName,
    pickupArea: row.pickupArea,
    dropoffArea: row.dropoffArea,
    days: row.days || [],
    morningTime: row.morningTime || '',
    afternoonTime: row.afternoonTime || '',
    plan: row.plan,
    direction: row.direction,
    paymentStatus: row.paymentStatus,
    paymentLabel: paymentLabel(row.paymentStatus),
  }));
  const work = (await db.list(COL.workContracts, { field: 'operatorUid', value: uid })).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    contractId: row.contractId,
    status: row.status,
    employerName: row.employerName,
    workplace: row.workplace,
    pickupArea: row.pickupArea,
    shift: row.shift,
    days: row.days || [],
    startTime: row.startTime || '',
    endTime: row.endTime || '',
    plan: row.plan,
    employeeCount: row.employeeCount,
    paymentModel: row.paymentModel || 'EMPLOYEE_PAID',
    paymentModelLabel: paymentModelLabel(row.paymentModel),
    paymentStatus: row.paymentStatus,
    paymentLabel: paymentLabel(row.paymentStatus),
  }));
  const billing = operator ? await billingFor(db, uid) : [];
  const eligibility = operator ? await explainOnlineEligibility(db, uid) : null;
  const fleetInvitations = operator ? await listPendingFleetInvitations(db, uid) : [];
  return {
    operator: operator ? publicOperator(operator) : null,
    vehicles: vehicles.map((row) => ({
      ...row,
      freshCertified: row.freshCertified === true && row.operatingStatus === 'FRESH_CERTIFIED',
      certificateLabel:
        row.freshCertified === true && row.operatingStatus === 'FRESH_CERTIFIED'
          ? 'Fresh Certified'
          : 'Inspection required',
      assignmentStatus: row.assignmentStatus || (row.ownedByCaller === false ? 'ACTIVE' : null),
      assignedByFleetId: row.assignedByFleetId || null,
      ownedByCaller: row.ownedByCaller !== false,
    })),
    inbox,
    departures,
    bookings,
    bookingsByStatus,
    school,
    work,
    billing,
    eligibility,
    fleetInvitations,
  };
}

// ─── Work employee invitations ───────────────────────────────────────────────

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COMPLAINT_CATEGORIES = [
  'PASSENGER',
  'DRIVER',
  'FLEET',
  'VEHICLE',
  'LOCAL',
  'LONG_DISTANCE',
  'SCHOOL',
  'WORK',
  'PAYMENT',
  'BOARDING',
  'SAFETY',
  'OTHER',
] as const;
const COMPLAINT_STATUSES = ['OPEN', 'ASSIGNED', 'INVESTIGATING', 'RESOLVED', 'CLOSED'] as const;

function clipStr(value: unknown, max: number) {
  return String(value ?? '').trim().slice(0, max);
}

function maskEmail(email: string | null | undefined) {
  const v = String(email || '').trim();
  if (!v || !v.includes('@')) return v ? '***' : null;
  const [user, domain] = v.split('@');
  const u = user.length <= 2 ? `${user[0] || '*'}*` : `${user.slice(0, 2)}***`;
  return `${u}@${domain}`;
}

function maskPhone(phone: string | null | undefined) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return digits ? '***' : null;
  return `***${digits.slice(-4)}`;
}

function publicInvite(row: Record<string, any>) {
  return {
    invitationId: row.invitationId,
    employerId: row.employerId,
    status: row.status,
    intendedName: row.intendedName || '',
    intendedEmailMasked: maskEmail(row.intendedEmail),
    intendedPhoneMasked: maskPhone(row.intendedPhone),
    expiresAt: row.expiresAt || null,
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt || null,
    employeeUid: row.employeeUid || null,
  };
}

function publicEmployee(row: Record<string, any>) {
  return {
    employeeId: row.employeeId,
    employerId: row.employerId,
    employeeUid: row.employeeUid,
    name: row.name || '',
    emailMasked: maskEmail(row.email),
    phoneMasked: maskPhone(row.phone),
    status: row.status,
    routeId: row.routeId || null,
    shift: row.shift || null,
    seatLabel: row.seatLabel || null,
    invitationId: row.invitationId || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt || null,
  };
}

async function requireEmployerOwner(db: TaxiDb, uid: string, employerId: string) {
  const employer = await db.get(COL.employers, employerId);
  if (!employer || employer.ownerUid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_EMPLOYER', 'That employer profile is not on your account.');
  }
  return employer;
}

export async function inviteWorkEmployee(db: TaxiDb, ownerUid: string, body: Record<string, any>) {
  const employerId = clipStr(body.employerId, 80);
  if (!employerId) throw new TaxiError(400, 'MISSING_FIELD', 'employerId is required.');
  const employer = await requireEmployerOwner(db, ownerUid, employerId);
  const email = clipStr(body.email, 120).toLowerCase();
  const phone = clipStr(body.phone, 20).replace(/\s/g, '');
  const name = clipStr(body.name || body.fullName, 120);
  if (!email && !phone) throw new TaxiError(400, 'MISSING_FIELD', 'Employee email or phone is required.');
  if (!name) throw new TaxiError(400, 'MISSING_FIELD', 'Employee name is required.');

  const invitationId = id('wei');
  const rawToken = randomBytes(24).toString('hex');
  const invitation: Record<string, any> = {
    invitationId,
    employerId,
    ownerUid,
    intendedName: name,
    intendedEmail: email || null,
    intendedPhone: phone || null,
    status: 'INVITED',
    tokenHash: hash(rawToken),
    expiresAt: now() + INVITE_TTL_MS,
    createdAt: now(),
    employeeUid: null as string | null,
    acceptedAt: null as number | null,
  };
  const delivery = await deliverWorkInvite({
    invitationId,
    inviteCode: rawToken,
    phone: phone || null,
    email: email || null,
    employerName: employer.businessName,
    expiresAt: invitation.expiresAt,
  });
  invitation.deliveryStatus = delivery.deliveryStatus;
  invitation.smsDelivery = delivery.smsDelivery;
  invitation.emailDelivery = delivery.emailDelivery;
  invitation.emailState = delivery.emailState;
  invitation.deliveryAttempts = delivery.attempts.map((a) => ({
    channel: a.channel,
    toMasked: a.toMasked,
    status: a.result.status,
    provider: a.result.provider,
    evidence: a.result.evidence,
    providerConfirmation: a.result.providerConfirmation || null,
  }));
  await db.set(COL.workEmployeeInvitations, invitationId, invitation);
  await audit(db, ownerUid, 'WORK_EMPLOYEE_INVITED', {
    invitationId,
    employerId,
    intendedEmailMasked: maskEmail(email),
    intendedPhoneMasked: maskPhone(phone),
    deliveryStatus: delivery.deliveryStatus,
  });

  // Pilot honesty: return plaintext inviteCode once-on-create. Never claim DELIVERED.
  return {
    ...publicInvite(invitation),
    employerName: employer.businessName,
    inviteCode: rawToken,
    deliveryStatus: delivery.deliveryStatus,
    pushDelivery: 'UNAVAILABLE',
    emailDelivery: delivery.emailDelivery,
    emailState: delivery.emailState,
    smsDelivery: delivery.smsDelivery,
    note: delivery.note,
  };
}

export async function listWorkEmployeeInvitations(db: TaxiDb, ownerUid: string, employerId?: string) {
  let employerIds: string[] = [];
  if (employerId) {
    await requireEmployerOwner(db, ownerUid, employerId);
    employerIds = [employerId];
  } else {
    employerIds = (await myEmployers(db, ownerUid)).map((e) => e.employerId);
  }
  const idSet = new Set(employerIds);
  const rows = (await db.list(COL.workEmployeeInvitations))
    .map((row) => row.data)
    .filter((row) => idSet.has(row.employerId))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map((row) => {
      if (row.status === 'INVITED' && row.expiresAt && row.expiresAt < now()) {
        return { ...row, status: 'EXPIRED' };
      }
      return row;
    })
    .map(publicInvite);
  return { invitations: rows };
}

export async function resendWorkEmployeeInvitation(db: TaxiDb, ownerUid: string, invitationId: string) {
  const invitation = await db.get(COL.workEmployeeInvitations, invitationId);
  if (!invitation) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
  await requireEmployerOwner(db, ownerUid, invitation.employerId);
  if (invitation.status === 'ACCEPTED') {
    throw new TaxiError(409, 'INVITE_CONSUMED', 'Accepted invitations cannot be resent.');
  }
  if (invitation.status === 'REVOKED') {
    throw new TaxiError(409, 'INVITE_REVOKED', 'Revoked invitations cannot be resent. Create a new invite.');
  }
  const rawToken = randomBytes(24).toString('hex');
  invitation.tokenHash = hash(rawToken);
  invitation.status = 'INVITED';
  invitation.expiresAt = now() + INVITE_TTL_MS;
  invitation.resentAt = now();
  invitation.priorTokenInvalidatedAt = now();
  const employer = await db.get(COL.employers, invitation.employerId);
  const delivery = await deliverWorkInvite({
    invitationId,
    inviteCode: rawToken,
    phone: invitation.intendedPhone || null,
    email: invitation.intendedEmail || null,
    employerName: employer?.businessName,
    expiresAt: invitation.expiresAt,
  });
  invitation.deliveryStatus = delivery.deliveryStatus;
  invitation.smsDelivery = delivery.smsDelivery;
  invitation.emailDelivery = delivery.emailDelivery;
  invitation.emailState = delivery.emailState;
  invitation.deliveryAttempts = delivery.attempts.map((a) => ({
    channel: a.channel,
    toMasked: a.toMasked,
    status: a.result.status,
    provider: a.result.provider,
    evidence: a.result.evidence,
    providerConfirmation: a.result.providerConfirmation || null,
  }));
  await db.set(COL.workEmployeeInvitations, invitationId, invitation);
  await audit(db, ownerUid, 'WORK_EMPLOYEE_INVITE_RESENT', {
    invitationId,
    employerId: invitation.employerId,
    deliveryStatus: delivery.deliveryStatus,
  });
  return {
    ...publicInvite(invitation),
    inviteCode: rawToken,
    deliveryStatus: delivery.deliveryStatus,
    pushDelivery: 'UNAVAILABLE',
    emailDelivery: delivery.emailDelivery,
    smsDelivery: delivery.smsDelivery,
    note: `New invite code invalidates the previous token. ${delivery.note}`,
  };
}

export async function revokeWorkEmployeeInvitation(db: TaxiDb, ownerUid: string, invitationId: string) {
  const invitation = await db.get(COL.workEmployeeInvitations, invitationId);
  if (!invitation) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
  await requireEmployerOwner(db, ownerUid, invitation.employerId);
  if (invitation.status === 'ACCEPTED') {
    throw new TaxiError(409, 'INVITE_CONSUMED', 'Accepted invitations cannot be revoked. Deactivate the employee instead.');
  }
  invitation.status = 'REVOKED';
  invitation.revokedAt = now();
  // Keep tokenHash so claim can return INVITE_REVOKED (not a silent not-found).
  await db.set(COL.workEmployeeInvitations, invitationId, invitation);
  await audit(db, ownerUid, 'WORK_EMPLOYEE_INVITE_REVOKED', { invitationId, employerId: invitation.employerId });
  return publicInvite(invitation);
}

export async function claimWorkEmployeeInvitation(
  db: TaxiDb,
  employeeUid: string,
  body: Record<string, any>
) {
  await assertPassengerNotSuspended(db, employeeUid);
  const token = String(body.token || body.inviteCode || '').trim();
  if (token.length < 20) throw new TaxiError(400, 'BAD_TOKEN', 'A valid invite token is required.');
  const tokenHash = hash(token);
  const invitation = (await db.list(COL.workEmployeeInvitations, { field: 'tokenHash', value: tokenHash }))
    .map((row) => row.data)
    .find((row) => row.tokenHash === tokenHash);
  if (!invitation) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation token is invalid, used or unknown.');

  if (invitation.status === 'ACCEPTED' && invitation.employeeUid === employeeUid) {
    const existing = (await db.list(COL.workEmployees, { field: 'employerId', value: invitation.employerId }))
      .map((row) => row.data)
      .find((row) => row.employerId === invitation.employerId && row.employeeUid === employeeUid);
    return {
      invitationId: invitation.invitationId,
      employerId: invitation.employerId,
      employeeId: existing?.employeeId || invitation.employeeId || null,
      status: 'ACCEPTED',
      idempotent: true,
      note: 'Already linked to this employer.',
    };
  }
  if (invitation.status === 'REVOKED') {
    throw new TaxiError(409, 'INVITE_REVOKED', 'This invitation was revoked.');
  }
  if (invitation.status === 'ACCEPTED') {
    throw new TaxiError(409, 'INVITE_CONSUMED', 'This invitation was already accepted by another account.');
  }
  if (invitation.expiresAt && invitation.expiresAt < now()) {
    invitation.status = 'EXPIRED';
    await db.set(COL.workEmployeeInvitations, invitation.invitationId, invitation);
    throw new TaxiError(410, 'INVITE_EXPIRED', 'This work employee invitation has expired.');
  }
  if (invitation.status !== 'INVITED') {
    throw new TaxiError(409, 'INVITE_CONSUMED', 'This invitation cannot be claimed.');
  }

  const claimEmail = clipStr(body.email, 120).toLowerCase();
  if (invitation.intendedEmail) {
    const matchEmail = claimEmail || '';
    if (matchEmail && matchEmail !== invitation.intendedEmail) {
      throw new TaxiError(403, 'NOT_YOUR_INVITE', 'Email does not match this invitation.');
    }
  }

  const already = (await db.list(COL.workEmployees, { field: 'employerId', value: invitation.employerId }))
    .map((row) => row.data)
    .find((row) => row.employerId === invitation.employerId && row.employeeUid === employeeUid && row.status !== 'DEACTIVATED');
  if (already) {
    invitation.status = 'ACCEPTED';
    invitation.employeeUid = employeeUid;
    invitation.acceptedAt = now();
    invitation.employeeId = already.employeeId;
    await db.set(COL.workEmployeeInvitations, invitation.invitationId, invitation);
    return {
      invitationId: invitation.invitationId,
      employerId: invitation.employerId,
      employeeId: already.employeeId,
      status: 'ACCEPTED',
      idempotent: true,
      note: 'Already linked to this employer.',
    };
  }

  const employeeId = id('wem');
  const employee = {
    employeeId,
    employerId: invitation.employerId,
    employeeUid,
    name: invitation.intendedName,
    email: invitation.intendedEmail || claimEmail || null,
    phone: invitation.intendedPhone || null,
    status: 'ACTIVE',
    routeId: null as string | null,
    shift: null as string | null,
    seatLabel: null as string | null,
    invitationId: invitation.invitationId,
    createdAt: now(),
    updatedAt: now(),
  };
  invitation.status = 'ACCEPTED';
  invitation.employeeUid = employeeUid;
  invitation.acceptedAt = now();
  invitation.employeeId = employeeId;
  // Keep tokenHash so the same employee can idempotently replay claim; other uids hit INVITE_CONSUMED.
  await db.set(COL.workEmployees, employeeId, employee);
  await db.set(COL.workEmployeeInvitations, invitation.invitationId, invitation);
  await audit(db, employeeUid, 'WORK_EMPLOYEE_INVITE_CLAIMED', {
    invitationId: invitation.invitationId,
    employerId: invitation.employerId,
    employeeId,
  });
  const employer = await db.get(COL.employers, invitation.employerId);
  if (employer?.ownerUid) {
    await notify(
      db,
      employer.ownerUid,
      'WORK_EMPLOYEE_JOINED',
      'Employee accepted invite',
      `${employee.name || 'An employee'} accepted your work transport invitation.`
    );
  }
  return {
    invitationId: invitation.invitationId,
    employerId: invitation.employerId,
    employeeId,
    status: 'ACCEPTED',
    idempotent: false,
    employee: publicEmployee(employee),
  };
}

export async function myWorkEmployments(db: TaxiDb, employeeUid: string) {
  const rows = (await db.list(COL.workEmployees, { field: 'employeeUid', value: employeeUid }))
    .map((row) => row.data)
    .filter((row) => row.employeeUid === employeeUid)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const employers = (await db.list(COL.employers)).map((row) => row.data);
  return {
    employees: rows.map((row) => {
      const employer = employers.find((e) => e.employerId === row.employerId);
      return {
        ...publicEmployee(row),
        employerName: employer?.businessName || '',
      };
    }),
  };
}

export async function listWorkEmployees(db: TaxiDb, ownerUid: string, employerId?: string) {
  let employerIds: string[] = [];
  if (employerId) {
    await requireEmployerOwner(db, ownerUid, employerId);
    employerIds = [employerId];
  } else {
    employerIds = (await myEmployers(db, ownerUid)).map((e) => e.employerId);
  }
  const idSet = new Set(employerIds);
  const rows = (await db.list(COL.workEmployees))
    .map((row) => row.data)
    .filter((row) => idSet.has(row.employerId))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map(publicEmployee);
  return { employees: rows };
}

export async function patchWorkEmployee(
  db: TaxiDb,
  ownerUid: string,
  employeeId: string,
  body: Record<string, any>
) {
  const employee = await db.get(COL.workEmployees, employeeId);
  if (!employee) throw new TaxiError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found.');
  await requireEmployerOwner(db, ownerUid, employee.employerId);
  if (body.routeId !== undefined) employee.routeId = body.routeId ? clipStr(body.routeId, 80) : null;
  if (body.shift !== undefined) employee.shift = body.shift ? clipStr(body.shift, 40) : null;
  if (body.seatLabel !== undefined) employee.seatLabel = body.seatLabel ? clipStr(body.seatLabel, 40) : null;
  if (body.name !== undefined) employee.name = clipStr(body.name, 120) || employee.name;
  employee.updatedAt = now();
  await db.set(COL.workEmployees, employeeId, employee);
  await audit(db, ownerUid, 'WORK_EMPLOYEE_ASSIGNED', {
    employeeId,
    employerId: employee.employerId,
    routeId: employee.routeId,
    shift: employee.shift,
    seatLabel: employee.seatLabel,
  });
  return publicEmployee(employee);
}

export async function deactivateWorkEmployee(db: TaxiDb, ownerUid: string, employeeId: string) {
  const employee = await db.get(COL.workEmployees, employeeId);
  if (!employee) throw new TaxiError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found.');
  await requireEmployerOwner(db, ownerUid, employee.employerId);
  employee.status = 'DEACTIVATED';
  employee.deactivatedAt = now();
  employee.updatedAt = now();
  await db.set(COL.workEmployees, employeeId, employee);
  await audit(db, ownerUid, 'WORK_EMPLOYEE_DEACTIVATED', {
    employeeId,
    employerId: employee.employerId,
  });
  return publicEmployee(employee);
}

// ─── Admin passengers ────────────────────────────────────────────────────────

function publicAdminPassenger(uid: string, state: Record<string, any> | null, bookingHint: Record<string, any> | null) {
  return {
    uid,
    fullName: state?.fullName || bookingHint?.passengerName || '',
    emailMasked: maskEmail(state?.email),
    phoneMasked: maskPhone(state?.phone),
    status: state?.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE',
    suspendedAt: state?.suspendedAt || null,
    suspendReason: state?.suspendReason || null,
    bookingCount: Number(state?.bookingCount || bookingHint?.bookingCount || 0),
    updatedAt: state?.updatedAt || null,
  };
}

export async function listAdminPassengers(
  db: TaxiDb,
  query: { q?: string; limit?: number; cursor?: string } = {}
) {
  const limit = Math.min(Math.max(Number(query.limit || 50), 1), 100);
  const q = clipStr(query.q, 80).toLowerCase();
  const bookings = (await db.list(COL.bookings)).map((row) => row.data);
  const states = (await db.list(COL.passengerAdminState)).map((row) => row.data);
  const stateByUid = new Map(states.map((s) => [s.uid, s]));
  const bookingByUid = new Map<string, { passengerName?: string; bookingCount: number }>();
  for (const b of bookings) {
    const uid = String(b.passengerUid || '');
    if (!uid) continue;
    const prev = bookingByUid.get(uid) || { passengerName: b.passengerName, bookingCount: 0 };
    prev.bookingCount += 1;
    if (!prev.passengerName && b.passengerName) prev.passengerName = b.passengerName;
    bookingByUid.set(uid, prev);
  }
  const uids = new Set<string>([...bookingByUid.keys(), ...stateByUid.keys()]);
  let rows = Array.from(uids)
    .sort()
    .map((uid) => {
      const state = stateByUid.get(uid) || null;
      const hint = bookingByUid.get(uid) || null;
      if (state) state.bookingCount = hint?.bookingCount || state.bookingCount || 0;
      return publicAdminPassenger(uid, state, hint);
    });
  if (q) {
    rows = rows.filter(
      (row) =>
        row.uid.toLowerCase().includes(q) ||
        String(row.fullName || '')
          .toLowerCase()
          .includes(q) ||
        String(row.emailMasked || '')
          .toLowerCase()
          .includes(q) ||
        String(row.phoneMasked || '').includes(q)
    );
  }
  if (query.cursor) {
    rows = rows.filter((row) => row.uid > String(query.cursor));
  }
  const page = rows.slice(0, limit);
  const nextCursor = page.length === limit ? page[page.length - 1].uid : null;
  return { passengers: page, nextCursor, limit };
}

export async function getAdminPassenger(db: TaxiDb, uid: string) {
  const state = await db.get(COL.passengerAdminState, uid);
  const bookings = (await db.list(COL.bookings, { field: 'passengerUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.passengerUid === uid);
  const hint = {
    passengerName: bookings[0]?.passengerName,
    bookingCount: bookings.length,
  };
  if (!state && bookings.length === 0) {
    throw new TaxiError(404, 'PASSENGER_NOT_FOUND', 'Passenger not found in taxi records.');
  }
  return {
    passenger: publicAdminPassenger(uid, state, hint),
    note: 'Email and phone are partially masked.',
  };
}

export async function suspendAdminPassenger(db: TaxiDb, actorUid: string, uid: string, reason: string) {
  const why = clipStr(reason, 400);
  if (!why) throw new TaxiError(400, 'MISSING_FIELD', 'A suspension reason is required.');
  const existing = (await db.get(COL.passengerAdminState, uid)) || { uid };
  const bookings = (await db.list(COL.bookings, { field: 'passengerUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.passengerUid === uid);
  existing.status = 'SUSPENDED';
  existing.suspendReason = why;
  existing.suspendedAt = now();
  existing.suspendedBy = actorUid;
  existing.reinstatedAt = null;
  existing.reinstateReason = null;
  existing.bookingCount = bookings.length;
  if (!existing.fullName && bookings[0]?.passengerName) existing.fullName = bookings[0].passengerName;
  existing.updatedAt = now();
  await db.set(COL.passengerAdminState, uid, existing);
  await audit(db, actorUid, 'PASSENGER_SUSPENDED', { uid, reason: why });
  await notify(db, uid, 'PASSENGER_SUSPENDED', 'Account suspended', 'Taxi passenger access was suspended by operations. Contact support if this is unexpected.');
  return publicAdminPassenger(uid, existing, { passengerName: existing.fullName, bookingCount: bookings.length });
}

export async function reinstateAdminPassenger(db: TaxiDb, actorUid: string, uid: string, reason: string) {
  const why = clipStr(reason, 400);
  if (!why) throw new TaxiError(400, 'MISSING_FIELD', 'A reinstate reason is required.');
  const existing = await db.get(COL.passengerAdminState, uid);
  if (!existing || existing.status !== 'SUSPENDED') {
    throw new TaxiError(409, 'NOT_SUSPENDED', 'Passenger is not currently suspended.');
  }
  existing.status = 'ACTIVE';
  existing.reinstateReason = why;
  existing.reinstatedAt = now();
  existing.reinstatedBy = actorUid;
  existing.updatedAt = now();
  await db.set(COL.passengerAdminState, uid, existing);
  await audit(db, actorUid, 'PASSENGER_REINSTATED', { uid, reason: why });
  await notify(db, uid, 'PASSENGER_REINSTATED', 'Account reinstated', 'Taxi passenger access was reinstated.');
  return publicAdminPassenger(uid, existing, {
    passengerName: existing.fullName,
    bookingCount: Number(existing.bookingCount || 0),
  });
}

export async function adminPassengerBookings(db: TaxiDb, uid: string) {
  const bookings = (await db.list(COL.bookings, { field: 'passengerUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.passengerUid === uid)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map((row) => ({
      bookingId: row.bookingId,
      reference: row.reference || null,
      status: row.status,
      serviceType: row.serviceType || null,
      origin: row.origin || row.pickup || null,
      destination: row.destination || null,
      travelDate: row.travelDate || null,
      cashStatus: row.cashStatus || null,
      createdAt: row.createdAt || null,
    }));
  return { uid, bookings };
}

export async function adminPassengerAudit(db: TaxiDb, uid: string) {
  const auditRows = (await db.list(COL.audit))
    .map((row) => row.data)
    .filter((row) => {
      const details = row.details || {};
      return (
        row.actorUid === uid ||
        details.uid === uid ||
        details.passengerUid === uid ||
        details.employeeUid === uid
      );
    })
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 100);
  return { uid, audit: auditRows };
}

export async function assertPassengerNotSuspended(db: TaxiDb, uid: string) {
  const state = await db.get(COL.passengerAdminState, uid);
  if (state?.status === 'SUSPENDED') {
    throw new TaxiError(403, 'PASSENGER_SUSPENDED', 'This passenger account is suspended for taxi services.');
  }
}

// ─── Complaints ──────────────────────────────────────────────────────────────

function publicComplaint(row: Record<string, any>, includeNotes = false) {
  const out: Record<string, any> = {
    complaintId: row.complaintId,
    subject: row.subject,
    category: row.category,
    bookingId: row.bookingId || null,
    description: row.description,
    status: row.status,
    reporterUid: row.reporterUid,
    reporterRole: row.reporterRole || null,
    assigneeUid: row.assigneeUid || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt || null,
    resolvedAt: row.resolvedAt || null,
  };
  if (includeNotes) out.notes = Array.isArray(row.notes) ? row.notes : [];
  return out;
}

export async function createComplaint(db: TaxiDb, uid: string, body: Record<string, any>) {
  const subject = clipStr(body.subject, 160);
  const description = clipStr(body.description, 2000);
  const category = String(body.category || 'OTHER').toUpperCase();
  if (!subject || !description) throw new TaxiError(400, 'MISSING_FIELD', 'Subject and description are required.');
  if (!COMPLAINT_CATEGORIES.includes(category as any)) {
    throw new TaxiError(400, 'BAD_CATEGORY', `Category must be one of ${COMPLAINT_CATEGORIES.join(', ')}.`);
  }
  const complaintId = id('cmp');
  const complaint = {
    complaintId,
    subject,
    category,
    description,
    bookingId: body.bookingId ? clipStr(body.bookingId, 80) : null,
    status: 'OPEN',
    reporterUid: uid,
    reporterRole: clipStr(body.reporterRole || 'PASSENGER', 40),
    assigneeUid: null as string | null,
    notes: [] as Array<Record<string, unknown>>,
    createdAt: now(),
    updatedAt: now(),
    resolvedAt: null as number | null,
  };
  await db.set(COL.complaints, complaintId, complaint);
  await audit(db, uid, 'COMPLAINT_CREATED', { complaintId, category });
  return publicComplaint(complaint, true);
}

export async function myComplaints(db: TaxiDb, uid: string) {
  const rows = (await db.list(COL.complaints, { field: 'reporterUid', value: uid }))
    .map((row) => row.data)
    .filter((row) => row.reporterUid === uid)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map((row) => publicComplaint(row, true));
  return { complaints: rows };
}

export async function listAdminComplaints(
  db: TaxiDb,
  query: { status?: string; q?: string; limit?: number } = {}
) {
  const limit = Math.min(Math.max(Number(query.limit || 50), 1), 100);
  const status = query.status ? String(query.status).toUpperCase() : '';
  const q = clipStr(query.q, 80).toLowerCase();
  let rows = (await db.list(COL.complaints))
    .map((row) => row.data)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  if (status) rows = rows.filter((row) => row.status === status);
  if (q) {
    rows = rows.filter(
      (row) =>
        String(row.subject || '')
          .toLowerCase()
          .includes(q) ||
        String(row.complaintId || '')
          .toLowerCase()
          .includes(q) ||
        String(row.category || '')
          .toLowerCase()
          .includes(q) ||
        String(row.reporterUid || '')
          .toLowerCase()
          .includes(q)
    );
  }
  return { complaints: rows.slice(0, limit).map((row) => publicComplaint(row)) };
}

export async function getAdminComplaint(db: TaxiDb, complaintId: string) {
  const complaint = await db.get(COL.complaints, complaintId);
  if (!complaint) throw new TaxiError(404, 'COMPLAINT_NOT_FOUND', 'Complaint not found.');
  return publicComplaint(complaint, true);
}

async function mutateComplaint(
  db: TaxiDb,
  actorUid: string,
  complaintId: string,
  mutator: (c: Record<string, any>) => void,
  action: string,
  notifyReporter?: { type: string; title: string; body: string }
) {
  const complaint = await db.get(COL.complaints, complaintId);
  if (!complaint) throw new TaxiError(404, 'COMPLAINT_NOT_FOUND', 'Complaint not found.');
  mutator(complaint);
  complaint.updatedAt = now();
  await db.set(COL.complaints, complaintId, complaint);
  await audit(db, actorUid, action, { complaintId, status: complaint.status });
  if (notifyReporter && complaint.reporterUid) {
    await notify(db, complaint.reporterUid, notifyReporter.type, notifyReporter.title, notifyReporter.body);
  }
  return publicComplaint(complaint, true);
}

export async function assignComplaint(db: TaxiDb, actorUid: string, complaintId: string, assigneeUid: string) {
  const assignee = clipStr(assigneeUid, 80);
  if (!assignee) throw new TaxiError(400, 'MISSING_FIELD', 'assigneeUid is required.');
  return mutateComplaint(
    db,
    actorUid,
    complaintId,
    (c) => {
      c.assigneeUid = assignee;
      if (c.status === 'OPEN') c.status = 'ASSIGNED';
    },
    'COMPLAINT_ASSIGNED',
    {
      type: 'COMPLAINT_UPDATE',
      title: 'Complaint assigned',
      body: 'Your complaint was assigned for review. Push delivery status is recorded honestly on the notification.',
    }
  );
}

export async function setComplaintStatus(db: TaxiDb, actorUid: string, complaintId: string, status: string) {
  const next = String(status || '').toUpperCase();
  if (!COMPLAINT_STATUSES.includes(next as any)) {
    throw new TaxiError(400, 'BAD_STATUS', `Status must be one of ${COMPLAINT_STATUSES.join(', ')}.`);
  }
  return mutateComplaint(
    db,
    actorUid,
    complaintId,
    (c) => {
      c.status = next;
      if (next === 'RESOLVED' || next === 'CLOSED') c.resolvedAt = now();
    },
    'COMPLAINT_STATUS',
    {
      type: 'COMPLAINT_UPDATE',
      title: 'Complaint status updated',
      body: `Status is now ${next}.`,
    }
  );
}

export async function addComplaintNote(db: TaxiDb, actorUid: string, complaintId: string, note: string) {
  const text = clipStr(note, 1000);
  if (!text) throw new TaxiError(400, 'MISSING_FIELD', 'Note text is required.');
  return mutateComplaint(db, actorUid, complaintId, (c) => {
    const notes = Array.isArray(c.notes) ? c.notes : [];
    notes.push({ noteId: id('cnote'), text, authorUid: actorUid, createdAt: now() });
    c.notes = notes;
  }, 'COMPLAINT_NOTE');
}

export async function resolveComplaint(db: TaxiDb, actorUid: string, complaintId: string, resolution?: string) {
  return mutateComplaint(
    db,
    actorUid,
    complaintId,
    (c) => {
      c.status = 'RESOLVED';
      c.resolvedAt = now();
      c.resolvedBy = actorUid;
      if (resolution) {
        const notes = Array.isArray(c.notes) ? c.notes : [];
        notes.push({
          noteId: id('cnote'),
          text: clipStr(resolution, 1000),
          authorUid: actorUid,
          kind: 'RESOLUTION',
          createdAt: now(),
        });
        c.notes = notes;
      }
    },
    'COMPLAINT_RESOLVED',
    {
      type: 'COMPLAINT_RESOLVED',
      title: 'Complaint resolved',
      body: 'Your complaint was marked resolved. In-app notify only — pushDelivery is recorded on the notification document.',
    }
  );
}

export async function reopenComplaint(db: TaxiDb, actorUid: string, complaintId: string, reason?: string) {
  return mutateComplaint(
    db,
    actorUid,
    complaintId,
    (c) => {
      c.status = 'INVESTIGATING';
      c.resolvedAt = null;
      if (reason) {
        const notes = Array.isArray(c.notes) ? c.notes : [];
        notes.push({
          noteId: id('cnote'),
          text: clipStr(reason, 1000),
          authorUid: actorUid,
          kind: 'REOPEN',
          createdAt: now(),
        });
        c.notes = notes;
      }
    },
    'COMPLAINT_REOPENED',
    {
      type: 'COMPLAINT_UPDATE',
      title: 'Complaint reopened',
      body: 'Your complaint was reopened for further review.',
    }
  );
}

// ─── School holiday calendars ────────────────────────────────────────────────

export async function adminCreateSchoolCalendar(db: TaxiDb, actorUid: string, body: Record<string, any>) {
  const dates = (Array.isArray(body.dates) ? body.dates : [])
    .map((d: unknown) => String(d).trim())
    .filter((d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!dates.length) throw new TaxiError(400, 'MISSING_FIELD', 'Provide at least one YYYY-MM-DD holiday date.');
  const calendarId = id('scal');
  const calendar = {
    calendarId,
    schoolName: body.schoolName ? clipStr(body.schoolName, 120) : null,
    contractId: body.contractId ? clipStr(body.contractId, 80) : null,
    dates: Array.from(new Set(dates)).sort(),
    source: clipStr(body.source || 'ADMIN', 40),
    createdBy: actorUid,
    createdAt: now(),
  };
  if (!calendar.schoolName && !calendar.contractId) {
    throw new TaxiError(400, 'MISSING_FIELD', 'schoolName or contractId is required.');
  }
  await db.set(COL.schoolCalendars, calendarId, calendar);
  await audit(db, actorUid, 'SCHOOL_CALENDAR_CREATED', {
    calendarId,
    schoolName: calendar.schoolName,
    contractId: calendar.contractId,
    dateCount: calendar.dates.length,
  });
  return calendar;
}

export async function adminListSchoolCalendars(db: TaxiDb) {
  const calendars = (await db.list(COL.schoolCalendars))
    .map((row) => row.data)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return { calendars };
}

export async function relevantSchoolCalendars(db: TaxiDb, uid: string) {
  const parentContracts = (await db.list(COL.schoolContracts))
    .map((row) => row.data)
    .filter((row) => row.parentUid === uid || row.operatorUid === uid);
  const schoolNames = new Set(
    parentContracts.map((c) => String(c.schoolName || '').toLowerCase()).filter(Boolean)
  );
  const contractIds = new Set(parentContracts.map((c) => c.contractId));
  const calendars = (await db.list(COL.schoolCalendars))
    .map((row) => row.data)
    .filter((cal) => {
      if (cal.contractId && contractIds.has(cal.contractId)) return true;
      if (cal.schoolName && schoolNames.has(String(cal.schoolName).toLowerCase())) return true;
      return false;
    });
  return { calendars };
}

export { myNotifications, paymentLabel };

