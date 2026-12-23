import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { TaxiError } from './domain';
import { COL } from './engine';

const MEMBERSHIPS = 'taxi_association_memberships';

function now() {
  return Date.now();
}

function id(prefix: string) {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function clip(value: unknown, max: number) {
  return String(value ?? '').trim().slice(0, max);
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

async function notify(db: TaxiDb, uid: string, type: string, title: string, body: string) {
  const { taxiNotify } = await import('./notify');
  await taxiNotify(db, uid, type, title, body);
}

function publicAssociation(row: Record<string, any>) {
  return {
    associationId: row.associationId,
    name: row.name,
    registrationReference: row.registrationReference,
    region: row.region,
    contactPhone: row.contactPhone,
    contactEmail: row.contactEmail,
    adminUid: row.adminUid,
    status: row.status,
    verificationNote: row.verificationNote,
    memberCount: row.memberCount || 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function publicMembership(row: Record<string, any>) {
  return {
    membershipId: row.membershipId,
    associationId: row.associationId,
    associationName: row.associationName,
    subjectUid: row.subjectUid,
    subjectKind: row.subjectKind,
    status: row.status,
    membershipReference: row.membershipReference || null,
    reason: row.reason || '',
    appliedAt: row.appliedAt,
    decidedAt: row.decidedAt || null,
    note: 'Internal Elite Taxi membership only. This is not official regulatory approval.',
  };
}

export async function registerAssociation(db: TaxiDb, adminUid: string, body: Record<string, any>) {
  const name = clip(body.name, 160);
  if (!name) throw new TaxiError(400, 'MISSING_FIELD', 'Association name is required.');
  const existingAdmin = (await db.list(COL.associations, { field: 'adminUid', value: adminUid }))
    .map((row) => row.data)
    .find((row) => row.adminUid === adminUid && row.status !== 'REJECTED');
  if (existingAdmin) {
    return { ...publicAssociation(existingAdmin), replayed: true };
  }
  const associationId = id('assoc');
  const record = {
    associationId,
    name,
    registrationReference: `EGA-${randomBytes(3).toString('hex').toUpperCase()}`,
    region: clip(body.region, 120),
    contactPhone: clip(body.contactPhone, 20),
    contactEmail: clip(body.contactEmail, 120),
    adminUid,
    status: 'PENDING_INTERNAL_REVIEW',
    verificationNote:
      'Registered for internal Elite Taxi membership workflows only. This is not a government or municipal operating permit.',
    memberCount: 0,
    createdAt: now(),
    updatedAt: now(),
  };
  await db.set(COL.associations, associationId, record);
  await audit(db, adminUid, 'ASSOCIATION_REGISTERED', { associationId });
  return { ...publicAssociation(record), replayed: false };
}

export async function listAssociations(db: TaxiDb) {
  return (await db.list(COL.associations))
    .map((row) => row.data)
    .filter((row) => row.status !== 'REJECTED')
    .map(publicAssociation);
}

export async function associationDashboard(db: TaxiDb, adminUid: string) {
  const association = (await db.list(COL.associations, { field: 'adminUid', value: adminUid }))
    .map((row) => row.data)
    .find((row) => row.adminUid === adminUid);
  if (!association) {
    throw new TaxiError(404, 'NO_ASSOCIATION', 'Register a taxi association before opening the association desk.');
  }
  const memberships = (await db.list(MEMBERSHIPS, { field: 'associationId', value: association.associationId }))
    .map((row) => row.data)
    .filter((row) => row.associationId === association.associationId)
    .map(publicMembership);
  const pending = memberships.filter((row) => row.status === 'PENDING');
  const active = memberships.filter((row) => row.status === 'ACTIVE');
  const suspended = memberships.filter((row) => row.status === 'SUSPENDED');
  return {
    association: publicAssociation(association),
    memberships,
    counts: {
      pending: pending.length,
      active: active.length,
      suspended: suspended.length,
      total: memberships.length,
    },
    note: 'Association membership is separate from fleet ownership and taxi driver employment.',
  };
}

export async function applyAssociationMembership(db: TaxiDb, subjectUid: string, body: Record<string, any>) {
  const associationId = clip(body.associationId, 80);
  if (!associationId) throw new TaxiError(400, 'MISSING_FIELD', 'associationId is required.');
  const association = await db.get(COL.associations, associationId);
  if (!association || association.status === 'REJECTED') {
    throw new TaxiError(404, 'ASSOCIATION_NOT_FOUND', 'That taxi association was not found.');
  }
  const operator = await db.get(COL.operators, subjectUid);
  const subjectKind =
    body.subjectKind === 'FLEET'
      ? 'FLEET'
      : operator?.accountKind === 'FLEET_OWNER'
        ? 'FLEET'
        : 'DRIVER';
  if (subjectKind === 'FLEET' && operator?.accountKind !== 'FLEET_OWNER') {
    throw new TaxiError(403, 'FLEET_REQUIRED', 'Only a Fleet Owner can apply fleet affiliation.');
  }
  if (subjectKind === 'DRIVER' && operator?.accountKind === 'FLEET_OWNER') {
    throw new TaxiError(403, 'DRIVER_REQUIRED', 'Fleet Owners cannot apply as individual driver members on this path.');
  }
  const existing = (await db.list(MEMBERSHIPS))
    .map((row) => row.data)
    .find(
      (row) =>
        row.associationId === associationId &&
        row.subjectUid === subjectUid &&
        ['PENDING', 'ACTIVE', 'SUSPENDED'].includes(row.status)
    );
  if (existing) return { ...publicMembership(existing), replayed: true };
  const membershipId = id('ambr');
  const record = {
    membershipId,
    associationId,
    associationName: association.name,
    subjectUid,
    subjectKind,
    status: 'PENDING',
    reason: clip(body.reason, 400),
    appliedAt: now(),
    decidedAt: null,
    decidedBy: null,
    membershipReference: null,
    credentialHash: null,
    credentialExpiresAt: null,
  };
  await db.set(MEMBERSHIPS, membershipId, record);
  await notify(
    db,
    association.adminUid,
    'ASSOCIATION_APPLICATION',
    'Membership application',
    `${subjectKind === 'FLEET' ? 'A fleet' : 'A driver'} applied to ${association.name}. Internal review only.`
  );
  await audit(db, subjectUid, 'ASSOCIATION_MEMBERSHIP_APPLIED', { membershipId, associationId, subjectKind });
  return { ...publicMembership(record), replayed: false };
}

export async function reviewAssociationMembership(
  db: TaxiDb,
  adminUid: string,
  membershipId: string,
  body: Record<string, any>
) {
  const membership = await db.get(MEMBERSHIPS, membershipId);
  if (!membership) throw new TaxiError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership application not found.');
  const association = await db.get(COL.associations, membership.associationId);
  if (!association || association.adminUid !== adminUid) {
    throw new TaxiError(403, 'NOT_ASSOCIATION_ADMIN', 'Only the association administrator can review membership.');
  }
  const decision = String(body.decision || '').toUpperCase();
  if (!['ACTIVE', 'REJECTED', 'SUSPENDED', 'REINSTATED'].includes(decision)) {
    throw new TaxiError(400, 'BAD_DECISION', 'decision must be ACTIVE, REJECTED, SUSPENDED or REINSTATED.');
  }
  const nextStatus = decision === 'REINSTATED' ? 'ACTIVE' : decision;
  membership.status = nextStatus;
  membership.reason = clip(body.reason, 400) || membership.reason;
  membership.decidedAt = now();
  membership.decidedBy = adminUid;
  if (nextStatus === 'ACTIVE' && !membership.membershipReference) {
    membership.membershipReference = `M-${randomBytes(4).toString('hex').toUpperCase()}`;
  }
  await db.set(MEMBERSHIPS, membershipId, membership);
  const activeCount = (await db.list(MEMBERSHIPS, { field: 'associationId', value: association.associationId }))
    .map((row) => row.data)
    .filter((row) => row.associationId === association.associationId && row.status === 'ACTIVE').length;
  association.memberCount = activeCount;
  association.updatedAt = now();
  await db.set(COL.associations, association.associationId, association);
  await notify(
    db,
    membership.subjectUid,
    'ASSOCIATION_MEMBERSHIP_UPDATE',
    'Association membership updated',
    `Status is now ${nextStatus}. This is internal Elite Taxi verification, not official regulatory approval.`
  );
  await audit(db, adminUid, 'ASSOCIATION_MEMBERSHIP_REVIEWED', {
    membershipId,
    status: nextStatus,
    associationId: association.associationId,
  });
  return publicMembership(membership);
}

export async function listMyAssociationMemberships(db: TaxiDb, subjectUid: string) {
  return (await db.list(MEMBERSHIPS, { field: 'subjectUid', value: subjectUid }))
    .map((row) => row.data)
    .filter((row) => row.subjectUid === subjectUid)
    .map(publicMembership);
}

/**
 * Issues a short-lived membership QR credential. Scanning alone never approves membership.
 */
export async function issueMembershipCredential(db: TaxiDb, adminUid: string, membershipId: string) {
  const membership = await db.get(MEMBERSHIPS, membershipId);
  if (!membership) throw new TaxiError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found.');
  const association = await db.get(COL.associations, membership.associationId);
  if (!association || association.adminUid !== adminUid) {
    throw new TaxiError(403, 'NOT_ASSOCIATION_ADMIN', 'Only the association administrator can issue credentials.');
  }
  if (membership.status !== 'ACTIVE') {
    throw new TaxiError(409, 'MEMBERSHIP_NOT_ACTIVE', 'Only active memberships can receive a verification credential.');
  }
  const rawToken = randomBytes(24).toString('hex');
  membership.credentialHash = hash(rawToken);
  membership.credentialExpiresAt = now() + 24 * 60 * 60 * 1000;
  membership.credentialIssuedAt = now();
  await db.set(MEMBERSHIPS, membershipId, membership);
  await audit(db, adminUid, 'ASSOCIATION_CREDENTIAL_ISSUED', { membershipId });
  return {
    membershipId,
    associationId: membership.associationId,
    membershipReference: membership.membershipReference,
    expiresAt: membership.credentialExpiresAt,
    qrPayload: `elitego://taxi-association/verify?token=${rawToken}`,
    claimToken: rawToken,
    note: 'Show this QR for internal verification only. It does not grant official regulatory approval.',
  };
}

export async function verifyMembershipCredential(db: TaxiDb, actorUid: string, token: string) {
  const tokenHash = hash(String(token || '').trim());
  if (!tokenHash || tokenHash.length < 16) {
    throw new TaxiError(400, 'BAD_TOKEN', 'A membership credential token is required.');
  }
  const membership = (await db.list(MEMBERSHIPS, { field: 'credentialHash', value: tokenHash }))
    .map((row) => row.data)
    .find((row) => row.credentialHash === tokenHash);
  if (!membership) {
    throw new TaxiError(404, 'CREDENTIAL_INVALID', 'That membership credential is invalid or unknown.');
  }
  if (membership.credentialExpiresAt && membership.credentialExpiresAt < now()) {
    throw new TaxiError(410, 'CREDENTIAL_EXPIRED', 'That membership credential has expired.');
  }
  if (membership.status !== 'ACTIVE') {
    throw new TaxiError(409, 'MEMBERSHIP_NOT_ACTIVE', 'The membership linked to this credential is not active.');
  }
  await audit(db, actorUid, 'ASSOCIATION_CREDENTIAL_VERIFIED', {
    membershipId: membership.membershipId,
    associationId: membership.associationId,
  });
  return {
    valid: true,
    membership: publicMembership(membership),
    note: 'Credential matched an active internal membership. This is not official regulatory approval.',
  };
}
