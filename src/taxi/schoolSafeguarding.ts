/**
 * School/Work safeguarding workflows.
 * Daily PINs, exception reports, emergency contacts, incidents, consent evidence,
 * and immutable payment corrections. Public learner launch remains a legal decision.
 */
import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { TaxiError, paymentLabel } from './domain';
import { COL } from './engine';

export const SCHOOL_CONSENT_VERSION = 'school-guardian-v1';
export const WORK_CONSENT_VERSION = 'work-employer-v1';

const PIN_EVENTS = ['PICKUP', 'DROPOFF'] as const;
const EXCEPTION_TYPES = [
  'DRIVER_NOT_ARRIVED',
  'LEARNER_ABSENT',
  'GUARDIAN_UNREACHABLE',
  'NOT_AUTHORISED_TO_LEAVE',
  'WRONG_PICKUP',
  'WRONG_DESTINATION',
  'VEHICLE_BREAKDOWN',
  'DRIVER_UNAVAILABLE',
  'EMERGENCY',
  'PIN_FAILURE',
] as const;

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function now(): number {
  return Date.now();
}

export function schoolTransportTodayIsoDate(nowDate = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(nowDate);
}

function todayIsoDate(): string {
  return schoolTransportTodayIsoDate();
}

function clip(value: unknown, max: number): string {
  return String(value || '').trim().slice(0, max);
}

async function notify(db: TaxiDb, uid: string, type: string, title: string, body: string) {
  const { taxiNotify } = await import('./notify');
  await taxiNotify(db, uid, type, title, body);
}

function pinDocId(contractId: string, date: string, event: string): string {
  return `${contractId}_${date}_${event}`;
}

function endOfJohannesburgDateMs(date: string): number {
  // South Africa is UTC+2 with no DST. Local 23:59:59.999 is 21:59:59.999Z.
  return Date.parse(`${date}T21:59:59.999Z`);
}

export function requireGuardianConsentEvidence(parentUid: string, body: Record<string, any>) {
  if (body.guardianConsent !== true) {
    throw new TaxiError(400, 'GUARDIAN_CONSENT_REQUIRED', 'A parent or legal guardian must confirm authority before a learner profile is saved.');
  }
  const guardianFullName = clip(body.guardianFullName, 120);
  const guardianRelationship = clip(body.guardianRelationship, 40).toUpperCase();
  const consentVersion = clip(body.consentVersion, 40);
  if (!guardianFullName) {
    throw new TaxiError(400, 'GUARDIAN_IDENTITY_REQUIRED', 'Record the authorised parent or guardian name. A checkbox alone is not consent evidence.');
  }
  if (!['PARENT', 'LEGAL_GUARDIAN'].includes(guardianRelationship)) {
    throw new TaxiError(400, 'GUARDIAN_RELATIONSHIP_REQUIRED', 'Record PARENT or LEGAL_GUARDIAN.');
  }
  if (consentVersion !== SCHOOL_CONSENT_VERSION) {
    throw new TaxiError(400, 'CONSENT_VERSION_REQUIRED', `Consent version ${SCHOOL_CONSENT_VERSION} is required.`);
  }
  return {
    actorUid: parentUid,
    guardianFullName,
    guardianRelationship,
    consentPurpose: 'SCHOOL_LEARNER_PROFILE',
    consentVersion,
    consentSource: clip(body.consentSource || body.clientPlatform || 'API', 20).toUpperCase(),
    consentedAt: now(),
    revoked: false,
    revokedAt: null,
  };
}

export function requireEmployerConsentEvidence(uid: string, body: Record<string, any>) {
  if (body.employerAuthorityConsent !== true) {
    throw new TaxiError(400, 'EMPLOYER_AUTHORITY_REQUIRED', 'Confirm you are authorised to arrange work transport for this employer.');
  }
  const authorisedName = clip(body.authorisedName, 120);
  const authorityRole = clip(body.authorityRole, 40).toUpperCase();
  const consentVersion = clip(body.consentVersion, 40);
  if (!authorisedName) {
    throw new TaxiError(400, 'EMPLOYER_IDENTITY_REQUIRED', 'Record the authorised person name. A checkbox alone is not consent evidence.');
  }
  if (!['OWNER', 'DIRECTOR', 'AUTHORISED_MANAGER'].includes(authorityRole)) {
    throw new TaxiError(400, 'EMPLOYER_ROLE_REQUIRED', 'Record OWNER, DIRECTOR, or AUTHORISED_MANAGER.');
  }
  if (consentVersion !== WORK_CONSENT_VERSION) {
    throw new TaxiError(400, 'CONSENT_VERSION_REQUIRED', `Consent version ${WORK_CONSENT_VERSION} is required.`);
  }
  return {
    actorUid: uid,
    authorisedName,
    authorityRole,
    consentPurpose: 'WORK_EMPLOYER_TRANSPORT',
    consentVersion,
    consentSource: clip(body.consentSource || body.clientPlatform || 'API', 20).toUpperCase(),
    consentedAt: now(),
    revoked: false,
    revokedAt: null,
  };
}

export async function recordSchoolConsent(
  db: TaxiDb,
  parentUid: string,
  learnerId: string,
  evidence: ReturnType<typeof requireGuardianConsentEvidence>
) {
  const consentId = id('scon');
  const record = {
    consentId,
    kind: 'SCHOOL',
    learnerId,
    contractId: null,
    ...evidence,
    audit: [{ at: evidence.consentedAt, action: 'CONSENT_RECORDED', actorUid: parentUid }],
  };
  await db.set(COL.consentRecords, consentId, record);
  return record;
}

export async function recordWorkConsent(
  db: TaxiDb,
  uid: string,
  employerId: string,
  evidence: ReturnType<typeof requireEmployerConsentEvidence>
) {
  const consentId = id('wcon');
  const record = {
    consentId,
    kind: 'WORK',
    employerId,
    ...evidence,
    audit: [{ at: evidence.consentedAt, action: 'CONSENT_RECORDED', actorUid: uid }],
  };
  await db.set(COL.consentRecords, consentId, record);
  return record;
}

export function schoolConsentIsActive(learner: Record<string, any> | null | undefined): boolean {
  return !!learner && learner.guardianConsent === true && !learner.guardianConsentRevokedAt;
}

export function workConsentIsActive(employer: Record<string, any> | null | undefined): boolean {
  return !!employer && employer.employerAuthorityConsent === true && !employer.employerAuthorityConsentRevokedAt;
}

async function learnerContractNotifyUids(db: TaxiDb, learnerId: string, parentUid: string): Promise<string[]> {
  const contracts = (await db.list(COL.schoolContracts, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId);
  return [...new Set([parentUid, ...contracts.map((row) => String(row.operatorUid || '')).filter(Boolean)])];
}

export async function revokeSchoolConsent(db: TaxiDb, parentUid: string, learnerId: string, reason: string) {
  const learner = await db.get(COL.learners, learnerId);
  if (!learner || learner.parentUid !== parentUid) {
    throw new TaxiError(403, 'NOT_YOUR_LEARNER', 'That learner profile is not on your account.');
  }
  const why = clip(reason, 400);
  if (!why) throw new TaxiError(400, 'REASON_REQUIRED', 'A revocation reason is required.');
  if (learner.guardianConsentRevokedAt) {
    return {
      learnerId,
      revoked: true,
      replayed: true,
      revokedAt: learner.guardianConsentRevokedAt,
      invalidatedPinCount: 0,
      note: 'Consent was already revoked. Historical attendance and audit evidence were not erased.',
    };
  }
  const rows = (await db.list(COL.consentRecords, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId && row.kind === 'SCHOOL' && row.revoked !== true);
  if (!rows.length) throw new TaxiError(404, 'CONSENT_NOT_FOUND', 'No active guardian consent record was found.');
  const pins = (await db.list(COL.schoolDailyPins, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId && !row.usedAt && !row.invalidatedAt);
  const contracts = (await db.list(COL.schoolContracts, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId);
  const revokedAt = now();
  const contractIds = contracts.map((row) => row.contractId);
  await db.transact(async (tx) => {
    const live = await tx.get(COL.learners, learnerId);
    if (!live || live.parentUid !== parentUid) {
      throw new TaxiError(403, 'NOT_YOUR_LEARNER', 'That learner profile is not on your account.');
    }
    if (live.guardianConsentRevokedAt) return;
    for (const row of rows) {
      const current = (await tx.get(COL.consentRecords, row.consentId)) || row;
      const audit = Array.isArray(current.audit) ? current.audit : [];
      audit.push({
        at: revokedAt,
        action: 'CONSENT_REVOKED',
        actorUid: parentUid,
        reason: why,
        learnerId,
        contractIds,
      });
      tx.set(COL.consentRecords, row.consentId, {
        ...current,
        revoked: true,
        revokedAt,
        revokedBy: parentUid,
        revokeReason: why,
        contractId: current.contractId || contractIds[0] || null,
        contractIds,
        audit,
      });
    }
    for (const pin of pins) {
      const current = await tx.get(COL.schoolDailyPins, pin.pinId);
      if (!current || current.usedAt || current.invalidatedAt) continue;
      tx.set(COL.schoolDailyPins, pin.pinId, {
        ...current,
        invalidatedAt: revokedAt,
        invalidatedBy: parentUid,
        invalidReason: 'CONSENT_REVOKED',
      });
    }
    tx.set(COL.learners, learnerId, {
      ...live,
      guardianConsent: false,
      guardianConsentRevokedAt: revokedAt,
      guardianConsentRevokedBy: parentUid,
      guardianConsentRevokeReason: why,
    });
  });
  const leftoverPins = (await db.list(COL.schoolDailyPins, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId && !row.usedAt && !row.invalidatedAt);
  for (const pin of leftoverPins) {
    await db.set(COL.schoolDailyPins, pin.pinId, {
      ...pin,
      invalidatedAt: revokedAt,
      invalidatedBy: parentUid,
      invalidReason: 'CONSENT_REVOKED',
    });
  }
  const notifyUids = await learnerContractNotifyUids(db, learnerId, parentUid);
  for (const uid of notifyUids) {
    await notify(db, uid, 'SCHOOL_CONSENT_REVOKED', 'Guardian consent revoked', 'Unused daily PINs for this learner are no longer valid. Historical attendance was kept.');
  }
  return {
    learnerId,
    revoked: true,
    replayed: false,
    revokedAt,
    revokedBy: parentUid,
    reason: why,
    contractIds,
    invalidatedPinCount: pins.length,
    note: 'Revocation is recorded. Unused PINs are invalid. This is not a public-launch approval and does not prove legal authority.',
  };
}

export async function revokeWorkConsent(db: TaxiDb, ownerUid: string, employerId: string, reason: string) {
  const employer = await db.get(COL.employers, employerId);
  if (!employer || employer.ownerUid !== ownerUid) {
    throw new TaxiError(403, 'NOT_YOUR_EMPLOYER', 'That employer profile is not on your account.');
  }
  const why = clip(reason, 400);
  if (!why) throw new TaxiError(400, 'REASON_REQUIRED', 'A revocation reason is required.');
  if (employer.employerAuthorityConsentRevokedAt) {
    return {
      employerId,
      revoked: true,
      replayed: true,
      revokedAt: employer.employerAuthorityConsentRevokedAt,
      note: 'Employer consent was already revoked. Historical attendance was kept.',
    };
  }
  const rows = (await db.list(COL.consentRecords, { field: 'employerId', value: employerId }))
    .map((row) => row.data)
    .filter((row) => row.employerId === employerId && row.kind === 'WORK' && row.revoked !== true);
  if (!rows.length) throw new TaxiError(404, 'CONSENT_NOT_FOUND', 'No active employer consent record was found.');
  const revokedAt = now();
  await db.transact(async (tx) => {
    const live = await tx.get(COL.employers, employerId);
    if (!live || live.ownerUid !== ownerUid) {
      throw new TaxiError(403, 'NOT_YOUR_EMPLOYER', 'That employer profile is not on your account.');
    }
    if (live.employerAuthorityConsentRevokedAt) return;
    for (const row of rows) {
      const current = (await tx.get(COL.consentRecords, row.consentId)) || row;
      const audit = Array.isArray(current.audit) ? current.audit : [];
      audit.push({ at: revokedAt, action: 'CONSENT_REVOKED', actorUid: ownerUid, reason: why, employerId });
      tx.set(COL.consentRecords, row.consentId, {
        ...current,
        revoked: true,
        revokedAt,
        revokedBy: ownerUid,
        revokeReason: why,
        audit,
      });
    }
    tx.set(COL.employers, employerId, {
      ...live,
      employerAuthorityConsent: false,
      employerAuthorityConsentRevokedAt: revokedAt,
      employerAuthorityConsentRevokedBy: ownerUid,
      employerAuthorityConsentRevokeReason: why,
    });
  });
  await notify(db, ownerUid, 'WORK_CONSENT_REVOKED', 'Employer consent revoked', 'Work boarding is blocked until authority is recorded again. Historical attendance was kept.');
  const workContracts = (await db.list(COL.workContracts, { field: 'employerId', value: employerId }))
    .map((row) => row.data)
    .filter((row) => row.employerId === employerId && row.operatorUid);
  for (const contract of workContracts) {
    await notify(
      db,
      String(contract.operatorUid),
      'WORK_CONSENT_REVOKED',
      'Employer consent revoked',
      'Work boarding for this employer is blocked. Historical attendance was kept.'
    );
  }
  return {
    employerId,
    revoked: true,
    replayed: false,
    revokedAt,
    revokedBy: ownerUid,
    reason: why,
    note: 'Revocation is recorded. This is not a public-launch approval and does not prove legal authority.',
  };
}

export async function issueSchoolDailyPin(
  db: TaxiDb,
  parentUid: string,
  contractId: string,
  body: Record<string, any>
) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.parentUid !== parentUid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'Only the parent or guardian on this contract can issue a daily PIN.');
  }
  if (contract.status !== 'ACTIVE') {
    throw new TaxiError(409, 'NOT_ACTIVE', 'Daily PINs can only be issued on an active school contract.');
  }
  const learner = await db.get(COL.learners, contract.learnerId);
  if (!schoolConsentIsActive(learner)) {
    throw new TaxiError(409, 'CONSENT_REVOKED', 'Guardian consent is revoked. A daily PIN was not issued.');
  }
  const event = String(body.event || '').toUpperCase();
  if (!PIN_EVENTS.includes(event as (typeof PIN_EVENTS)[number])) {
    throw new TaxiError(400, 'BAD_EVENT', 'Issue a PIN for PICKUP or DROPOFF.');
  }
  const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) ? String(body.date) : todayIsoDate();
  const recover = body.recover === true;
  const pinId = pinDocId(contractId, date, event);
  const code = randomBytes(3).toString('hex').toUpperCase();
  const record = await db.transact(async (tx) => {
    const liveLearner = await tx.get(COL.learners, contract.learnerId);
    if (!schoolConsentIsActive(liveLearner)) {
      throw new TaxiError(409, 'CONSENT_REVOKED', 'Guardian consent is revoked. A daily PIN was not issued.');
    }
    const existing = await tx.get(COL.schoolDailyPins, pinId);
    if (existing && existing.usedAt) {
      throw new TaxiError(409, 'PIN_ALREADY_USED', 'This event PIN was already verified. A used PIN cannot be reissued as proof of a second handover.');
    }
    if (existing && existing.invalidatedAt && !recover) {
      throw new TaxiError(409, 'CONSENT_REVOKED', 'This daily PIN was invalidated when consent was revoked.');
    }
    if (existing && !recover) {
      throw new TaxiError(409, 'PIN_ALREADY_ISSUED', 'A PIN is already issued for this event and date. Use recovery if the parent cannot access it.');
    }
    const issuedAt = now();
    const next = {
      pinId,
      contractId,
      learnerId: contract.learnerId,
      parentUid,
      operatorUid: contract.operatorUid,
      date,
      event,
      pinHash: hash(code),
      issuedAt,
      issuedBy: parentUid,
      expiresAt: endOfJohannesburgDateMs(date),
      usedAt: null,
      verifiedBy: null,
      recovered: recover,
      recoveryCount: Number(existing?.recoveryCount || 0) + (recover ? 1 : 0),
      previousIssuedAt: existing?.issuedAt || null,
      invalidatedAt: null,
      invalidatedBy: null,
      invalidReason: null,
    };
    tx.set(COL.schoolDailyPins, pinId, next);
    return next;
  });
  return {
    contractId,
    learnerId: contract.learnerId,
    date,
    event,
    pin: code,
    expiresAt: record.expiresAt,
    recovered: recover,
    note: 'Show this PIN only to the assigned operator for this event and date. The PIN is not proof of attendance.',
  };
}

export async function verifyAndConsumeSchoolDailyPin(
  db: TaxiDb,
  operatorUid: string,
  contract: Record<string, any>,
  body: Record<string, any>,
  attendance?: Record<string, any>
) {
  const event = String(body.event || '').toUpperCase();
  const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) ? String(body.date) : todayIsoDate();
  const pinId = pinDocId(contract.contractId, date, event);
  return db.transact(async (tx) => {
    const learner = await tx.get(COL.learners, contract.learnerId);
    if (!schoolConsentIsActive(learner)) {
      throw new TaxiError(409, 'CONSENT_REVOKED', 'Guardian consent is not active. Attendance was not recorded.');
    }
    const pin = await tx.get(COL.schoolDailyPins, pinId);
    if (!pin) {
      throw new TaxiError(409, 'PIN_NOT_ISSUED', 'No daily PIN is issued for this contract, date and event.');
    }
    if (pin.invalidatedAt || pin.invalidReason === 'CONSENT_REVOKED') {
      throw new TaxiError(409, 'CONSENT_REVOKED', 'This daily PIN was invalidated when consent was revoked.');
    }
    if (pin.contractId !== contract.contractId || pin.learnerId !== contract.learnerId || pin.event !== event || pin.date !== date) {
      throw new TaxiError(409, 'PIN_MISMATCH', 'The daily PIN is not linked to this contract, learner, date and event.');
    }
    if (pin.usedAt) {
      throw new TaxiError(409, 'PIN_ALREADY_USED', 'This daily PIN was already used. It cannot be replayed.');
    }
    if (now() > Number(pin.expiresAt || 0) || date !== pin.date) {
      throw new TaxiError(409, 'PIN_EXPIRED', 'This daily PIN has expired.');
    }
    if (!body.code || hash(String(body.code).toUpperCase()) !== pin.pinHash) {
      throw new TaxiError(403, 'BAD_CODE', 'The pickup code does not match. The learner cannot be marked as handed over.');
    }
    const usedAt = now();
    tx.set(COL.schoolDailyPins, pinId, {
      ...pin,
      usedAt,
      verifiedBy: operatorUid,
      pinHash: pin.pinHash,
    });
    if (attendance?.attendanceId) {
      tx.set(COL.attendance, String(attendance.attendanceId), {
        ...attendance,
        pinVerified: true,
        pinId,
        verifiedBy: operatorUid,
        verifiedAt: usedAt,
      });
    }
    return { pinId, date, event, verifiedBy: operatorUid, verifiedAt: usedAt };
  });
}

export async function reportSchoolException(
  db: TaxiDb,
  uid: string,
  contractId: string,
  body: Record<string, any>
) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || (contract.parentUid !== uid && contract.operatorUid !== uid)) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'Only the parent or assigned operator can report a school exception.');
  }
  const type = String(body.type || '').toUpperCase();
  if (!EXCEPTION_TYPES.includes(type as (typeof EXCEPTION_TYPES)[number])) {
    throw new TaxiError(400, 'BAD_EXCEPTION', 'Choose a supported school exception type.');
  }
  const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) ? String(body.date) : todayIsoDate();
  const exceptionId = id('sex');
  const responsibleParty = contract.operatorUid === uid ? 'OPERATOR' : 'PARENT';
  const record = {
    exceptionId,
    contractId,
    learnerId: contract.learnerId,
    type,
    date,
    status: type === 'EMERGENCY' ? 'ESCALATED' : 'OPEN',
    responsibleParty,
    reportedBy: uid,
    createdAt: now(),
    note: clip(body.note, 400),
    handoverAuthorised: false,
    notificationPath: 'IN_APP',
    escalationOutcome: type === 'EMERGENCY' ? 'ADMIN_SAFETY_QUEUE' : 'AWAIT_PARENT_OR_OPERATOR',
    history: [{ at: now(), status: type === 'EMERGENCY' ? 'ESCALATED' : 'OPEN', actorUid: uid }],
  };
  await db.set(COL.schoolExceptions, exceptionId, record);
  const otherUid = uid === contract.parentUid ? contract.operatorUid : contract.parentUid;
  await notify(db, otherUid, 'SCHOOL_EXCEPTION', 'School transport exception', `${type} recorded. No automatic learner handover was authorised.`);
  return record;
}

export async function listSchoolExceptions(db: TaxiDb, uid: string, contractId: string, admin = false) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract) throw new TaxiError(404, 'CONTRACT_NOT_FOUND', 'School contract not found.');
  if (!admin && contract.parentUid !== uid && contract.operatorUid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot view exceptions for this contract.');
  }
  return (await db.list(COL.schoolExceptions, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId);
}

export async function adminHandleSchoolException(
  db: TaxiDb,
  adminUid: string,
  exceptionId: string,
  body: Record<string, any>
) {
  const exception = await db.get(COL.schoolExceptions, exceptionId);
  if (!exception) throw new TaxiError(404, 'EXCEPTION_NOT_FOUND', 'School exception not found.');
  const status = String(body.status || '').toUpperCase();
  if (!['ASSIGNED', 'ESCALATED', 'RESOLVED'].includes(status)) {
    throw new TaxiError(400, 'BAD_STATUS', 'Admin status must be ASSIGNED, ESCALATED, or RESOLVED.');
  }
  const history = Array.isArray(exception.history) ? exception.history : [];
  history.push({ at: now(), status, actorUid: adminUid, note: clip(body.note, 400) });
  const next = {
    ...exception,
    status,
    handlerUid: adminUid,
    history,
    handoverAuthorised: false,
    escalationOutcome: status === 'RESOLVED' ? 'ADMIN_RESOLVED_NO_AUTO_HANDOVER' : 'ADMIN_SAFETY_QUEUE',
    resolvedAt: status === 'RESOLVED' ? now() : exception.resolvedAt || null,
  };
  await db.set(COL.schoolExceptions, exceptionId, next);
  return next;
}

export async function saveLearnerEmergencyContact(
  db: TaxiDb,
  parentUid: string,
  learnerId: string,
  body: Record<string, any>
) {
  const learner = await db.get(COL.learners, learnerId);
  if (!learner || learner.parentUid !== parentUid) {
    throw new TaxiError(403, 'NOT_YOUR_LEARNER', 'That learner profile is not on your account.');
  }
  const name = clip(body.name, 80);
  const phone = clip(body.phone, 20);
  const relationship = clip(body.relationship, 40);
  if (!name || !phone || !relationship) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Emergency contact name, phone and relationship are required.');
  }
  const contactId = id('emc');
  const record = {
    contactId,
    learnerId,
    parentUid,
    name,
    phone,
    relationship,
    createdAt: now(),
  };
  await db.set(COL.learnerEmergencyContacts, contactId, record);
  return { contactId, learnerId, name, relationship, note: 'Phone is stored for authorised use and is not shown to unrelated users.' };
}

async function operatorAssignedToLearner(db: TaxiDb, operatorUid: string, learnerId: string) {
  const contracts = (await db.list(COL.schoolContracts, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId && row.operatorUid === operatorUid && row.status === 'ACTIVE');
  return contracts.length > 0;
}

export async function listLearnerEmergencyContacts(db: TaxiDb, uid: string, learnerId: string, admin = false) {
  const learner = await db.get(COL.learners, learnerId);
  if (!learner) throw new TaxiError(404, 'LEARNER_NOT_FOUND', 'Learner not found.');
  const allowed =
    admin || learner.parentUid === uid || (await operatorAssignedToLearner(db, uid, learnerId));
  if (!allowed) {
    throw new TaxiError(403, 'NOT_AUTHORISED', 'Emergency contacts are restricted to the parent, assigned operator, or admin.');
  }
  return (await db.list(COL.learnerEmergencyContacts, { field: 'learnerId', value: learnerId }))
    .map((row) => row.data)
    .filter((row) => row.learnerId === learnerId)
    .map((row) => ({
      contactId: row.contactId,
      name: row.name,
      relationship: row.relationship,
      phone: row.phone,
    }));
}

export async function reportSchoolIncident(db: TaxiDb, uid: string, body: Record<string, any>) {
  const contractId = clip(body.contractId, 80);
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || (contract.parentUid !== uid && contract.operatorUid !== uid)) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'Only the parent or assigned operator can report a school incident.');
  }
  const description = clip(body.description, 1000);
  if (!description) throw new TaxiError(400, 'MISSING_FIELD', 'Describe the incident.');
  const incidentId = id('sinc');
  const record = {
    incidentId,
    contractId,
    learnerId: contract.learnerId,
    reporterUid: uid,
    category: clip(body.category || 'SAFETY', 40).toUpperCase(),
    description,
    status: 'SUBMITTED',
    handlerUid: null,
    createdAt: now(),
    history: [{ at: now(), status: 'SUBMITTED', actorUid: uid }],
    sensitive: true,
  };
  await db.set(COL.schoolIncidents, incidentId, record);
  return {
    incidentId,
    status: record.status,
    note: 'Incident recorded for admin handling. This is not an emergency-services dispatch.',
  };
}

export async function getSchoolIncident(db: TaxiDb, uid: string, incidentId: string, admin = false) {
  const incident = await db.get(COL.schoolIncidents, incidentId);
  if (!incident) throw new TaxiError(404, 'INCIDENT_NOT_FOUND', 'Incident not found.');
  const contract = await db.get(COL.schoolContracts, incident.contractId);
  const allowed =
    admin ||
    incident.reporterUid === uid ||
    contract?.parentUid === uid ||
    contract?.operatorUid === uid;
  if (!allowed) {
    throw new TaxiError(403, 'NOT_AUTHORISED', 'Sensitive incident information is restricted.');
  }
  if (!admin && contract?.operatorUid === uid && incident.reporterUid !== uid && contract.parentUid !== uid) {
    // assigned operator may view incidents on their contract
  }
  return incident;
}

export async function adminHandleSchoolIncident(
  db: TaxiDb,
  adminUid: string,
  incidentId: string,
  body: Record<string, any>
) {
  const incident = await db.get(COL.schoolIncidents, incidentId);
  if (!incident) throw new TaxiError(404, 'INCIDENT_NOT_FOUND', 'Incident not found.');
  const status = String(body.status || '').toUpperCase();
  if (!['ASSIGNED', 'ESCALATED', 'RESOLVED'].includes(status)) {
    throw new TaxiError(400, 'BAD_STATUS', 'Admin status must be ASSIGNED, ESCALATED, or RESOLVED.');
  }
  const history = Array.isArray(incident.history) ? incident.history : [];
  history.push({
    at: now(),
    status,
    actorUid: adminUid,
    note: clip(body.note, 400),
  });
  const next = {
    ...incident,
    status,
    handlerUid: adminUid,
    history,
    resolvedAt: status === 'RESOLVED' ? now() : incident.resolvedAt || null,
  };
  await db.set(COL.schoolIncidents, incidentId, next);
  return next;
}

export async function requestSchoolPaymentCorrection(
  db: TaxiDb,
  operatorUid: string,
  contractId: string,
  body: Record<string, any>
) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract || contract.operatorUid !== operatorUid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot request a payment correction on this contract.');
  }
  if (contract.paymentStatus === 'REVERSED') {
    throw new TaxiError(409, 'ALREADY_REVERSED', 'This payment record was already reversed. The original record remains.');
  }
  if (contract.paymentStatus !== 'PAID_OPERATOR_CONFIRMED' && contract.paymentStatus !== 'DISPUTED' && contract.paymentStatus !== 'CORRECTED') {
    throw new TaxiError(409, 'NO_PAYMENT_RECORD', 'A correction can only follow an operator-recorded payment.');
  }
  const reason = clip(body.reason, 400);
  if (!reason) throw new TaxiError(400, 'REASON_REQUIRED', 'A correction reason is required.');
  const kind = String(body.kind || 'CORRECTION').toUpperCase();
  if (!['CORRECTION', 'REVERSAL', 'DISPUTE'].includes(kind)) {
    throw new TaxiError(400, 'BAD_KIND', 'kind must be CORRECTION, REVERSAL, or DISPUTE.');
  }
  const existing = (await db.list(COL.paymentCorrections, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.status === 'REQUESTED');
  if (existing.length) {
    throw new TaxiError(409, 'CORRECTION_PENDING', 'A correction request is already pending.');
  }
  if (kind === 'REVERSAL') {
    const priorReversal = (await db.list(COL.paymentCorrections, { field: 'contractId', value: contractId }))
      .map((row) => row.data)
      .find((row) => row.contractId === contractId && row.kind === 'REVERSAL' && row.status === 'APPROVED');
    if (priorReversal) throw new TaxiError(409, 'ALREADY_REVERSED', 'This payment record was already reversed.');
  }
  const originals = (await db.list(COL.payments, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId && row.kind === 'SCHOOL');
  const original = originals[0];
  if (!original) throw new TaxiError(404, 'PAYMENT_NOT_FOUND', 'Original payment record not found.');
  if (body.amountCents != null && Number(body.amountCents) !== Number(original.amountCents || 0)) {
    throw new TaxiError(400, 'AMOUNT_MISMATCH', 'A correction cannot silently change the recorded amount. The original payment record stays unchanged.');
  }
  const correctionId = id('pcor');
  const record = {
    correctionId,
    contractId,
    originalPaymentId: original.paymentId,
    kind,
    status: 'REQUESTED',
    reason,
    requestedBy: operatorUid,
    requestedAt: now(),
    approvedBy: null,
    approvedAt: null,
    independentlyVerified: false,
    previousStatus: original.status,
  };
  await db.set(COL.paymentCorrections, correctionId, record);
  if (kind === 'DISPUTE') {
    contract.paymentStatus = 'DISPUTED';
    await db.set(COL.schoolContracts, contractId, contract);
  }
  return {
    ...record,
    paymentLabel: paymentLabel(kind === 'DISPUTE' ? 'DISPUTED' : contract.paymentStatus),
    note: 'The original payment record is unchanged. Elite Go has not independently verified the money.',
  };
}

export async function approveSchoolPaymentCorrection(
  db: TaxiDb,
  adminUid: string,
  correctionId: string,
  body: Record<string, any>
) {
  const correction = await db.get(COL.paymentCorrections, correctionId);
  if (!correction) throw new TaxiError(404, 'CORRECTION_NOT_FOUND', 'Correction not found.');
  if (correction.status !== 'REQUESTED') {
    throw new TaxiError(409, 'NOT_PENDING', 'This correction is not waiting for approval.');
  }
  if (correction.requestedBy === adminUid) {
    throw new TaxiError(403, 'SELF_APPROVAL', 'The requester cannot approve their own payment correction.');
  }
  const decision = String(body.decision || 'APPROVE').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(decision)) {
    throw new TaxiError(400, 'BAD_DECISION', 'decision must be APPROVE or REJECT.');
  }
  const original = await db.get(COL.payments, correction.originalPaymentId);
  if (!original) throw new TaxiError(404, 'PAYMENT_NOT_FOUND', 'Original payment record not found.');
  const decidedAt = now();
  const next = {
    ...correction,
    status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
    approvedBy: adminUid,
    approvedAt: decidedAt,
    decisionNote: clip(body.note, 400),
  };
  await db.set(COL.paymentCorrections, correctionId, next);
  const contract = await db.get(COL.schoolContracts, correction.contractId);
  if (decision === 'APPROVE' && contract) {
    if (correction.kind === 'REVERSAL') contract.paymentStatus = 'REVERSED';
    else if (correction.kind === 'DISPUTE') contract.paymentStatus = 'DISPUTED';
    else contract.paymentStatus = 'CORRECTED';
    await db.set(COL.schoolContracts, correction.contractId, contract);
  }
  return {
    ...next,
    originalPaymentUnchanged: true,
    originalPaymentId: original.paymentId,
    independentlyVerified: false,
    paymentLabel: paymentLabel(contract?.paymentStatus),
    note: 'Original payment record remains immutable. This is not verified bank settlement.',
  };
}

export async function paymentCorrectionHistory(db: TaxiDb, uid: string, contractId: string, admin = false) {
  const contract = await db.get(COL.schoolContracts, contractId);
  if (!contract) throw new TaxiError(404, 'CONTRACT_NOT_FOUND', 'School contract not found.');
  if (!admin && contract.parentUid !== uid && contract.operatorUid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_CONTRACT', 'You cannot view payment history for this contract.');
  }
  const originals = (await db.list(COL.payments, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId);
  const corrections = (await db.list(COL.paymentCorrections, { field: 'contractId', value: contractId }))
    .map((row) => row.data)
    .filter((row) => row.contractId === contractId);
  return {
    contractId,
    paymentStatus: contract.paymentStatus,
    paymentLabel: paymentLabel(contract.paymentStatus),
    independentlyVerified: false,
    originals,
    corrections,
  };
}
