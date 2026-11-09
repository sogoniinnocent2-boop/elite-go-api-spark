import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import {
  TaxiError,
  assertLocalTransition,
  assertRequestsOpen,
  cashLabel,
  paymentLabel,
  publicTicketPayload,
  remainingCapacity,
} from './domain';
import { COL, billingFor, explainOnlineEligibility, myNotifications, publicOperator } from './engine';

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
  const notificationId = id('ntf');
  await db.set(COL.notifications, notificationId, {
    notificationId,
    uid,
    type,
    title,
    body,
    status: 'DELIVERY_RECORDED',
    channel: 'IN_APP',
    pushDelivery: 'UNAVAILABLE',
    attempts: 1,
    createdAt: now(),
  });
}

function publicLocal(booking: Record<string, any>) {
  return {
    bookingId: booking.bookingId,
    serviceType: 'LOCAL',
    status: booking.status,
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

export async function createLocalRequest(db: TaxiDb, uid: string, body: Record<string, any>) {
  const departure = await db.get(COL.departures, body.departureId);
  if (!departure || departure.status !== 'PUBLISHED' || departure.serviceType !== 'LOCAL') {
    throw new TaxiError(404, 'NO_LOCAL_DEPARTURE', 'No published local taxi matches this request.');
  }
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
      seatCount,
      farePerPassengerCents: current.farePerPassengerCents,
      totalFareCents: current.farePerPassengerCents * seatCount,
      currency: 'ZAR',
      departureTime: current.departureTime,
      travelDate: current.travelDate,
      cashStatus: 'FARE_DUE',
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
  const result = await db.transact(async (tx) => {
    const booking = await tx.get(COL.bookings, bookingId);
    if (!booking || booking.serviceType !== 'LOCAL') throw new TaxiError(404, 'REQUEST_NOT_FOUND', 'Local request not found.');
    if (booking.operatorUid !== operatorUid) throw new TaxiError(403, 'NOT_YOUR_REQUEST', 'Another driver owns this request.');
    assertLocalTransition(booking.status, 'CONFIRMED');
    const departure = await tx.get(COL.departures, booking.departureId);
    if (!departure || departure.status !== 'PUBLISHED') {
      throw new TaxiError(409, 'DEPARTURE_CLOSED', 'This taxi is no longer open.');
    }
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
    return { booking, token };
  });
  await notify(
    db,
    result.booking.passengerUid,
    'LOCAL_ACCEPTED',
    'Driver accepted your local taxi',
    `Reference ${result.booking.reference}. ${result.booking.vehicleRegistration}. Pay cash to the driver.`
  );
  return {
    ...publicLocal(result.booking),
    qrPayload: publicTicketPayload(bookingId, result.token),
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
  const local = (await db.list(COL.bookings)).map((row) => row.data).filter((row) => row.operatorUid === operatorUid && row.status === 'REQUESTED' && row.serviceType === 'LOCAL');
  const school = (await db.list(COL.schoolRequests)).map((row) => row.data).filter((row) => row.status === 'OPEN');
  const work = (await db.list(COL.workRequests)).map((row) => row.data).filter((row) => row.status === 'OPEN');
  return {
    local: local.map(publicLocal),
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
    pickupArea: request.pickupArea,
    dropoffArea: request.dropoffArea,
    days: request.days,
    direction: request.direction,
    plan: request.plan,
    learnerCount: request.learnerCount,
    learnerFirstName: request.learnerFirstName,
  };
}

export async function saveLearner(db: TaxiDb, parentUid: string, body: Record<string, any>) {
  if (!body.firstName || !body.schoolName) throw new TaxiError(400, 'MISSING_FIELD', 'Learner first name and school are required.');
  const learnerId = id('lrn');
  const learner = {
    learnerId,
    parentUid,
    firstName: String(body.firstName).slice(0, 60),
    schoolName: String(body.schoolName).slice(0, 120),
    pickupArea: String(body.pickupArea || '').slice(0, 160),
    dropoffArea: String(body.dropoffArea || '').slice(0, 160),
    createdAt: now(),
  };
  await db.set(COL.learners, learnerId, learner);
  return learner;
}

export async function myLearners(db: TaxiDb, parentUid: string) {
  return (await db.list(COL.learners)).map((row) => row.data).filter((row) => row.parentUid === parentUid);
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
  const learner = await db.get(COL.learners, body.learnerId);
  if (!learner || learner.parentUid !== parentUid) throw new TaxiError(403, 'NOT_YOUR_LEARNER', 'That learner profile is not on your account.');
  if (!['WEEKLY', 'MONTHLY'].includes(body.plan)) throw new TaxiError(400, 'BAD_PLAN', 'Choose a weekly or monthly plan.');
  const requestId = id('srq');
  const request = {
    requestId,
    status: 'OPEN',
    parentUid,
    learnerId: learner.learnerId,
    learnerFirstName: learner.firstName,
    schoolName: learner.schoolName,
    pickupArea: body.pickupArea || learner.pickupArea,
    dropoffArea: body.dropoffArea || learner.dropoffArea,
    days: Array.isArray(body.days) ? body.days : ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    direction: body.direction || 'BOTH',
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
  const code = randomBytes(3).toString('hex').toUpperCase();
  contract.status = 'ACTIVE';
  contract.paymentStatus = 'DUE';
  contract.pickupCodeHash = hash(code);
  contract.confirmedAt = now();
  await db.set(COL.schoolContracts, contractId, contract);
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
    pickupCode: code,
    learnerFirstName: contract.learnerFirstName,
    schoolName: contract.schoolName,
    plan: contract.plan,
    note: 'Give the pickup code only to the assigned driver. Choosing weekly or monthly did not collect money.',
  };
}

export async function confirmSchoolPayment(db: TaxiDb, operatorUid: string, contractId: string, reference: string) {
  if (!reference || reference.trim().length < 3) throw new TaxiError(400, 'REFERENCE_REQUIRED', 'Record how the operator received the money.');
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid) throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot record payment on this contract.');
  contract.paymentStatus = 'PAID_OPERATOR_CONFIRMED';
  contract.paymentReference = reference.trim();
  await db.set(COL.schoolContracts, contractId, contract);
  return { contractId, paymentStatus: contract.paymentStatus, paymentLabel: paymentLabel(contract.paymentStatus), independentlyVerified: false };
}

export async function recordSchoolAttendance(db: TaxiDb, operatorUid: string, contractId: string, body: Record<string, any>) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid || contract.status !== 'ACTIVE') {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'No active school contract for this driver.');
  }
  const event = String(body.event || '');
  if (!['PICKUP', 'DROPOFF'].includes(event)) throw new TaxiError(400, 'BAD_EVENT', 'Record pickup or drop-off.');
  if (!body.code || hash(String(body.code).toUpperCase()) !== contract.pickupCodeHash) {
    throw new TaxiError(403, 'BAD_CODE', 'The pickup code does not match. The learner cannot be marked as handed over.');
  }
  const attendanceId = id('att');
  const record = {
    attendanceId,
    contractId,
    kind: 'SCHOOL',
    event,
    operatorUid,
    learnerFirstName: contract.learnerFirstName,
    at: now(),
  };
  await db.set(COL.attendance, attendanceId, record);
  await notify(db, contract.parentUid, event === 'PICKUP' ? 'LEARNER_COLLECTED' : 'LEARNER_DROPPED', event === 'PICKUP' ? 'Learner collected' : 'Learner dropped off', `${contract.learnerFirstName} · ${event.toLowerCase()} recorded by the assigned driver.`);
  return record;
}

function publicWorkRequest(request: Record<string, any>) {
  return {
    requestId: request.requestId,
    status: request.status,
    employerName: request.employerName,
    workplace: request.workplace,
    pickupArea: request.pickupArea,
    shift: request.shift,
    days: request.days,
    direction: request.direction,
    plan: request.plan,
    employeeCount: request.employeeCount,
  };
}

export async function createWorkRequest(db: TaxiDb, uid: string, body: Record<string, any>) {
  if (!body.employerName || !body.workplace || !body.pickupArea) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Employer, workplace and pickup area are required.');
  }
  if (!['WEEKLY', 'MONTHLY'].includes(body.plan)) throw new TaxiError(400, 'BAD_PLAN', 'Choose a weekly or monthly plan.');
  const requestId = id('wrq');
  const request = {
    requestId,
    status: 'OPEN',
    requesterUid: uid,
    employerName: String(body.employerName).slice(0, 120),
    workplace: String(body.workplace).slice(0, 160),
    pickupArea: String(body.pickupArea).slice(0, 160),
    shift: body.shift || 'DAY',
    days: Array.isArray(body.days) ? body.days : ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    direction: body.direction || 'BOTH',
    startTime: body.startTime || '',
    endTime: body.endTime || '',
    plan: body.plan,
    employeeCount: Math.max(1, Number(body.employeeCount || 1)),
    group: body.group === true,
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
      employerName: request.employerName,
      workplace: request.workplace,
      pickupArea: request.pickupArea,
      shift: request.shift,
      days: request.days,
      direction: request.direction,
      plan: request.plan,
      employeeCount: request.employeeCount,
      priceCents: Number(priceCents || 0),
      paymentStatus: 'PENDING',
      createdAt: now(),
    };
    tx.set(COL.workRequests, requestId, request);
    tx.set(COL.workContracts, contractId, draft);
    return { ...draft, paymentLabel: paymentLabel('PENDING') };
  });
  await notify(db, result.requesterUid, 'WORK_PROPOSED', 'Work transport offer', 'An approved work driver proposed a contract. Confirm it before the arrangement starts. Payment is still pending.');
  return result;
}

export async function confirmWorkContract(db: TaxiDb, uid: string, contractId: string) {
  const contract = await db.get(COL.workContracts, contractId);
  if (!contract || contract.requesterUid !== uid) throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot confirm this work contract.');
  if (contract.status !== 'PROPOSED') throw new TaxiError(409, 'NOT_PROPOSED', 'This contract is not waiting for confirmation.');
  contract.status = 'ACTIVE';
  contract.paymentStatus = 'DUE';
  await db.set(COL.workContracts, contractId, contract);
  await notify(db, contract.operatorUid, 'WORK_CONFIRMED', 'Work transport confirmed', 'The contract is active. Payment is due, not received.');
  return { contractId, status: 'ACTIVE', paymentStatus: 'DUE', paymentLabel: paymentLabel('DUE'), shift: contract.shift, workplace: contract.workplace };
}

export async function recordWorkAttendance(db: TaxiDb, operatorUid: string, contractId: string, body: Record<string, any>) {
  const contract = await db.get(COL.workContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid || contract.status !== 'ACTIVE') {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'No active work contract for this driver.');
  }
  const event = String(body.event || '');
  if (!['PICKUP', 'DROPOFF'].includes(event)) throw new TaxiError(400, 'BAD_EVENT', 'Record pickup or drop-off.');
  const attendanceId = id('att');
  const record = {
    attendanceId,
    contractId,
    kind: 'WORK',
    event,
    operatorUid,
    workplace: contract.workplace,
    at: now(),
  };
  await db.set(COL.attendance, attendanceId, record);
  await notify(db, contract.requesterUid, event === 'PICKUP' ? 'WORK_PICKUP' : 'WORK_DROPOFF', event === 'PICKUP' ? 'Work pickup recorded' : 'Work drop-off recorded', `${contract.workplace} · ${event.toLowerCase()}.`);
  return record;
}

export async function myRecurring(db: TaxiDb, uid: string) {
  const school = (await db.list(COL.schoolContracts)).map((row) => row.data).filter((row) => row.parentUid === uid).map((row) => ({ ...row, pickupCodeHash: undefined, paymentLabel: paymentLabel(row.paymentStatus) }));
  const work = (await db.list(COL.workContracts)).map((row) => row.data).filter((row) => row.requesterUid === uid).map((row) => ({ ...row, paymentLabel: paymentLabel(row.paymentStatus) }));
  return { school, work };
}

export async function adminContractSummaries(db: TaxiDb) {
  const school = (await db.list(COL.schoolContracts)).map((row) => ({
    contractId: row.data.contractId,
    kind: 'SCHOOL',
    schoolName: row.data.schoolName,
    status: row.data.status,
    plan: row.data.plan,
    paymentLabel: paymentLabel(row.data.paymentStatus),
  }));
  const work = (await db.list(COL.workContracts)).map((row) => ({
    contractId: row.data.contractId,
    kind: 'WORK',
    employerName: row.data.employerName,
    status: row.data.status,
    plan: row.data.plan,
    paymentLabel: paymentLabel(row.data.paymentStatus),
  }));
  return { school, work };
}

export async function myWorkspace(db: TaxiDb, uid: string) {
  const operator = await db.get(COL.operators, uid);
  const vehicles = (await db.list(COL.vehicles)).map((row) => row.data).filter((row) => row.ownerUid === uid);
  const inbox = await driverInbox(db, uid);
  const departures = (await db.list(COL.departures)).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    departureId: row.departureId,
    serviceType: row.serviceType,
    origin: row.origin,
    destination: row.destination,
    departureTime: row.departureTime,
    travelDate: row.travelDate,
    status: row.status,
    acceptedSeatCount: row.acceptedSeatCount || 0,
    seatCount: Array.isArray(row.seats) ? row.seats.length : 0,
  }));
  const bookings = (await db.list(COL.bookings)).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => {
    const copy: Record<string, any> = { ...row, cashLabel: cashLabel(row.cashStatus) };
    delete copy.tokenHash;
    delete copy.ticketToken;
    return copy;
  });
  const school = (await db.list(COL.schoolContracts)).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    contractId: row.contractId,
    status: row.status,
    schoolName: row.schoolName,
    learnerFirstName: row.learnerFirstName,
    pickupArea: row.pickupArea,
    plan: row.plan,
    direction: row.direction,
    paymentStatus: row.paymentStatus,
    paymentLabel: paymentLabel(row.paymentStatus),
  }));
  const work = (await db.list(COL.workContracts)).map((row) => row.data).filter((row) => row.operatorUid === uid).map((row) => ({
    contractId: row.contractId,
    status: row.status,
    employerName: row.employerName,
    workplace: row.workplace,
    pickupArea: row.pickupArea,
    shift: row.shift,
    plan: row.plan,
    employeeCount: row.employeeCount,
    paymentStatus: row.paymentStatus,
    paymentLabel: paymentLabel(row.paymentStatus),
  }));
  const billing = operator ? await billingFor(db, uid) : [];
  const eligibility = operator ? await explainOnlineEligibility(db, uid) : null;
  return {
    operator: operator ? publicOperator(operator) : null,
    vehicles: vehicles.map((row) => ({
      ...row,
      freshCertified: row.freshCertified === true && row.operatingStatus === 'FRESH_CERTIFIED',
      certificateLabel: row.freshCertified === true && row.operatingStatus === 'FRESH_CERTIFIED' ? 'Fresh Certified' : 'Inspection required',
    })),
    inbox,
    departures,
    bookings,
    school,
    work,
    billing,
    eligibility,
  };
}

export { myNotifications, paymentLabel };
