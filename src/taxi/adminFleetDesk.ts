/**
 * Ops-wide Elite Taxi fleet / vehicle / driver admin desk.
 * Reuses engine collections and public masks — never invents live status.
 * Invariants remain in engine.assignDriver / reviewOperator / recordInspection.
 */
import { TaxiDb } from './db';
import { TaxiError } from './domain';
import {
  COL,
  derivedBillingStatus,
  audit as writeAudit,
  explainOnlineEligibility,
  publicOperator,
  reviewOperator,
} from './engine';

function clip(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function isRemovedVehicle(v: Record<string, any>): boolean {
  return v.operatingStatus === 'REMOVED' || v.operatingStatus === 'DUPLICATE_HELD';
}

function publicVehicle(v: Record<string, any>) {
  return {
    vehicleId: v.vehicleId,
    ownerUid: v.ownerUid || null,
    fleetId: v.fleetId || null,
    registration: v.registration || null,
    make: v.make || null,
    model: v.model || null,
    year: v.year || null,
    capacity: v.capacity ?? null,
    vehicleClass: v.vehicleClass || null,
    taxiCategoryApproved: v.taxiCategoryApproved === true,
    manualReviewRequired: v.manualReviewRequired === true,
    manualReviewReason: v.manualReviewReason || null,
    eligibility: v.eligibility || null,
    operatingStatus: v.operatingStatus || null,
    freshCertified: v.freshCertified === true,
    criticalDefectOpen: v.criticalDefectOpen === true,
    latestInspectionId: v.latestInspectionId || null,
    inspectedAt: v.inspectedAt || null,
    nextInspectionDate: v.nextInspectionDate || null,
    documents: v.documents || {},
    note:
      v.freshCertified === true && v.operatingStatus === 'FRESH_CERTIFIED'
        ? 'Fresh Certified for Elite Taxi operations only — not a municipal licence.'
        : 'Not assignable for active operation until Fresh Certified (and no critical defect).',
  };
}

function publicAssignment(a: Record<string, any>) {
  return {
    assignmentId: a.assignmentId || `${a.vehicleId}_${a.driverUid}`,
    vehicleId: a.vehicleId,
    driverUid: a.driverUid,
    ownerUid: a.ownerUid || null,
    fleetId: a.fleetId || null,
    status: a.status || null,
    assignedAt: a.assignedAt || a.createdAt || null,
    suspendedAt: a.suspendedAt || null,
  };
}

function publicInspection(row: Record<string, any>) {
  return {
    inspectionId: row.inspectionId,
    vehicleId: row.vehicleId,
    inspectorUid: row.inspectorUid || null,
    inspectedAt: row.inspectedAt || null,
    outcome: row.outcome || null,
    certificateStatus: row.certificateStatus || null,
    nextInspectionDate: row.nextInspectionDate || null,
    defects: Array.isArray(row.defects) ? row.defects : [],
    note: row.note || null,
  };
}

function publicScan(row: Record<string, any>) {
  return {
    scanId: row.scanId,
    taxiDriverUid: row.taxiDriverUid || null,
    fleetId: row.fleetId || null,
    vehicleId: row.vehicleId || null,
    vehicleRegistration: row.vehicleRegistration || '',
    kind: row.kind || 'INITIAL',
    reviewStatus: row.reviewStatus || 'AWAITING_MANUAL_REVIEW',
    rejectionReason: row.rejectionReason || null,
    createdAt: row.createdAt || null,
    reviewedAt: row.reviewedAt || null,
    photoCount: Array.isArray(row.photos) ? row.photos.length : 0,
    note: 'Submitting photos does not set Fresh Certified.',
  };
}

export async function adminListFleets(db: TaxiDb, query: Record<string, string | undefined>) {
  const fleets = (await db.list(COL.fleets)).map((r) => r.data);
  const operators = (await db.list(COL.operators)).map((r) => r.data);
  const byOwner = new Map(operators.filter((o) => o.accountKind === 'FLEET_OWNER').map((o) => [o.operatorId || o.uid, o]));
  const q = clip(query.q, 80).toLowerCase();
  const status = clip(query.applicationStatus || query.status, 40).toUpperCase();

  const rows = fleets
    .map((fleet) => {
      const owner = byOwner.get(fleet.ownerUid || fleet.fleetId) || null;
      return {
        fleetId: fleet.fleetId || fleet.ownerUid,
        ownerUid: fleet.ownerUid,
        businessName: fleet.businessName || fleet.tradingName || null,
        applicationReference: fleet.applicationReference || null,
        applicationStatus: owner?.applicationStatus || fleet.applicationStatus || null,
        accountStatus: owner?.accountStatus || fleet.accountStatus || null,
        areasServed: fleet.areasServed || null,
        updatedAt: fleet.updatedAt || null,
        owner: owner ? publicOperator(owner) : null,
        notice:
          'Fleet approval does not approve individual drivers or certify vehicles. Those remain separate gates.',
      };
    })
    .filter((row) => {
      if (status && String(row.applicationStatus || '').toUpperCase() !== status && String(row.accountStatus || '').toUpperCase() !== status) {
        return false;
      }
      if (!q) return true;
      const hay = `${row.businessName || ''} ${row.applicationReference || ''} ${row.ownerUid || ''}`.toLowerCase();
      return hay.includes(q);
    });

  return {
    fleets: rows,
    count: rows.length,
    note: 'Ops-wide fleet owner directory from taxi_fleets + FLEET_OWNER operators. Empty means empty.',
  };
}

export async function adminGetFleet(db: TaxiDb, ownerUid: string) {
  const uid = clip(ownerUid, 128);
  const fleet = await db.get(COL.fleets, uid);
  if (!fleet) throw new TaxiError(404, 'NO_FLEET', 'Fleet not found.');
  const owner = await db.get(COL.operators, uid);
  if (owner && owner.accountKind !== 'FLEET_OWNER') {
    throw new TaxiError(400, 'NOT_FLEET_OWNER', 'This uid is not a Fleet Owner record.');
  }
  const vehicles = (await db.list(COL.vehicles))
    .map((r) => r.data)
    .filter((v) => (v.ownerUid === uid || v.fleetId === (fleet.fleetId || uid)) && !isRemovedVehicle(v))
    .map(publicVehicle);
  const assignments = (await db.list(COL.assignments))
    .map((r) => r.data)
    .filter((a) => a.ownerUid === uid || a.fleetId === (fleet.fleetId || uid))
    .map(publicAssignment);
  const linkedDrivers = (await db.list(COL.operators, { field: 'sponsoredByFleetId', value: uid }))
    .map((r) => r.data)
    .filter((o) => o.sponsoredByFleetId === uid && o.accountKind !== 'FLEET_OWNER')
    .map((o) => ({
      operator: publicOperator(o),
      hasActiveAssignment: assignments.some(
        (a) => a.driverUid === (o.uid || o.operatorId) && a.status === 'ACTIVE'
      ),
    }));
  const invitations = (await db.list(COL.invitations))
    .map((r) => r.data)
    .filter((i) => i.fleetId === (fleet.fleetId || uid) || i.ownerUid === uid)
    .map((i) => ({
      invitationId: i.invitationId,
      status: i.status,
      email: i.email ? String(i.email).replace(/(^.).*(@.*$)/, '$1***$2') : null,
      phoneMasked: i.phone ? `***${String(i.phone).slice(-4)}` : null,
      expiresAt: i.expiresAt || null,
    }));
  const audit = (await db.list(COL.audit))
    .map((r) => r.data)
    .filter(
      (row) =>
        row.actorUid === uid ||
        row.fleetId === (fleet.fleetId || uid) ||
        (row.payload && (row.payload.fleetId === uid || row.payload.ownerUid === uid))
    )
    .sort((a, b) => Number(b.createdAt || b.timestamp || 0) - Number(a.createdAt || a.timestamp || 0))
    .slice(0, 80);

  return {
    fleet: {
      fleetId: fleet.fleetId || uid,
      ownerUid: fleet.ownerUid || uid,
      businessName: fleet.businessName || null,
      applicationReference: fleet.applicationReference || null,
      applicationStatus: owner?.applicationStatus || fleet.applicationStatus || null,
      accountStatus: owner?.accountStatus || fleet.accountStatus || null,
      documents: fleet.documents || {},
      areasServed: fleet.areasServed || null,
    },
    owner: owner ? publicOperator(owner) : null,
    vehicles,
    assignments,
    linkedDrivers,
    invitations,
    activity: audit,
    counts: {
      vehicles: vehicles.length,
      freshCertified: vehicles.filter((v) => v.freshCertified).length,
      uncertified: vehicles.filter((v) => !v.freshCertified).length,
      activeAssignments: assignments.filter((a) => a.status === 'ACTIVE').length,
      linkedDrivers: linkedDrivers.length,
      pendingInvitations: invitations.filter((i) => i.status === 'INVITED').length,
    },
    invariants: [
      'Fleet Owner is not a Taxi Driver.',
      'Fleet approval does not approve individual drivers.',
      'Uncertified vehicles must not be assigned for active operation (enforced in assignDriver).',
    ],
  };
}

export async function adminListTaxiDrivers(db: TaxiDb, query: Record<string, string | undefined>) {
  const kindFilter = clip(query.accountKind, 40).toUpperCase();
  const fleetId = clip(query.fleetId, 128);
  const status = clip(query.status, 40).toUpperCase();
  const q = clip(query.q, 80).toLowerCase();
  const drivers = (await db.list(COL.operators))
    .map((r) => r.data)
    .filter((o) => {
      const kind = String(o.accountKind || '');
      if (kind === 'FLEET_OWNER') return false;
      if (!['INDEPENDENT_DRIVER', 'FLEET_DRIVER', 'TAXI_DRIVER'].includes(kind) && kind) {
        // Include legacy rows that look like taxi drivers
        if (kind && !kind.includes('DRIVER')) return false;
      }
      if (kindFilter && kind !== kindFilter) return false;
      if (fleetId && String(o.sponsoredByFleetId || o.fleetId || '') !== fleetId) return false;
      if (status) {
        const st = String(o.accountStatus || o.applicationStatus || '').toUpperCase();
        if (st !== status) return false;
      }
      if (!q) return true;
      const hay = `${o.fullName || ''} ${o.email || ''} ${o.operatorId || o.uid || ''}`.toLowerCase();
      return hay.includes(q);
    })
    .map((o) => ({
      ...publicOperator(o),
      accountKind: o.accountKind,
      sponsoredByFleetId: o.sponsoredByFleetId || null,
      fleetId: o.fleetId || null,
    }));

  return {
    drivers,
    count: drivers.length,
    note: 'Individual Taxi Driver directory. Fleet Owners are excluded. Fleet link ≠ vehicle assignment.',
  };
}

export async function adminGetTaxiDriver(db: TaxiDb, operatorId: string) {
  const id = clip(operatorId, 128);
  const operator = await db.get(COL.operators, id);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'Taxi driver / operator not found.');
  if (operator.accountKind === 'FLEET_OWNER') {
    throw new TaxiError(400, 'FLEET_OWNER_NOT_DRIVER', 'Use the fleet desk for Fleet Owners. They are not Taxi Drivers.');
  }
  const assignments = (await db.list(COL.assignments, { field: 'driverUid', value: id }))
    .map((r) => r.data)
    .filter((a) => a.driverUid === id)
    .map(publicAssignment);
  const eligibility = await explainOnlineEligibility(db, id);
  return {
    operator: publicOperator(operator),
    accountKind: operator.accountKind,
    sponsoredByFleetId: operator.sponsoredByFleetId || null,
    // Presence only: raw storage paths are never sent to the browser.
    documentFiles: Object.fromEntries(
      ['identity', 'drivingLicence', 'prdp', 'operatingLicence', 'association'].map((k) => [
        k,
        typeof operator.documentStoragePaths?.[k] === 'string' && operator.documentStoragePaths[k].trim() !== '',
      ])
    ),
    consentSummary: {
      isTermsAccepted: operator.isTermsAccepted === true,
      isPrivacyAcknowledged: operator.isPrivacyAcknowledged === true,
      termsVersion: operator.termsVersion || null,
      privacyVersion: operator.privacyVersion || null,
      acceptedAt: operator.acceptedAt || null,
      consentRecordCount: Array.isArray(operator.consentRecordIds) ? operator.consentRecordIds.length : 0,
    },
    assignments,
    eligibility,
    notice: 'Fleet sponsorship or invitation acceptance does not equal Fresh Certified vehicle assignment.',
  };
}

export async function adminListVehicles(db: TaxiDb, query: Record<string, string | undefined>) {
  const fleetId = clip(query.fleetId, 128);
  const ownerUid = clip(query.ownerUid, 128);
  const operatingStatus = clip(query.operatingStatus, 40).toUpperCase();
  const certified = clip(query.freshCertified, 10).toLowerCase();
  const rows = (await db.list(COL.vehicles))
    .map((r) => r.data)
    .filter((v) => {
      if (isRemovedVehicle(v)) return false;
      if (fleetId && String(v.fleetId || '') !== fleetId && String(v.ownerUid || '') !== fleetId) return false;
      if (ownerUid && String(v.ownerUid || '') !== ownerUid) return false;
      if (operatingStatus && String(v.operatingStatus || '').toUpperCase() !== operatingStatus) return false;
      if (certified === 'true' && v.freshCertified !== true) return false;
      if (certified === 'false' && v.freshCertified === true) return false;
      return true;
    })
    .map(publicVehicle);

  return {
    vehicles: rows,
    count: rows.length,
    assignableCount: rows.filter(
      (v) => v.freshCertified && v.operatingStatus === 'FRESH_CERTIFIED' && !v.criticalDefectOpen
    ).length,
    note: 'Ops-wide fleet vehicle directory. Uncertified vehicles are listed but must not be assigned.',
  };
}

export async function adminGetVehicle(db: TaxiDb, vehicleId: string) {
  const id = clip(vehicleId, 128);
  const vehicle = await db.get(COL.vehicles, id);
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  const inspections = (await db.list(COL.inspections, { field: 'vehicleId', value: id }))
    .map((r) => r.data)
    .filter((i) => i.vehicleId === id)
    .sort((a, b) => Number(b.inspectedAt || 0) - Number(a.inspectedAt || 0))
    .map(publicInspection);
  const scans = (await db.list(COL.inspectionScans))
    .map((r) => r.data)
    .filter((s) => s.vehicleId === id || String(s.vehicleRegistration || '').toUpperCase() === String(vehicle.registration || '').toUpperCase())
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 20)
    .map(publicScan);
  const assignments = (await db.list(COL.assignments, { field: 'vehicleId', value: id }))
    .map((r) => r.data)
    .filter((a) => a.vehicleId === id)
    .map(publicAssignment);
  const maintenance = (await db.list(COL.maintenance, { field: 'vehicleId', value: id }))
    .map((r) => r.data)
    .filter((m) => m.vehicleId === id)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 40);

  return {
    vehicle: publicVehicle(vehicle),
    documents: vehicle.documents || {},
    // Which documents have an uploaded file the Admin can open. Presence only: storage paths are never sent to the browser.
    documentFiles: Object.fromEntries(
      ['licenceDisc', 'roadworthy', 'ownership', 'operatingAuthority'].map((k) => [
        k,
        typeof vehicle.documentStoragePaths?.[k] === 'string' && vehicle.documentStoragePaths[k].trim() !== '',
      ])
    ),
    inspections,
    inspectionScans: scans,
    assignments,
    maintenance,
    assignable:
      vehicle.freshCertified === true &&
      vehicle.operatingStatus === 'FRESH_CERTIFIED' &&
      vehicle.criticalDefectOpen !== true,
  };
}

export async function adminListAssignments(db: TaxiDb, query: Record<string, string | undefined>) {
  const fleetId = clip(query.fleetId, 128);
  const ownerUid = clip(query.ownerUid, 128);
  const driverUid = clip(query.driverUid, 128);
  const vehicleId = clip(query.vehicleId, 128);
  const status = clip(query.status, 40).toUpperCase();
  const rows = (await db.list(COL.assignments))
    .map((r) => r.data)
    .filter((a) => {
      if (fleetId && String(a.fleetId || a.ownerUid || '') !== fleetId) return false;
      if (ownerUid && String(a.ownerUid || '') !== ownerUid) return false;
      if (driverUid && String(a.driverUid || '') !== driverUid) return false;
      if (vehicleId && String(a.vehicleId || '') !== vehicleId) return false;
      if (status && String(a.status || '').toUpperCase() !== status) return false;
      return true;
    })
    .map(publicAssignment);
  return { assignments: rows, count: rows.length };
}

export async function adminListInspectionScans(db: TaxiDb, query: Record<string, string | undefined>) {
  const status = clip(query.reviewStatus || query.status, 40).toUpperCase() || 'AWAITING_MANUAL_REVIEW';
  const rows = (await db.list(COL.inspectionScans))
    .map((r) => r.data)
    .filter((s) => {
      if (status === 'ALL') return true;
      return String(s.reviewStatus || '').toUpperCase() === status;
    })
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map(publicScan);
  return {
    scans: rows,
    count: rows.length,
    note: 'Decide via POST /taxi/admin/inspection-scans/:scanId/decide. Photos ≠ Fresh Certified.',
  };
}

export async function adminListInspections(db: TaxiDb, query: Record<string, string | undefined>) {
  const vehicleId = clip(query.vehicleId, 128);
  const rows = (await db.list(COL.inspections))
    .map((r) => r.data)
    .filter((i) => (vehicleId ? i.vehicleId === vehicleId : true))
    .sort((a, b) => Number(b.inspectedAt || 0) - Number(a.inspectedAt || 0))
    .slice(0, 200)
    .map(publicInspection);
  return { inspections: rows, count: rows.length };
}

export async function adminListSubscriptions(db: TaxiDb, query: Record<string, string | undefined>) {
  const ownerUid = clip(query.ownerUid, 128);
  const kind = clip(query.kind, 32).toUpperCase();
  const rows = (await db.list(COL.subscriptions))
    .map((r) => r.data)
    .filter((s) => (ownerUid ? String(s.ownerUid || s.uid || '') === ownerUid : true))
    .filter((s) => (kind ? String(s.kind || '') === kind : true))
    .map((s) => ({
      subscriptionId: s.subscriptionId || s.id,
      ownerUid: s.ownerUid || s.uid || null,
      kind: s.kind || null,
      // Derived, never the stored value: a stored ACTIVE / paid flag cannot mean collected funds.
      status: derivedBillingStatus(s),
      coverage: s.coverage || null,
      paymentReference: s.paymentReference ? 'REDACTED_PRESENT' : null,
      dueAt: s.dueAt || null,
      sandbox: true,
      note: 'Membership payment references are sandbox unless a live provider gate is activated.',
    }));
  return { subscriptions: rows, count: rows.length };
}

export async function adminFilterAudit(db: TaxiDb, query: Record<string, string | undefined>) {
  const actorUid = clip(query.actorUid, 128);
  const fleetId = clip(query.fleetId, 128);
  const vehicleId = clip(query.vehicleId, 128);
  const rows = (await db.list(COL.audit))
    .map((r) => r.data)
    .filter((row) => {
      if (actorUid && String(row.actorUid || '') !== actorUid) return false;
      // engine.audit() stores the context under details (older rows used payload).
      if (fleetId) {
        const payload = row.details || row.payload || {};
        if (
          String(row.fleetId || '') !== fleetId &&
          String(payload.fleetId || '') !== fleetId &&
          String(payload.ownerUid || '') !== fleetId
        ) {
          return false;
        }
      }
      if (vehicleId) {
        const payload = row.details || row.payload || {};
        if (String(payload.vehicleId || row.vehicleId || '') !== vehicleId) return false;
      }
      return true;
    })
    .sort((a, b) => Number(b.createdAt || b.timestamp || 0) - Number(a.createdAt || a.timestamp || 0))
    .slice(0, 200);
  return { audit: rows, count: rows.length };
}

/** Review vehicle document fields (mirror operator doc verification pattern). */
export async function adminReviewVehicleDocuments(
  db: TaxiDb,
  actorUid: string,
  vehicleId: string,
  body: Record<string, any>
) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  const incoming = body.documents && typeof body.documents === 'object' ? body.documents : {};
  const allowed = ['licenceDisc', 'roadworthy', 'ownership', 'operatingAuthority', 'associationPermit'];
  // Safeguards: no self-review of your own vehicle, no unknown document names, a reason whenever something is rejected.
  if (vehicle.ownerUid && String(vehicle.ownerUid) === actorUid) {
    throw new TaxiError(403, 'SELF_REVIEW_FORBIDDEN', 'You cannot review documents for your own vehicle.');
  }
  const unknown = Object.keys(incoming).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new TaxiError(400, 'UNKNOWN_DOCUMENT', `Unknown document "${unknown[0].slice(0, 40)}".`);
  const rejecting = Object.values(incoming).some((v) => String(v).toUpperCase() === 'REJECTED');
  if (rejecting && clip(body.reason, 400).length < 5) {
    throw new TaxiError(400, 'REASON_REQUIRED', 'A reason is required to reject a vehicle document.');
  }
  const next = { ...(vehicle.documents || {}) };
  for (const key of allowed) {
    if (incoming[key] == null) continue;
    const val = String(incoming[key]).toUpperCase();
    if (!['VERIFIED', 'REJECTED', 'SUBMITTED', 'NOT_STARTED'].includes(val)) {
      throw new TaxiError(400, 'BAD_DOC_STATUS', `Invalid status for ${key}.`);
    }
    next[key] = val;
  }
  vehicle.documents = next;
  vehicle.documentsReviewedAt = Date.now();
  vehicle.documentsReviewedBy = actorUid;
  vehicle.documentsReviewReason = clip(body.reason, 400) || null;
  await db.set(COL.vehicles, vehicleId, vehicle);
  await writeAudit(db, actorUid, 'VEHICLE_DOCUMENTS_REVIEWED', { vehicleId, documents: next, reasonGiven: !!vehicle.documentsReviewReason });
  // Document verification alone never grants Fresh Certified.
  return {
    vehicle: publicVehicle(vehicle),
    documents: next,
    note: 'Document review updated. Fresh Certified still requires an authorised inspection PASS.',
  };
}

/** Explicit reinstate shortcut — clears SUSPENDED into UNDER_REVIEW (does not auto-approve). */
export async function adminReinstateOperator(
  db: TaxiDb,
  actorUid: string,
  operatorId: string,
  body: Record<string, any>
) {
  const operator = await db.get(COL.operators, operatorId);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'Operator not found.');
  if (String(operator.accountStatus) !== 'SUSPENDED' && String(operator.applicationStatus) !== 'SUSPENDED') {
    throw new TaxiError(409, 'NOT_SUSPENDED', 'Operator is not suspended.');
  }
  const reason = clip(body.reason, 400);
  if (reason.length < 3) throw new TaxiError(400, 'REASON_REQUIRED', 'A reinstate reason is required.');
  // Re-enter document review. Never jump to ACTIVE/APPROVED from reinstate alone.
  // For fleet owners this also syncs via reviewOperator's document path.
  return reviewOperator(
    db,
    actorUid,
    operatorId,
    {
      reason: `REINSTATED_FROM_SUSPENSION: ${reason}`,
      documents: operator.documents || {},
    },
    { fromReinstatement: true }
  );
}

export async function adminFleetOpsReport(db: TaxiDb) {
  const fleets = (await db.list(COL.fleets)).map((r) => r.data);
  const vehicles = (await db.list(COL.vehicles)).map((r) => r.data).filter((v) => !isRemovedVehicle(v));
  const operators = (await db.list(COL.operators)).map((r) => r.data);
  const assignments = (await db.list(COL.assignments)).map((r) => r.data);
  const inspections = (await db.list(COL.inspections)).map((r) => r.data);
  const now = Date.now();
  const soon = now + 30 * 86400000;
  const expirySoon = vehicles.filter((v) => {
    const next = Number(v.nextInspectionDate || 0);
    return next > 0 && next <= soon;
  });
  const expired = vehicles.filter((v) => {
    const next = Number(v.nextInspectionDate || 0);
    return next > 0 && next < now;
  });

  return {
    generatedAt: now,
    fleets: fleets.length,
    fleetOwners: operators.filter((o) => o.accountKind === 'FLEET_OWNER').length,
    taxiDrivers: operators.filter((o) => o.accountKind !== 'FLEET_OWNER').length,
    vehicles: vehicles.length,
    freshCertified: vehicles.filter((v) => v.freshCertified === true).length,
    uncertified: vehicles.filter((v) => v.freshCertified !== true).length,
    activeAssignments: assignments.filter((a) => a.status === 'ACTIVE').length,
    inspectionsRecorded: inspections.length,
    inspectionExpirySoon30d: expirySoon.length,
    inspectionExpired: expired.length,
    expiryNotifications: {
      status: 'COMPUTED_ONLY',
      note:
        'Counts of vehicles with nextInspectionDate within 30 days / past due. Push/SMS expiry alerts require notification provider credentials — not auto-sent here.',
      soonVehicleIds: expirySoon.slice(0, 50).map((v) => v.vehicleId),
      expiredVehicleIds: expired.slice(0, 50).map((v) => v.vehicleId),
    },
    note: 'Operational report from live taxi_* collections. Empty zeros mean empty — not fabricated growth.',
  };
}
