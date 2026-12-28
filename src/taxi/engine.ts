import { createHash, randomBytes } from 'crypto';
import { TaxiDb } from './db';
import { isPostgresBackend } from '../db/backendMode';
import {
  BookingStatus,
  CashStatus,
  QueueEntry,
  QueuePolicy,
  SeatCell,
  TaxiError,
  assertTransition,
  assertLocalTransition,
  assertPassengerCanCancel,
  assertDepartureStillOpen,
  assertRequestsOpen,
  canOperate,
  cashLabel,
  confirmHeldSeats,
  isAuditedBoardingException,
  departureEpoch,
  holdSeats,
  orderQueue,
  publicTicketPayload,
  redactDepartureForPassenger,
  releaseBookingSeats,
  releaseExpiredSeats,
  sosView,
  subscriptionQuote,
  APPROVED_INDEPENDENT_MONTHLY_CENTS,
  APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
  LOCATION_FRESH_MS,
  REQUEST_CLOSE_MS,
} from './domain';
import {
  IdentityInput,
  IdentityPurpose,
  ValidIdentity,
  todayJohannesburg,
  validateIdentity,
} from '../validation/identity';
import { newPasswordProblem } from '../validation/password';
import { IDENTITY_COLLECTION, IdentityStore, buildPrivateRecord } from '../services/identityService';
import { isStagingTestFixture, stagingFixtureEligibilityNote } from '../services/stagingTestFixture';

export const COL = {
  config: 'taxi_commercial_config',
  operators: 'taxi_operators',
  fleets: 'taxi_fleets',
  vehicles: 'taxi_vehicles',
  routes: 'taxi_routes',
  ranks: 'taxi_ranks',
  associations: 'taxi_associations',
  lanes: 'taxi_rank_queue_lanes',
  departures: 'taxi_departures',
  bookings: 'taxi_bookings',
  cash: 'taxi_cash_records',
  inspections: 'taxi_inspections',
  /** Driver/fleet-submitted photo inspection packs awaiting safety review (API-owned). */
  inspectionScans: 'taxi_inspection_scans',
  subscriptions: 'taxi_subscriptions',
  incidents: 'taxi_incidents',
  notifications: 'taxi_notifications',
  support: 'taxi_support_cases',
  audit: 'taxi_audit_logs',
  assignments: 'taxi_assignments',
  sponsoredDrivers: 'taxi_sponsored_drivers',
  invitations: 'taxi_driver_invitations',
  favourites: 'taxi_passenger_prefs',
  shares: 'taxi_trip_shares',
  reviews: 'taxi_reviews',
  parcels: 'taxi_parcels',
  maintenance: 'taxi_maintenance',
  learners: 'taxi_learners',
  schoolRequests: 'taxi_school_requests',
  schoolContracts: 'taxi_school_contracts',
  workRequests: 'taxi_work_requests',
  workContracts: 'taxi_work_contracts',
  attendance: 'taxi_attendance',
  absences: 'taxi_school_absences',
  employers: 'taxi_employers',
  workEmployees: 'taxi_work_employees',
  workEmployeeInvitations: 'taxi_work_employee_invitations',
  payments: 'taxi_payment_records',
  watches: 'taxi_route_watches',
  messages: 'taxi_booking_messages',
  waitlist: 'taxi_waitlist',
  lostItems: 'taxi_lost_items',
  trustedContacts: 'taxi_trusted_contacts',
  rankTickets: 'taxi_rank_tickets',
  complaints: 'taxi_complaints',
  passengerAdminState: 'taxi_passenger_admin_state',
  schoolCalendars: 'taxi_school_calendars',
  consentRecords: 'taxi_consent_records',
  schoolDailyPins: 'taxi_school_daily_pins',
  schoolExceptions: 'taxi_school_exceptions',
  learnerEmergencyContacts: 'taxi_learner_emergency_contacts',
  schoolIncidents: 'taxi_school_incidents',
  paymentCorrections: 'taxi_payment_corrections',
} as const;

export { APPROVED_INDEPENDENT_MONTHLY_CENTS, APPROVED_FLEET_VEHICLE_MONTHLY_CENTS };

const DEFAULT_CONFIG = {
  configId: 'default',
  independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
  fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
  currency: 'ZAR',
  parcelTransportEnabled: false,
  founderApprovedCommercialTerms: true,
  commercialApprovedAt: '2026-12-09',
  commercialApprovalNote:
    'Founder approved: independent R380/month; fleet R210 per registered billable vehicle/month.',
};

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function now(): number {
  return Date.now();
}

function isFreshCertifiedVehicle(vehicle: Record<string, any> | undefined): boolean {
  return (
    !!vehicle &&
    vehicle.freshCertified === true &&
    vehicle.operatingStatus === 'FRESH_CERTIFIED' &&
    vehicle.criticalDefectOpen !== true
  );
}

function ref(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

async function configOf(db: TaxiDb) {
  const stored = (await db.get(COL.config, 'default')) || {};
  // Always enforce founder-approved list prices server-side; never trust stored overrides that diverge.
  return {
    ...DEFAULT_CONFIG,
    ...stored,
    independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    founderApprovedCommercialTerms: true,
    currency: 'ZAR',
    configId: 'default',
  };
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

async function notify(
  db: TaxiDb,
  uid: string,
  type: string,
  title: string,
  body: string
) {
  const { taxiNotify } = await import('./notify');
  const result = await taxiNotify(db, uid, type, title, body);
  return result.notificationId;
}

function quantumLayout(capacity: number): SeatCell[] {
  const count = Math.min(Math.max(capacity, 1), 22);
  return Array.from({ length: count }, (_, index) => ({
    number: String(index + 1),
    row: Math.floor(index / 4) + 1,
    status: 'AVAILABLE' as const,
    holdBy: null,
    holdBookingId: null,
    holdExpiresAt: null,
    bookingId: null,
  }));
}

export async function getCommercial(_db: TaxiDb) {
  // Founder-approved list prices are code constants. Avoid a Firestore read on every
  // commercial probe — Spark free-tier quota is exhausted by avoidable config gets.
  const config = {
    ...DEFAULT_CONFIG,
    independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    founderApprovedCommercialTerms: true,
    currency: 'ZAR',
    configId: 'default',
  };
  const fleetUnit = config.fleetVehicleMonthlyCents;
  return {
    ...config,
    independent: subscriptionQuote({
      kind: 'INDEPENDENT',
      vehicleCount: 1,
      independentMonthlyCents: config.independentMonthlyCents,
      fleetVehicleMonthlyCents: config.fleetVehicleMonthlyCents,
    }),
    fleetExamplePerTaxiCents: fleetUnit,
    fleetExamples: [
      { billableVehicles: 1, amountCents: 1 * fleetUnit, label: 'R210.00/month' },
      { billableVehicles: 5, amountCents: 5 * fleetUnit, label: 'R1,050.00/month' },
      { billableVehicles: 10, amountCents: 10 * fleetUnit, label: 'R2,100.00/month' },
      { billableVehicles: 20, amountCents: 20 * fleetUnit, label: 'R4,200.00/month' },
    ],
    founderApprovedCommercialTerms: true,
    paymentNote:
      'Founder-approved monthly membership: independent R380; fleet R210 per registered billable vehicle. Amount due is calculated by the server. Live in-app collection stays disabled until merchant approval and LIVE_CHARGING_ENABLED. Until then membership clears only via verified ops/sandbox payment records.',
    architecture: {
      independent: 'PAYSTACK_FIXED_PLAN_TEST_WIRED',
      fleet: 'SERVER_INVOICE_THEN_CHARGE_TEST_WIRED',
      interim: ['OPS_RECORD_PAYMENT', 'PAYSTACK_TEST_CHECKOUT'],
      detailPath: 'GET /taxi/membership/architecture',
    },
  };
}

export async function saveCommercial(
  db: TaxiDb,
  actorUid: string,
  patch: { independentMonthlyCents?: number; fleetVehicleMonthlyCents?: number; parcelTransportEnabled?: boolean }
) {
  if (
    patch.independentMonthlyCents != null &&
    Number(patch.independentMonthlyCents) !== APPROVED_INDEPENDENT_MONTHLY_CENTS
  ) {
    throw new TaxiError(
      400,
      'COMMERCIAL_PRICE_LOCKED',
      'Founder-approved independent price is R380/month and cannot be changed via API.'
    );
  }
  if (
    patch.fleetVehicleMonthlyCents != null &&
    Number(patch.fleetVehicleMonthlyCents) !== APPROVED_FLEET_VEHICLE_MONTHLY_CENTS
  ) {
    throw new TaxiError(
      400,
      'COMMERCIAL_PRICE_LOCKED',
      'Founder-approved fleet price is R210 per billable vehicle/month and cannot be changed via API.'
    );
  }
  const current = await configOf(db);
  const next = {
    ...current,
    ...patch,
    independentMonthlyCents: APPROVED_INDEPENDENT_MONTHLY_CENTS,
    fleetVehicleMonthlyCents: APPROVED_FLEET_VEHICLE_MONTHLY_CENTS,
    founderApprovedCommercialTerms: true,
    configId: 'default',
    updatedBy: actorUid,
    updatedAt: now(),
  };
  await db.set(COL.config, 'default', next);
  await audit(db, actorUid, 'COMMERCIAL_UPDATED', {
    ...patch,
    note: 'Approved list prices remain locked at R380 independent / R210 per fleet vehicle.',
  });
  return getCommercial(db);
}

const TAXI_SERVICES = ['LOCAL', 'LONG_DISTANCE', 'SCHOOL', 'WORK'];

function clip(value: unknown, max: number) {
  return String(value || '').trim().slice(0, max);
}

function taxiIdentityStore(db: TaxiDb): IdentityStore {
  return {
    get: (key) => db.get(IDENTITY_COLLECTION, key),
    set: (key, data) => db.set(IDENTITY_COLLECTION, key, data),
  };
}

function maskedTaxiNumber(value: unknown): string {
  const raw = String(value || '');
  if (!raw) return '';
  return raw.startsWith('••••') ? raw : `••••${raw.replace(/[^A-Za-z0-9]/g, '').slice(-4)}`;
}

/** Masks identity numbers on any taxi record, including legacy rows that still hold full values. */
function maskTaxiIdentity<T extends Record<string, any>>(row: T): T {
  const copy: Record<string, any> = { ...row };
  if (copy.saIdNumber) copy.saIdNumber = maskedTaxiNumber(copy.saIdNumber);
  if (copy.passportNumber) copy.passportNumber = maskedTaxiNumber(copy.passportNumber);
  return copy as T;
}

function identityInputFromBody(body: Record<string, any>): IdentityInput {
  const isPassport = String(body.identityDocumentType || '').toUpperCase() === 'PASSPORT';
  return isPassport
    ? {
        documentType: 'PASSPORT',
        number: body.passportNumber,
        issuingCountryIso2: body.passportIssueCountry,
        nationalityIso2: body.nationality,
        expiryDate: body.passportExpiry,
        dateOfBirth: body.dateOfBirth,
      }
    : { documentType: 'SA_ID', number: body.saIdNumber };
}

function hasIdentityNumber(body: Record<string, any>): boolean {
  return Boolean(String(body.saIdNumber || body.passportNumber || '').trim());
}

/**
 * Identity for a taxi journey: South African ID (13 digits, date, citizenship digit,
 * check digit) or passport (letters kept, issuing country, nationality, unexpired).
 * Returns masked record fields plus the validated identity for restricted storage.
 */
export function operatorIdentity(
  body: Record<string, any>,
  today = todayJohannesburg(),
  purpose: IdentityPurpose = 'TAXI_DRIVER'
) {
  const result = validateIdentity(identityInputFromBody(body), purpose, today);
  if (!result.ok) {
    const code = Object.values(result.fieldErrors)[0] || 'IDENTITY_INVALID';
    throw new TaxiError(400, code, result.message);
  }
  const identity = result.identity;
  const isPassport = identity.documentType === 'PASSPORT';
  return {
    identityDocumentType: identity.documentType,
    saIdNumber: isPassport ? '' : maskedTaxiNumber(identity.number),
    passportNumber: isPassport ? maskedTaxiNumber(identity.number) : '',
    passportIssueCountry: isPassport ? identity.issuingCountryIso2 : '',
    nationality: identity.nationalityIso2,
    passportExpiry: identity.expiryDate,
    idNumberLast4: identity.numberLast4,
    identity,
  };
}

async function storeTaxiIdentity(
  db: TaxiDb,
  key: string,
  identity: ValidIdentity,
  meta: { subjectUid?: string | null; applicationId?: string | null; source: string }
) {
  const store = taxiIdentityStore(db);
  const existing = await store.get(key);
  await store.set(key, buildPrivateRecord(identity, { ...meta, createdAt: existing?.createdAt }));
}

function saMobile(value: unknown) {
  const phone = String(value || '').replace(/[\s-]/g, '');
  if (!/^(?:\+27|27|0)[6-8]\d{8}$/.test(phone)) {
    throw new TaxiError(400, 'BAD_PHONE', 'Enter a South African mobile number, for example 0712345678.');
  }
  return phone;
}

function languageList(body: Record<string, any>) {
  const raw = Array.isArray(body.languages) ? body.languages : String(body.languages || '').split(',');
  return raw.map((item: unknown) => clip(item, 40)).filter(Boolean).slice(0, 8);
}

function normalizeRequestedServices(body: Record<string, any>) {
  const raw = body.servicesRequested;
  let list: string[] = [];
  if (Array.isArray(raw)) list = raw.map((item) => String(item)).filter((item) => TAXI_SERVICES.includes(item));
  else if (raw === 'BOTH') list = ['LOCAL', 'LONG_DISTANCE'];
  else if (TAXI_SERVICES.includes(String(raw))) list = [String(raw)];
  if (!list.length) {
    throw new TaxiError(400, 'BAD_SERVICE', 'Choose Local, Long-Distance, School, Work, or a combination. Selecting a service does not approve it.');
  }
  const token = list.length === 1 ? list[0] : list.length === 2 && list.includes('LOCAL') && list.includes('LONG_DISTANCE') ? 'BOTH' : list.join(',');
  return { token, list };
}

function documentState(body: Record<string, any>, key: string, hasDetail: boolean) {
  const marks = body.documentMarks && typeof body.documentMarks === 'object' ? body.documentMarks : {};
  const mark = marks[key];
  const captured = mark === true || mark?.submitted === true;
  return hasDetail || captured ? 'SUBMITTED' : 'NOT_STARTED';
}

export async function registerOperator(db: TaxiDb, uid: string, body: Record<string, any>) {
  const required = ['fullName', 'phone', 'email', 'servicesRequested'];
  for (const field of required) {
    if (!body[field] || (Array.isArray(body[field]) && body[field].length === 0)) {
      throw new TaxiError(400, 'MISSING_FIELD', `${field} is required.`);
    }
  }
  const services = normalizeRequestedServices(body);
  const existing = await db.get(COL.operators, uid);
  const accountKind = body.accountKind === 'FLEET_OWNER' ? 'FLEET_OWNER' : 'INDEPENDENT_DRIVER';
  if (existing?.accountKind && existing.accountKind !== accountKind) {
    throw new TaxiError(
      409,
      'ROLE_CONFLICT',
      'This sign-in already has a different Elite Taxi role. A Taxi Driver application and a Fleet Owner application stay on separate records.'
    );
  }
  if (accountKind === 'FLEET_OWNER' && !body.businessName) {
    throw new TaxiError(400, 'MISSING_FIELD', 'A fleet application needs a registered business name.');
  }
  if (accountKind === 'INDEPENDENT_DRIVER' && (body.businessName || body.companyRegistration || body.fleetSize)) {
    throw new TaxiError(400, 'ROLE_MIXED', 'A taxi driver application cannot include a fleet business. Register a Taxi Fleet on its own journey.');
  }
  if (accountKind === 'FLEET_OWNER' && (body.licenceNumber || body.prdpNumber)) {
    throw new TaxiError(400, 'ROLE_MIXED', 'A fleet owner is not registered as the driver. Add drivers after the business is verified.');
  }
  const experienceIn = body.experience && typeof body.experience === 'object' ? body.experience : {};
  if (existing?.accountStatus === 'SUSPENDED') {
    throw new TaxiError(403, 'OPERATOR_SUSPENDED', 'This operator account is suspended. Contact Elite Go support.');
  }
  const keepActive = existing?.accountStatus === 'ACTIVE';
  let identityFields: Record<string, any>;
  if (hasIdentityNumber(body) || !existing?.identityRef) {
    if (!hasIdentityNumber(body)) {
      throw new TaxiError(400, 'IDENTITY_REQUIRED', 'Enter a South African ID number or passport details.');
    }
    const { identity, ...masked } = operatorIdentity(body, undefined, accountKind === 'FLEET_OWNER' ? 'FLEET_OWNER' : 'TAXI_DRIVER');
    const current = existing?.identityRef ? await taxiIdentityStore(db).get(existing.identityRef) : null;
    const changed = !current || current.documentType !== identity.documentType || current.number !== identity.number;
    if (changed && existing?.documents?.identity === 'VERIFIED') {
      throw new TaxiError(409, 'IDENTITY_LOCKED', 'This identity document is already verified. Contact Elite Go support to change it.');
    }
    await storeTaxiIdentity(db, uid, identity, { subjectUid: uid, source: accountKind });
    identityFields = { ...masked, identityRef: uid };
  } else {
    identityFields = {
      identityDocumentType: existing.identityDocumentType,
      saIdNumber: maskedTaxiNumber(existing.saIdNumber),
      passportNumber: maskedTaxiNumber(existing.passportNumber),
      passportIssueCountry: existing.passportIssueCountry || '',
      nationality: existing.nationality || '',
      passportExpiry: existing.passportExpiry || '',
      idNumberLast4: existing.idNumberLast4 || '',
      identityRef: existing.identityRef,
    };
  }
  const identity = identityFields;
  const operator = {
    operatorId: uid,
    uid,
    accountKind,
    fullName: clip(body.fullName, 120),
    ...identityFields,
    dateOfBirth: clip(body.dateOfBirth, 10),
    phone: saMobile(body.phone),
    languages: languageList(body),
    applicationReference: existing?.applicationReference || `EGT${randomBytes(3).toString('hex').toUpperCase()}`,
    email: clip(body.email, 120),
    residentialAddress: clip(body.residentialAddress, 200),
    emergencyContact: clip(body.emergencyContact, 120),
    licenceNumber: accountKind === 'FLEET_OWNER' ? '' : clip(body.licenceNumber, 40),
    licenceCode: accountKind === 'FLEET_OWNER' ? '' : clip(body.licenceCode, 12),
    prdpNumber: accountKind === 'FLEET_OWNER' ? '' : clip(body.prdpNumber, 40),
    prdpCategory: accountKind === 'FLEET_OWNER' ? '' : clip(body.prdpCategory, 40),
    prdpExpiry: accountKind === 'FLEET_OWNER' ? '' : clip(body.prdpExpiry, 10),
    servicesRequested: services.token,
    servicesRequestedList: services.list,
    servicesApproved: existing?.servicesApproved || [],
    experience: {
      yearsInTransport: clip(experienceIn.yearsInTransport, 40),
      operatedMinibus: experienceIn.operatedMinibus === true,
      previousServices: clip(experienceIn.previousServices, 240),
      transportedLearners: experienceIn.transportedLearners === true,
      staffTransport: experienceIn.staffTransport === true,
      localExperience: experienceIn.localExperience === true,
      longDistanceExperience: experienceIn.longDistanceExperience === true,
      areasServed: clip(experienceIn.areasServed, 300),
      knownRoutes: clip(experienceIn.knownRoutes, 400),
      associationMember: experienceIn.associationMember === true,
      narrative: clip(experienceIn.narrative, 800),
      assessed: false,
    },
    businessName: clip(body.businessName, 160),
    tradingName: clip(body.tradingName, 160),
    companyRegistration: clip(body.companyRegistration, 40),
    businessAddress: clip(body.businessAddress, 200),
    authorisedRepresentative: clip(body.authorisedRepresentative, 120),
    fleetSize: Math.max(0, Number(body.fleetSize || 0)),
    documents: {
      personal: documentState(body, 'personal', Boolean(body.fullName)),
      identity: documentState(body, 'identity', Boolean(identity.saIdNumber || identity.passportNumber)),
      drivingLicence: documentState(body, 'drivingLicence', Boolean(body.licenceNumber)),
      prdp: documentState(body, 'prdp', Boolean(body.prdpNumber)),
      operatingLicence: documentState(body, 'operatingLicence', Boolean(body.operatingLicenceNumber)),
      association: documentState(body, 'association', Boolean(body.associationName)),
      ...(accountKind === 'FLEET_OWNER'
        ? {
            businessRegistration: documentState(
              body,
              'businessRegistration',
              Boolean(body.companyRegistration || body.businessName)
            ),
          }
        : {}),
    },
    documentNote: 'A captured photo is recorded as submitted metadata. It is not verified and the image is not stored in this application record.',
    operatingLicenceNumber: clip(body.operatingLicenceNumber, 40),
    authorisedRoute: clip(body.authorisedRoute, 200),
    associationName: clip(body.associationName || experienceIn.associationName, 120),
    membershipNumber: clip(body.membershipNumber, 40),
    rankName: clip(body.rankName, 120),
    operatingAreas: clip(body.operatingAreas, 300),
    knownRoutes: clip(body.knownRoutes || experienceIn.knownRoutes, 400),
    declarationAccepted: body.declarationAccepted === true,
    accountStatus: keepActive ? 'ACTIVE' : 'UNDER_REVIEW',
    applicationStatus: keepActive ? 'ACTIVE' : 'SUBMITTED',
    activationBlockedReason: keepActive
      ? ''
      : 'Submitted for review. Selecting a service does not approve it. Documents, Fresh Taxi inspection and membership are still outstanding.',
    isTermsAccepted: body.isTermsAccepted === true || existing?.isTermsAccepted === true,
    isPrivacyAcknowledged: body.isPrivacyAcknowledged === true || existing?.isPrivacyAcknowledged === true,
    termsVersion: clip(body.termsVersion, 40) || existing?.termsVersion || null,
    privacyVersion: clip(body.privacyVersion, 40) || existing?.privacyVersion || null,
    acceptedAt: body.isTermsAccepted === true ? now() : existing?.acceptedAt || null,
    ...(existing?.documentStoragePaths ? {
      documentStoragePaths: existing.documentStoragePaths,
      documentMeta: existing.documentMeta || {},
      documentHistory: existing.documentHistory || [],
      documentRejectionReasons: existing.documentRejectionReasons || {},
    } : {}),
    updatedAt: now(),
    createdAt: existing?.createdAt || now(),
  };
  for (const kind of Object.keys(existing?.documentStoragePaths || {})) {
    if (existing?.documents?.[kind]) (operator.documents as Record<string, string>)[kind] = existing.documents[kind];
  }
  await db.set(COL.operators, uid, operator);
  if (accountKind === 'FLEET_OWNER') {
    await registerFleet(db, uid, {
      ownerName: operator.fullName,
      businessName: operator.businessName,
      companyRegistration: operator.companyRegistration,
      phone: operator.phone,
      email: operator.email,
      businessAddress: operator.businessAddress,
      businessType: body.businessType,
      yearsOperatingFleet: body.yearsOperatingFleet,
      areasServed: body.operatingAreas,
    });
  }
  await audit(db, uid, 'OPERATOR_SUBMITTED', { services: services.list, accountKind });
  return publicOperator(operator);
}

export async function myOperator(db: TaxiDb, uid: string) {
  const operator = await db.get(COL.operators, uid);
  return operator ? publicOperator(operator) : null;
}

export function publicOperator(operator: Record<string, any>) {
  return maskTaxiIdentity(operator);
}

function fleetDriverView(operator: Record<string, any>) {
  const { documentStoragePaths, documentMeta, documentHistory, residentialAddress, emergencyContact, dateOfBirth, licenceNumber, prdpNumber, ...view } = publicOperator(operator);
  return view;
}

export async function registerFleet(db: TaxiDb, uid: string, body: Record<string, any>) {
  if (!body.ownerName || !body.phone) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Owner name and phone are required.');
  }
  if (!body.businessName) {
    throw new TaxiError(400, 'MISSING_FIELD', 'A fleet application needs a registered business name.');
  }
  const existing = await db.get(COL.fleets, uid);
  const fleetId = existing?.fleetId || uid;
  const outstanding = [
    body.companyRegistration ? null : 'Company registration',
    body.businessAddress ? null : 'Business address',
  ].filter(Boolean);
  const fleet = {
    fleetId,
    ownerUid: uid,
    ownerName: clip(body.ownerName, 120),
    businessName: clip(body.businessName, 160),
    tradingName: clip(body.tradingName, 160),
    businessType: clip(body.businessType, 80),
    companyRegistration: clip(body.companyRegistration, 40),
    phone: saMobile(body.phone),
    email: clip(body.email, 120),
    businessAddress: clip(body.businessAddress, 200),
    authorisedRepresentative: clip(body.authorisedRepresentative || body.ownerName, 120),
    yearsOperatingFleet: clip(body.yearsOperatingFleet, 40),
    areasServed: clip(body.areasServed, 300),
    applicationReference: existing?.applicationReference || `EGF${randomBytes(3).toString('hex').toUpperCase()}`,
    applicationStatus: existing?.applicationStatus || 'SUBMITTED',
    accountStatus: existing?.accountStatus || 'UNDER_REVIEW',
    documents: {
      businessRegistration: body.companyRegistration ? 'SUBMITTED' : 'NOT_STARTED',
      representativeIdentity: 'SUBMITTED',
    },
    outstanding,
    vehicleApprovalSeparate: true,
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };
  await db.set(COL.fleets, fleetId, fleet);
  await audit(db, uid, 'FLEET_SUBMITTED', { fleetId, reference: fleet.applicationReference });
  return fleet;
}

export async function fleetDashboard(db: TaxiDb, uid: string) {
  const fleet = await db.get(COL.fleets, uid);
  if (!fleet || fleet.ownerUid !== uid) {
    throw new TaxiError(404, 'NO_FLEET', 'This account does not have a fleet application.');
  }
  const owner = await db.get(COL.operators, uid);
  if (owner?.accountKind === 'FLEET_OWNER') {
    fleet.applicationStatus = owner.applicationStatus;
    fleet.accountStatus = owner.accountStatus;
    fleet.activationBlockedReason = owner.activationBlockedReason || '';
    fleet.updatedAt = now();
    await db.set(COL.fleets, fleet.fleetId || uid, fleet);
  }
  const vehicles = (await db.list(COL.vehicles, { field: 'ownerUid', value: uid })).map((row) => row.data).filter((row) => row.ownerUid === uid && row.fleetId === fleet.fleetId && row.operatingStatus !== 'DUPLICATE_HELD' && row.operatingStatus !== 'REMOVED');
  const assignments = (await db.list(COL.assignments, { field: 'ownerUid', value: uid })).map((row) => row.data).filter((row) => row.ownerUid === uid);
  const drivers = [];
  for (const assignment of assignments) {
    const operator = await db.get(COL.operators, assignment.driverUid);
    if (operator) drivers.push({ assignmentStatus: assignment.status, vehicleId: assignment.vehicleId, operator: fleetDriverView(operator) });
  }
  const invitations = (await db.list(COL.invitations, { field: 'fleetId', value: fleet.fleetId })).map((row) => row.data).filter((row) => row.fleetId === fleet.fleetId);
  const sponsoredDrivers = (await db.list(COL.sponsoredDrivers, { field: 'fleetId', value: fleet.fleetId })).map((row) => row.data).filter((row) => row.fleetId === fleet.fleetId).map(maskTaxiIdentity);
  const assignedDriverUids = new Set(assignments.filter((row) => row.status === 'ACTIVE').map((row) => row.driverUid));
  const linkedDrivers = (await db.list(COL.operators, { field: 'sponsoredByFleetId', value: uid }))
    .map((row) => row.data)
    .filter(
      (row) =>
        row.sponsoredByFleetId === uid &&
        row.accountKind !== 'FLEET_OWNER' &&
        (row.uid === row.operatorId || row.uid || row.operatorId)
    )
    .map((operator) => {
      const driverUid = operator.uid || operator.operatorId;
      return {
        linkStatus: 'FLEET_LINKED',
        sponsoredByFleetId: operator.sponsoredByFleetId,
        fleetId: operator.fleetId || fleet.fleetId,
        hasActiveAssignment: assignedDriverUids.has(driverUid),
        operator: fleetDriverView(operator),
        // Operational membership visibility only — never payment secrets or provider credentials.
        membershipSummaryPromiseUid: driverUid,
      };
    });
  const linkedWithMembership = [];
  for (const row of linkedDrivers) {
    const billing = await billingFor(db, row.membershipSummaryPromiseUid);
    const covered = billing.find((item) => item.status === 'COVERED_BY_FLEET');
    const payable = billing.find((item) => item.kind === 'INDEPENDENT' && item.coverage !== 'COVERED_BY_FLEET');
    const membershipStatus = covered?.status || payable?.status || 'AWAITING_PAYMENT';
    const { membershipSummaryPromiseUid, ...rest } = row;
    linkedWithMembership.push({
      ...rest,
      membershipStatus,
      membershipKind: covered?.kind || payable?.kind || null,
      membershipInvoiceReference: covered?.invoiceReference || payable?.invoiceReference || null,
      operationalStatus: rest.operator?.operationalStatus || 'OFFLINE',
    });
  }
  return {
    fleet,
    vehicles,
    assignments,
    drivers,
    linkedDrivers: linkedWithMembership,
    counts: {
      vehicles: vehicles.length,
      pendingVehicles: vehicles.filter((row) => row.operatingStatus !== 'FRESH_CERTIFIED').length,
      activeAssignments: assignments.filter((row) => row.status === 'ACTIVE').length,
      linkedDrivers: linkedDrivers.length,
      pendingInvitations: invitations.filter((row) => row.status === 'INVITED').length,
      driverApplications: sponsoredDrivers.length,
    },
    sponsoredDrivers,
    invitations: invitations.map(({ tokenHash, ...row }) => row),
    subscription: await billingFor(db, uid),
    note: 'This desk shows only the signed-in fleet. Another fleet cannot read it. Vehicle approval is separate from the fleet application. Pending invitations are not accepted drivers. Linked drivers are not vehicle assignments.',
  };
}

import { coerceMinTaxiVehicleYear, evaluateTaxiVehicle } from '../services/vehiclePolicy';

async function taxiVehicleCheck(db: TaxiDb, vehicle: Record<string, any>) {
  const policy = await db.get('config', 'vehiclePolicy');
  return evaluateTaxiVehicle(vehicle, coerceMinTaxiVehicleYear(policy?.minTaxiVehicleYear));
}

function registrationKey(value: unknown): string {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
}

export async function addVehicle(db: TaxiDb, uid: string, body: Record<string, any>): Promise<Record<string, any>> {
  const fleet = await db.get(COL.fleets, uid);
  const operator = await db.get(COL.operators, uid);
  if (!fleet && !operator) {
    throw new TaxiError(403, 'NO_PROFILE', 'Register as a taxi operator or fleet before adding a vehicle.');
  }
  if (!body.registration || !body.capacity) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Vehicle registration and seating capacity are required.');
  }
  const capacity = Number(body.capacity);
  if (!Number.isFinite(capacity) || capacity < 1 || capacity > 22) {
    throw new TaxiError(400, 'BAD_CAPACITY', 'Seating capacity must be between 1 and 22.');
  }
  const registration = registrationKey(body.registration);
  if (!registration) throw new TaxiError(400, 'BAD_REGISTRATION', 'Enter a vehicle registration.');
  const existing = (await db.list(COL.vehicles)).map((row) => row.data).find((row) =>
    row.ownerUid === uid
    && row.operatingStatus !== 'REMOVED'
    && row.operatingStatus !== 'DUPLICATE_HELD'
    && (registrationKey(row.registration) === registration || (body.clientRequestId && row.clientRequestId === body.clientRequestId))
  );
  if (existing) {
    return { ...existing, replayed: true };
  }
  const eligibility = await taxiVehicleCheck(db, { year: body.year, capacity, makeModel: body.makeModel });
  if (!eligibility.eligible && !eligibility.manualReview) {
    await audit(db, uid, 'VEHICLE_REJECTED_ELIGIBILITY', { registration, code: eligibility.code });
    throw new TaxiError(422, eligibility.code, eligibility.message);
  }
  const vehicleId = id('veh');
  const vehicle = {
    vehicleId,
    ownerUid: uid,
    fleetId: fleet?.fleetId || null,
    clientRequestId: body.clientRequestId ? String(body.clientRequestId).slice(0, 80) : registration,
    registration,
    makeModel: String(body.makeModel || ''),
    year: String(body.year || ''),
    colour: String(body.colour || ''),
    capacity,
    vehicleClass: eligibility.vehicleClass,
    taxiCategoryApproved: eligibility.eligible,
    eligibilityCode: eligibility.code,
    manualReviewRequired: eligibility.manualReview,
    eligibility: {
      outcome: eligibility.eligible ? 'ELIGIBLE' : 'MANUAL_REVIEW',
      code: eligibility.code,
      message: eligibility.message,
      vehicleClass: eligibility.vehicleClass,
      reasons: eligibility.eligible ? [] : [{ code: eligibility.code, message: eligibility.message, outcome: 'MANUAL_REVIEW' }],
      evaluatedAt: now(),
    },
    serviceType: ['LOCAL', 'LONG_DISTANCE', 'BOTH'].includes(body.serviceType) ? body.serviceType : 'LOCAL',
    servicesEligible: Array.isArray(body.servicesEligible)
      ? body.servicesEligible.filter((item: string) => TAXI_SERVICES.includes(item))
      : [],
    operatingLicenceNumber: String(body.operatingLicenceNumber || ''),
    operatingStatus: eligibility.manualReview ? 'MANUAL_REVIEW_REQUIRED' : 'INSPECTION_REQUIRED',
    freshCertified: false,
    criticalDefectOpen: false,
    photoCount: Number(body.photoCount || 0),
    createdAt: now(),
    replayed: false,
  };
  await db.set(COL.vehicles, vehicleId, vehicle);
  await audit(db, uid, 'VEHICLE_ADDED', { vehicleId, registration });
  if (fleet) await refreshSubscription(db, uid, 'FLEET_VEHICLE');
  return vehicle;
}

export async function removeVehicle(db: TaxiDb, uid: string, vehicleId: string) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle || vehicle.ownerUid !== uid) throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only remove your own vehicle.');
  const active = (await db.list(COL.assignments)).some((row) => row.data.vehicleId === vehicleId && row.data.status === 'ACTIVE');
  if (active) throw new TaxiError(409, 'VEHICLE_ASSIGNED', 'Unassign the driver before removing this vehicle.');
  vehicle.operatingStatus = 'REMOVED';
  vehicle.removedAt = now();
  await db.set(COL.vehicles, vehicleId, vehicle);
  await audit(db, uid, 'VEHICLE_REMOVED', { vehicleId });
  const fleet = await db.get(COL.fleets, uid);
  if (fleet) await refreshSubscription(db, uid, 'FLEET_VEHICLE');
  return vehicle;
}

export async function resolveVehicleEligibilityReview(db: TaxiDb, adminUid: string, vehicleId: string, body: Record<string, any>) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  if (vehicle.manualReviewRequired !== true) throw new TaxiError(409, 'NOT_AWAITING_REVIEW', 'This vehicle is not awaiting an eligibility review.');
  if (vehicle.ownerUid === adminUid) throw new TaxiError(403, 'SELF_REVIEW_FORBIDDEN', 'You cannot review your own vehicle.');
  const decision = String(body.decision || '').toUpperCase();
  if (decision !== 'APPROVE' && decision !== 'REJECT') throw new TaxiError(400, 'BAD_DECISION', 'Decision must be APPROVE or REJECT.');
  const reason = clip(body.reason, 400);
  if (reason.length < 10) throw new TaxiError(400, 'REASON_REQUIRED', 'A decision reason of at least 10 characters is required.');
  const c = body.corrections && typeof body.corrections === 'object' ? body.corrections : {};
  const year = c.year !== undefined ? String(c.year).trim() : vehicle.year;
  const capacity = c.capacity !== undefined ? Number(c.capacity) : Number(vehicle.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 22) throw new TaxiError(400, 'BAD_CAPACITY', 'Seating capacity must be between 1 and 22.');
  const makeModel = c.make !== undefined || c.model !== undefined ? [clip(c.make, 60), clip(c.model, 80)].filter(Boolean).join(' ') : vehicle.makeModel;
  const evaluation = await taxiVehicleCheck(db, { year, capacity, makeModel });
  if (decision === 'APPROVE' && !evaluation.eligible) {
    await audit(db, adminUid, 'VEHICLE_ELIGIBILITY_APPROVAL_BLOCKED', { vehicleId, code: evaluation.code, reason });
    throw new TaxiError(422, evaluation.code, evaluation.message);
  }
  const at = now();
  const approved = decision === 'APPROVE';
  if (approved) Object.assign(vehicle, { year, capacity, makeModel, vehicleClass: evaluation.vehicleClass });
  Object.assign(vehicle, {
    manualReviewRequired: false,
    manualReviewReason: reason,
    manualReviewBy: adminUid,
    manualReviewAt: at,
    taxiCategoryApproved: approved,
    eligibilityCode: approved ? 'ADMIN_APPROVED' : 'ADMIN_REJECTED',
    operatingStatus: approved ? 'INSPECTION_REQUIRED' : 'REJECTED_ELIGIBILITY',
    eligibility: {
      outcome: approved ? 'ELIGIBLE' : 'REJECTED',
      code: approved ? 'ADMIN_APPROVED' : 'ADMIN_REJECTED',
      message: reason,
      vehicleClass: evaluation.vehicleClass,
      reasons: approved ? [] : [{ code: 'ADMIN_REJECTED', message: reason, outcome: 'REJECTED' }],
      evaluatedAt: at,
    },
    updatedAt: at,
  });
  await db.set(COL.vehicles, vehicleId, vehicle);
  await audit(db, adminUid, approved ? 'VEHICLE_ELIGIBILITY_APPROVED' : 'VEHICLE_ELIGIBILITY_REJECTED', { vehicleId, reason, corrections: c });
  return vehicle;
}

export async function recordInspection(db: TaxiDb, inspectorUid: string, body: Record<string, any>) {
  const vehicle = await db.get(COL.vehicles, body.vehicleId);
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  if (vehicle.manualReviewRequired === true) throw new TaxiError(409, 'ELIGIBILITY_REVIEW_PENDING', 'Resolve the vehicle eligibility review before recording an inspection.');
  if (vehicle.operatingStatus === 'REJECTED_ELIGIBILITY') throw new TaxiError(409, 'ELIGIBILITY_REJECTED', 'This vehicle was rejected in eligibility review.');
  const defects = Array.isArray(body.defects) ? body.defects : [];
  const critical = defects.some((d: any) => d.severity === 'CRITICAL' && d.resolved !== true);
  const passed = body.outcome === 'PASS' && !critical;
  if (passed) {
    const eligibility = await taxiVehicleCheck(db, vehicle);
    if (!eligibility.eligible) throw new TaxiError(422, eligibility.code, eligibility.message);
  }
  const inspectionId = id('ins');
  const inspection = {
    inspectionId,
    vehicleId: vehicle.vehicleId,
    inspectorUid,
    inspectedAt: now(),
    nextInspectionDate: body.nextInspectionDate || null,
    defects,
    outcome: passed ? 'PASS' : 'FAIL',
    certificateStatus: passed ? 'FRESH_CERTIFIED' : critical ? 'SUSPENDED' : 'INSPECTION_REQUIRED',
    note: 'An uploaded document is not an inspection. This record is created by an authorised inspector.',
  };
  vehicle.operatingStatus = inspection.certificateStatus;
  vehicle.freshCertified = passed;
  vehicle.criticalDefectOpen = critical;
  vehicle.latestInspectionId = inspectionId;
  vehicle.inspectorUid = inspectorUid;
  vehicle.inspectedAt = inspection.inspectedAt;
  vehicle.nextInspectionDate = inspection.nextInspectionDate;
  await db.set(COL.inspections, inspectionId, inspection);
  await db.set(COL.vehicles, vehicle.vehicleId, vehicle);
  await audit(db, inspectorUid, 'INSPECTION_RECORDED', { inspectionId, vehicleId: vehicle.vehicleId, critical });
  return inspection;
}

const REQUIRED_TAXI_SCAN_VIEWS = [
  'vehicle_front',
  'vehicle_rear',
  'vehicle_left',
  'vehicle_right',
  'passenger_seats',
  'taxi_meter',
  'licence_disc',
  'association_permit',
] as const;

function publicInspectionScan(row: Record<string, any>) {
  return {
    scanId: row.scanId,
    taxiDriverUid: row.taxiDriverUid,
    fleetId: row.fleetId || null,
    vehicleId: row.vehicleId || null,
    vehicleRegistration: row.vehicleRegistration || '',
    kind: row.kind || 'INITIAL',
    reviewStatus: row.reviewStatus || 'AWAITING_MANUAL_REVIEW',
    rejectionReason: row.rejectionReason || null,
    correctionInstructions: row.correctionInstructions || null,
    photos: Array.isArray(row.photos) ? row.photos : [],
    createdAt: row.createdAt || null,
    reviewedAt: row.reviewedAt || null,
    reviewedBy: row.reviewedBy || null,
    note:
      row.note ||
      'Taxi Scan is queued for an authorised safety reviewer. Submitting photos does not set Fresh Certified.',
  };
}

/**
 * Driver/fleet owner submits a Taxi Scan photo pack for manual review.
 * Does not award Fresh Certified — only /admin decide / recordInspection may.
 */
export async function submitInspectionScan(db: TaxiDb, uid: string, body: Record<string, any>) {
  const vehicleRegistration = clip(String(body.vehicleRegistration || ''), 32).toUpperCase();
  if (!vehicleRegistration) {
    throw new TaxiError(400, 'REGISTRATION_REQUIRED', 'vehicleRegistration is required.');
  }
  const kind = String(body.kind || 'INITIAL').toUpperCase();
  if (!['INITIAL', 'PERIODIC_RENEWAL', 'RESUBMISSION'].includes(kind)) {
    throw new TaxiError(400, 'BAD_KIND', 'kind must be INITIAL, PERIODIC_RENEWAL, or RESUBMISSION.');
  }
  const photosIn = Array.isArray(body.photos) ? body.photos : [];
  const byKey = new Map<string, Record<string, any>>();
  for (const raw of photosIn) {
    if (!raw || typeof raw !== 'object') continue;
    const viewKey = String(raw.viewKey || '').trim();
    if (!viewKey) continue;
    byKey.set(viewKey, {
      viewKey,
      storagePath: String(raw.storagePath || ''),
      capturedAt: Number(raw.capturedAt) || now(),
      mimeType: String(raw.mimeType || 'image/jpeg'),
      byteSize: Number(raw.byteSize) || 0,
      sha256: String(raw.sha256 || '').slice(0, 64),
    });
  }
  const missing = REQUIRED_TAXI_SCAN_VIEWS.filter((k) => !byKey.has(k));
  if (missing.length) {
    throw new TaxiError(
      400,
      'PHOTOS_INCOMPLETE',
      `Capture all required Taxi Scan views before submitting: ${missing.join(', ')}`
    );
  }

  let vehicleId = String(body.vehicleId || '').trim() || null;
  let vehicle: Record<string, any> | null = vehicleId ? await db.get(COL.vehicles, vehicleId) : null;
  if (!vehicle) {
    const all = await db.list(COL.vehicles);
    vehicle =
      all
        .map((r) => r.data)
        .find(
          (v) =>
            String(v.registration || '').toUpperCase() === vehicleRegistration &&
            (v.ownerUid === uid || v.assignedDriverUid === uid)
        ) || null;
    vehicleId = vehicle?.vehicleId || null;
  }
  // EMULATOR_PILOT only: if the operator has no enrolled vehicle yet, link a stub from the
  // submitted registration so admin APPROVE → recordInspection can complete. Production must enroll first.
  if (!vehicle && isEmulatorPilotRuntime()) {
    const operator = await db.get(COL.operators, uid);
    if (operator) {
      vehicleId = id('veh');
      vehicle = {
        vehicleId,
        ownerUid: uid,
        fleetId: body.fleetId ? String(body.fleetId) : null,
        registration: vehicleRegistration,
        makeModel: String(body.makeModel || 'PILOT'),
        year: String(body.year || ''),
        colour: String(body.colour || ''),
        capacity: Number(body.capacity) > 0 ? Number(body.capacity) : 16,
        serviceType: 'LOCAL',
        servicesEligible: [],
        operatingLicenceNumber: '',
        operatingStatus: 'INSPECTION_REQUIRED',
        freshCertified: false,
        criticalDefectOpen: false,
        photoCount: REQUIRED_TAXI_SCAN_VIEWS.length,
        createdAt: now(),
        note: 'EMULATOR_PILOT auto-linked vehicle from Taxi Scan registration — not a production enrollment.',
      };
      await db.set(COL.vehicles, vehicleId, vehicle);
    }
  }
  if (vehicle && vehicle.ownerUid !== uid && vehicle.assignedDriverUid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only submit a Taxi Scan for a vehicle you own or are assigned to.');
  }

  const scanId = id('tscan');
  const scan = {
    scanId,
    taxiDriverUid: uid,
    fleetId: body.fleetId ? String(body.fleetId) : vehicle?.fleetId || null,
    vehicleId,
    vehicleRegistration,
    kind,
    reviewStatus: 'AWAITING_MANUAL_REVIEW',
    rejectionReason: null,
    correctionInstructions: null,
    photos: REQUIRED_TAXI_SCAN_VIEWS.map((k) => byKey.get(k)),
    createdAt: now(),
    reviewedAt: null,
    reviewedBy: null,
    note: 'API-owned Taxi Scan. Client Firestore/Storage writes are not used. Fresh Certified requires authorised decide.',
  };
  await db.set(COL.inspectionScans, scanId, scan);
  if (vehicle && vehicleId) {
    vehicle.inspectionStatus = 'AWAITING_MANUAL_REVIEW';
    vehicle.lastScanId = scanId;
    vehicle.updatedAt = now();
    await db.set(COL.vehicles, vehicleId, vehicle);
  }
  await audit(db, uid, 'TAXI_INSPECTION_SCAN_SUBMITTED', {
    scanId,
    vehicleId,
    vehicleRegistration,
    photosCount: REQUIRED_TAXI_SCAN_VIEWS.length,
  });
  return { scan: publicInspectionScan(scan) };
}

export async function getLatestInspectionScan(db: TaxiDb, uid: string) {
  const rows = await db.list(COL.inspectionScans);
  const mine = rows
    .map((r) => r.data)
    .filter((row) => row.taxiDriverUid === uid)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const latest = mine[0] || null;
  return { scan: latest ? publicInspectionScan(latest) : null };
}

/**
 * Safety/ops decide on a submitted Taxi Scan. Approve runs recordInspection (Fresh Certified path).
 */
export async function decideInspectionScan(
  db: TaxiDb,
  actorUid: string,
  scanId: string,
  body: Record<string, any>
) {
  const scan = await db.get(COL.inspectionScans, scanId);
  if (!scan) throw new TaxiError(404, 'SCAN_NOT_FOUND', 'Taxi Scan not found.');
  if (scan.reviewStatus !== 'AWAITING_MANUAL_REVIEW' && scan.reviewStatus !== 'CORRECTIONS_REQUESTED') {
    throw new TaxiError(409, 'SCAN_NOT_PENDING', `Scan is already ${scan.reviewStatus}.`);
  }
  const decision = String(body.decision || '').toUpperCase();
  if (!['APPROVE', 'REJECT', 'REQUEST_CORRECTIONS'].includes(decision)) {
    throw new TaxiError(400, 'BAD_DECISION', 'decision must be APPROVE, REJECT, or REQUEST_CORRECTIONS.');
  }
  if (decision === 'APPROVE') {
    if (!scan.vehicleId) {
      throw new TaxiError(409, 'VEHICLE_REQUIRED', 'This scan has no linked vehicleId. Link a vehicle before approving.');
    }
    const inspection = await recordInspection(db, actorUid, {
      vehicleId: scan.vehicleId,
      outcome: 'PASS',
      defects: [],
      nextInspectionDate: body.nextInspectionDate || null,
    });
    scan.reviewStatus = 'APPROVED';
    scan.reviewedAt = now();
    scan.reviewedBy = actorUid;
    scan.rejectionReason = null;
    scan.correctionInstructions = null;
    scan.linkedInspectionId = inspection.inspectionId;
    await db.set(COL.inspectionScans, scanId, scan);
    await audit(db, actorUid, 'TAXI_INSPECTION_SCAN_APPROVED', { scanId, inspectionId: inspection.inspectionId });
    return { scan: publicInspectionScan(scan), inspection };
  }
  if (decision === 'REJECT') {
    const reason = clip(String(body.reason || ''), 400);
    if (!reason) throw new TaxiError(400, 'REASON_REQUIRED', 'reason is required when rejecting.');
    scan.reviewStatus = 'REJECTED';
    scan.rejectionReason = reason;
    scan.correctionInstructions = null;
    scan.reviewedAt = now();
    scan.reviewedBy = actorUid;
    await db.set(COL.inspectionScans, scanId, scan);
    if (scan.vehicleId) {
      const vehicle = await db.get(COL.vehicles, scan.vehicleId);
      if (vehicle) {
        vehicle.inspectionStatus = 'REJECTED';
        vehicle.updatedAt = now();
        await db.set(COL.vehicles, scan.vehicleId, vehicle);
      }
    }
    await audit(db, actorUid, 'TAXI_INSPECTION_SCAN_REJECTED', { scanId, reason });
    return { scan: publicInspectionScan(scan) };
  }
  const instructions = clip(String(body.correctionInstructions || body.reason || ''), 400);
  if (!instructions) {
    throw new TaxiError(400, 'INSTRUCTIONS_REQUIRED', 'correctionInstructions are required.');
  }
  scan.reviewStatus = 'CORRECTIONS_REQUESTED';
  scan.correctionInstructions = instructions;
  scan.reviewedAt = now();
  scan.reviewedBy = actorUid;
  await db.set(COL.inspectionScans, scanId, scan);
  await audit(db, actorUid, 'TAXI_INSPECTION_SCAN_CORRECTIONS', { scanId });
  return { scan: publicInspectionScan(scan) };
}

export async function reviewOperator(
  db: TaxiDb,
  actorUid: string,
  operatorId: string,
  body: Record<string, any>
) {
  const operator = await db.get(COL.operators, operatorId);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'Operator application not found.');
  const decision = String(body.decision || '');
  const reviewedDocs = body.documents && typeof body.documents === 'object' ? body.documents : {};
  const rejectionReasons: Record<string, string> = { ...(operator.documentRejectionReasons || {}) };
  for (const [key, state] of Object.entries(reviewedDocs)) {
    if (state === 'REJECTED') rejectionReasons[key] = clip(body.reason, 400) || 'Rejected during review.';
    else if (state === 'VERIFIED') delete rejectionReasons[key];
  }
  operator.documentRejectionReasons = rejectionReasons;
  if (['REJECTED', 'MORE_INFORMATION_REQUIRED', 'SUSPENDED'].includes(decision)) {
    if (operator.operationalStatus === 'ONLINE') operator.operationalStatus = 'OFFLINE';
    operator.accountStatus = decision;
    operator.applicationStatus = decision;
    operator.reviewReason = clip(body.reason, 400);
    operator.activationBlockedReason = operator.reviewReason || 'The application is not active.';
    operator.reviewedBy = actorUid;
    operator.reviewedAt = now();
    await db.set(COL.operators, operatorId, operator);
    await syncFleetReview(db, operator);
    await audit(db, actorUid, 'OPERATOR_REVIEWED', { operatorId, accountStatus: operator.accountStatus });
    await notify(db, operatorId, 'APPLICATION_UPDATE', 'Elite Taxi application updated', operator.activationBlockedReason);
    return publicOperator(operator);
  }
  const incomingDocs = body.documents && typeof body.documents === 'object' ? body.documents : {};
  operator.documents = { ...operator.documents, ...incomingDocs };
  if (Array.isArray(body.servicesApproved)) {
    operator.servicesApproved = body.servicesApproved.filter((item: string) => TAXI_SERVICES.includes(item));
  }
  const docs = operator.documents || {};
  // Fleet Owners are businesses — do not require driver licence / PrDP documents.
  const requiredDocs = operator.accountKind === 'FLEET_OWNER'
    ? ['identity', 'personal', 'businessRegistration']
    : ['identity', 'drivingLicence', 'prdp', 'operatingLicence'];
  const verified = requiredDocs.every((k) => docs[k] === 'VERIFIED');
  operator.accountStatus = verified ? 'APPROVED_PENDING_PAYMENT' : 'UNDER_REVIEW';
  operator.applicationStatus = verified ? 'APPROVED' : 'UNDER_REVIEW';
  operator.activationBlockedReason = verified
    ? 'Documents verified. Membership is still awaiting a verified external payment. This is not an active operator account.'
    : 'One or more required documents are not verified.';
  operator.reviewedBy = actorUid;
  operator.reviewedAt = now();
  await db.set(COL.operators, operatorId, operator);
  await syncFleetReview(db, operator);
  await audit(db, actorUid, 'OPERATOR_REVIEWED', { operatorId, accountStatus: operator.accountStatus });
  await notify(db, operatorId, 'APPLICATION_UPDATE', 'Elite Taxi application updated', operator.activationBlockedReason);
  return publicOperator(operator);
}

async function syncFleetReview(db: TaxiDb, operator: Record<string, any>) {
  if (operator.accountKind !== 'FLEET_OWNER') return;
  const fleet = await db.get(COL.fleets, operator.operatorId);
  if (!fleet || fleet.ownerUid !== operator.operatorId) return;
  fleet.applicationStatus = operator.applicationStatus;
  fleet.accountStatus = operator.accountStatus;
  fleet.updatedAt = now();
  await db.set(COL.fleets, operator.operatorId, fleet);
}

const BILLING_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const BILLING_DUE_MS = 7 * 24 * 60 * 60 * 1000;
const BILLING_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

/** Registered billable fleet vehicles: owned, not removed, not duplicate-held. Server-authoritative. */
function enrolledVehicles(rows: Array<Record<string, any>>, uid: string) {
  return rows.filter((row) => row.ownerUid === uid && row.operatingStatus !== 'REMOVED' && row.operatingStatus !== 'DUPLICATE_HELD');
}

export function billableFleetVehicleCount(rows: Array<Record<string, any>>, ownerUid: string): number {
  return enrolledVehicles(rows, ownerUid).length;
}

function derivedBillingStatus(sub: Record<string, any>) {
  if (sub.coverage === 'COVERED_BY_FLEET') {
    return sub.status === 'COVERED_BY_FLEET' ? 'COVERED_BY_FLEET' : 'FLEET_AWAITING_PAYMENT';
  }
  if (sub.coverage === 'SUPERSEDED_BY_FLEET') return 'NOT_CHARGED';
  if (!sub.paymentReference) {
    const clock = now();
    if (sub.graceUntil && clock > sub.graceUntil) return 'SUSPENDED';
    if (sub.dueAt && clock > sub.dueAt) return 'OVERDUE';
    return 'AWAITING_PAYMENT';
  }
  // Any stored reference is a sandbox record. Live charging is not implemented
  // (see src/platform/liveGates.ts). A missing SANDBOX: prefix, a client field,
  // or a stored status of ACTIVE cannot mean collected funds.
  return 'SANDBOX_RECORDED';
}

/** Membership gate for operations. Ignores a stored status of ACTIVE unless the derived status agrees. */
function membershipGateStatus(rows: Array<Record<string, any>>): 'COVERED_BY_FLEET' | 'SANDBOX_RECORDED' | 'AWAITING_PAYMENT' {
  const statuses = rows.map((row) => derivedBillingStatus(row));
  if (statuses.includes('COVERED_BY_FLEET')) return 'COVERED_BY_FLEET';
  if (statuses.includes('SANDBOX_RECORDED')) return 'SANDBOX_RECORDED';
  return 'AWAITING_PAYMENT';
}

export async function refreshSubscription(db: TaxiDb, uid: string, kind: 'INDEPENDENT' | 'FLEET_VEHICLE'): Promise<Record<string, any>> {
  const commercial = await configOf(db);
  // Independent membership does not need a full vehicle collection scan.
  const vehicles =
    kind === 'FLEET_VEHICLE'
      ? enrolledVehicles((await db.queryEq(COL.vehicles, 'ownerUid', uid, 100)).map((row) => row.data), uid)
      : [];
  const billableCount = kind === 'FLEET_VEHICLE' ? vehicles.length : 1;
  // Amount due is always recalculated from founder-approved commercial config — never from client body.
  const quote = subscriptionQuote({
    kind,
    vehicleCount: billableCount,
    independentMonthlyCents: commercial.independentMonthlyCents,
    fleetVehicleMonthlyCents: commercial.fleetVehicleMonthlyCents,
  });
  const existing = (await db.queryEq(COL.subscriptions, 'uid', uid, 40))
    .map((row) => row.data)
    .find((row) => row.uid === uid && row.kind === kind && row.coverage !== 'COVERED_BY_FLEET');
  const opened = existing?.periodStart || now();
  const subscription = {
    ...(existing || {}),
    subscriptionId: existing?.subscriptionId || id('sub'),
    uid,
    kind,
    amountCents: quote.amountCents,
    currency: 'ZAR',
    coversAssignedDriver: quote.coversAssignedDriver,
    enrolledVehicleIds: vehicles.map((row) => row.vehicleId),
    vehicleCount: billableCount,
    billableVehicleCount: kind === 'FLEET_VEHICLE' ? billableCount : null,
    unitPriceCents: kind === 'FLEET_VEHICLE' ? commercial.fleetVehicleMonthlyCents : commercial.independentMonthlyCents,
    priceSource: 'FOUNDER_APPROVED_COMMERCIAL',
    invoiceReference: existing?.invoiceReference || `INV-${randomBytes(3).toString('hex').toUpperCase()}`,
    invoiceDate: existing?.invoiceDate || opened,
    status: existing?.status || 'AWAITING_PAYMENT',
    periodStart: opened,
    periodEnd: opened + BILLING_MONTH_MS,
    dueAt: existing?.dueAt || opened + BILLING_DUE_MS,
    graceUntil: existing?.graceUntil || opened + BILLING_GRACE_MS,
    paymentCollectedByApp: false,
    paid: false,
    label: quote.label,
    createdAt: existing?.createdAt || opened,
    updatedAt: now(),
  };
  subscription.status = derivedBillingStatus(subscription);
  await db.set(COL.subscriptions, subscription.subscriptionId, subscription);
  return {
    ...subscription,
    message: 'No payment has been collected. An unpaid membership is not active. Amount is server-calculated from founder-approved prices.',
  };
}

export async function acceptMembershipTerms(db: TaxiDb, uid: string, kind: 'INDEPENDENT' | 'FLEET_VEHICLE') {
  return refreshSubscription(db, uid, kind);
}

export async function billingFor(db: TaxiDb, uid: string): Promise<Array<Record<string, any>>> {
  const rows = (await db.queryEq(COL.subscriptions, 'uid', uid, 40)).map((row) => row.data);
  return rows.map((row) => ({ ...row, status: derivedBillingStatus(row), paid: false, paymentCollectedByApp: false }));
}

const MEMBERSHIP_PAYMENT_PURPOSE = 'TAXI_MEMBERSHIP';
const SANDBOX_PROVIDER = 'ELITE_GO_SANDBOX';
const CHECKOUT_TTL_MS = 30 * 60 * 1000;

function publicPaymentView(row: Record<string, any>, includeSecret = false) {
  return {
    paymentId: row.paymentId,
    subscriptionId: row.subscriptionId,
    uid: row.uid,
    associationId: row.associationId || null,
    membershipId: row.membershipId || null,
    amountCents: row.amountCents,
    currency: row.currency || 'ZAR',
    purpose: row.purpose,
    status: row.status,
    provider: row.provider,
    providerReference: row.providerReference || null,
    paymentReference: row.paymentReference || null,
    invoiceReference: row.invoiceReference || null,
    environment: 'SANDBOX_ONLY',
    sandbox: true,
    liveChargingEnabled: false,
    paymentCollectedByApp: false,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    confirmedAt: row.confirmedAt || null,
    expiresAt: row.expiresAt || null,
    failureReason: row.failureReason || null,
    receipt: row.receipt || null,
    ...(includeSecret ? { checkoutSecret: row.checkoutSecret } : {}),
  };
}

async function activateSubscriptionFromVerifiedPayment(
  db: TaxiDb,
  actorUid: string,
  subscriptionId: string,
  paymentReference: string,
  paymentId?: string,
  meta: {
    settlementClass?: 'OPS_MANUAL_RECORD' | 'PROVIDER_TEST_VERIFIED' | 'SANDBOX_CHECKOUT';
    reason?: string | null;
  } = {}
) {
  const sub = await db.get(COL.subscriptions, subscriptionId);
  if (!sub) throw new TaxiError(404, 'SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
  const rawRef = paymentReference.trim();
  const isPaystackTest = rawRef.startsWith('PAYSTACK_TEST:') || rawRef.includes('PAYSTACK_TEST:');
  const sandboxRef = rawRef.startsWith('SANDBOX:') ? rawRef : `SANDBOX:${rawRef}`;
  const settlementClass =
    meta.settlementClass ||
    (isPaystackTest ? 'PROVIDER_TEST_VERIFIED' : 'OPS_MANUAL_RECORD');
  if (sub.paymentReference === sandboxRef && (sub.status === 'SANDBOX_RECORDED' || derivedBillingStatus(sub) === 'SANDBOX_RECORDED')) {
    return {
      ...sub,
      status: derivedBillingStatus(sub),
      replayed: true,
      settlementClass: sub.settlementClass || settlementClass,
      message: 'Sandbox reference already recorded for this membership.',
    };
  }
  if (sub.paymentReference && sub.paymentReference !== sandboxRef && derivedBillingStatus(sub) === 'SANDBOX_RECORDED') {
    throw new TaxiError(409, 'MEMBERSHIP_ALREADY_PAID', 'This membership already has a recorded payment reference.');
  }
  sub.paymentReference = sandboxRef;
  sub.status = 'SANDBOX_RECORDED';
  sub.paid = false;
  sub.paymentCollectedByApp = false;
  sub.settlementClass = settlementClass;
  sub.sandboxNote =
    settlementClass === 'PROVIDER_TEST_VERIFIED'
      ? 'Paystack TEST verified reference. Not live bank settlement. Distinct from ops manual record-payment.'
      : 'Ops/sandbox reference only. This is not a verified PSP live settlement and not a Paystack live charge.';
  sub.recordedBy = actorUid;
  sub.recordedAt = now();
  sub.recordReason = meta.reason || null;
  if (paymentId) sub.lastPaymentId = paymentId;
  sub.paymentHistory = Array.isArray(sub.paymentHistory) ? sub.paymentHistory : [];
  sub.paymentHistory.push({
    reference: sub.paymentReference,
    paymentId: paymentId || null,
    recordedAt: now(),
    sandbox: true,
    collected: false,
    settlementClass,
    recordedBy: actorUid,
    reason: meta.reason || null,
  });
  await db.set(COL.subscriptions, subscriptionId, sub);
  const operator = await db.get(COL.operators, sub.uid);
  if (operator && (operator.accountStatus === 'APPROVED_PENDING_PAYMENT' || operator.applicationStatus === 'APPROVED')) {
    operator.accountStatus = 'ACTIVE';
    operator.activationBlockedReason =
      settlementClass === 'PROVIDER_TEST_VERIFIED'
        ? 'Paystack TEST membership verified. Not live settlement; not a municipal permit.'
        : 'Sandbox/ops membership payment recorded. This is not a collected live payment and it does not replace a municipal permit.';
    await db.set(COL.operators, sub.uid, operator);
  }
  await audit(db, actorUid, 'SUBSCRIPTION_SANDBOX_RECORDED', {
    subscriptionId,
    paymentId: paymentId || null,
    settlementClass,
    reason: meta.reason || null,
  });
  void import('../services/emailDispatch').then(({ dispatchMembershipPayment }) => {
    dispatchMembershipPayment({
      uid: String(sub.uid || ''),
      relatedId: paymentId || subscriptionId,
      kind: 'RECEIPT',
      sandbox: true,
      amountCents: Number(sub.amountCents) || null,
    });
  }).catch(() => undefined);
  return {
    ...sub,
    status: derivedBillingStatus(sub),
    replayed: false,
    settlementClass,
    message:
      settlementClass === 'PROVIDER_TEST_VERIFIED'
        ? 'Paystack TEST reference stored. No live money claimed. Membership gate cleared for TEST eligibility.'
        : 'Ops/sandbox reference stored. No live money was collected. Membership payment gate cleared for sandbox eligibility.',
  };
}

export async function recordExternalPayment(
  db: TaxiDb,
  actorUid: string,
  subscriptionId: string,
  paymentReference: string,
  meta: { reason?: string; settlementClass?: 'OPS_MANUAL_RECORD' | 'PROVIDER_TEST_VERIFIED' | 'SANDBOX_CHECKOUT' } = {}
) {
  if (!paymentReference || paymentReference.trim().length < 4) {
    throw new TaxiError(400, 'PAYMENT_REFERENCE_REQUIRED', 'A verified external payment reference is required.');
  }
  const ref = paymentReference.trim();
  // Ops UI must not pass a fake PAYSTACK_ live-looking ref without the PAYSTACK_TEST: prefix from verify.
  if (/^PAYSTACK:/i.test(ref) && !/^PAYSTACK_TEST:/i.test(ref)) {
    throw new TaxiError(
      400,
      'INVALID_SETTLEMENT_REFERENCE',
      'Ops record-payment cannot use a live PAYSTACK: prefix. Use an external bank/ref code, or complete Paystack TEST verify which writes PAYSTACK_TEST:…'
    );
  }
  return activateSubscriptionFromVerifiedPayment(db, actorUid, subscriptionId, ref, undefined, {
    settlementClass: meta.settlementClass || (ref.startsWith('PAYSTACK_TEST:') ? 'PROVIDER_TEST_VERIFIED' : 'OPS_MANUAL_RECORD'),
    reason: meta.reason || null,
  });
}

function payableMembershipStatuses(status: string) {
  return ['AWAITING_PAYMENT', 'OVERDUE', 'SUSPENDED', 'FLEET_AWAITING_PAYMENT'].includes(status);
}

export async function initiateMembershipSandboxCheckout(
  db: TaxiDb,
  uid: string,
  body: Record<string, any> = {}
) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(
      403,
      'PILOT_ONLY',
      'Driver-initiated sandbox membership checkout is available only in EMULATOR_PILOT / sandbox tests. Production requires an authorised ops payment record or a live PSP that is not configured.'
    );
  }
  const commercial = await configOf(db);
  const independentQuote = subscriptionQuote({
    kind: 'INDEPENDENT',
    vehicleCount: 1,
    independentMonthlyCents: commercial.independentMonthlyCents,
    fleetVehicleMonthlyCents: commercial.fleetVehicleMonthlyCents,
  });
  const rows = await billingFor(db, uid);
  const activeCover = rows.find((row) => row.status === 'COVERED_BY_FLEET' || row.status === 'SANDBOX_RECORDED' || row.status === 'ACTIVE');
  if (activeCover && (activeCover.status === 'COVERED_BY_FLEET' || activeCover.status === 'SANDBOX_RECORDED' || activeCover.status === 'ACTIVE')) {
    // Already membership-clear — except FLEET_AWAITING_PAYMENT must remain payable.
    if (activeCover.status !== 'FLEET_AWAITING_PAYMENT') {
      throw new TaxiError(409, 'MEMBERSHIP_ALREADY_PAID', 'This membership is already recorded as paid or covered. No new charge was created.');
    }
  }
  let sub: Record<string, any> | undefined;
  if (body.subscriptionId) {
    const requested = await db.get(COL.subscriptions, String(body.subscriptionId));
    if (!requested) {
      throw new TaxiError(404, 'SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }
    if (requested.uid !== uid) {
      throw new TaxiError(403, 'NOT_YOUR_MEMBERSHIP', 'You can only pay your own membership invoice.');
    }
    sub = { ...requested, status: derivedBillingStatus(requested) };
  } else {
    // Prefer a self-pay independent invoice. Fleet coverage that is not yet active must not
    // force a R0 checkout — restore the commercial independent quote for the driver.
    sub =
      rows.find(
        (row) =>
          row.kind === 'INDEPENDENT' &&
          row.coverage !== 'COVERED_BY_FLEET' &&
          Number(row.amountCents) > 0 &&
          payableMembershipStatuses(row.status)
      ) ||
      rows.find((row) => row.kind === 'INDEPENDENT' && row.coverage !== 'COVERED_BY_FLEET');
  }
  if (!sub || Number(sub.amountCents || 0) <= 0 || sub.coverage === 'COVERED_BY_FLEET' || sub.coverage === 'SUPERSEDED_BY_FLEET' || sub.status === 'FLEET_AWAITING_PAYMENT' || sub.status === 'NOT_CHARGED') {
    // Re-open independent self-pay when fleet coverage is awaiting payment or amount was zeroed.
    const existingIndependent = (await db.list(COL.subscriptions))
      .map((row) => row.data)
      .find((row) => row.uid === uid && row.kind === 'INDEPENDENT');
    const opened = existingIndependent?.periodStart || now();
    sub = {
      ...(existingIndependent || {}),
      subscriptionId: existingIndependent?.subscriptionId || id('sub'),
      uid,
      kind: 'INDEPENDENT',
      coverage: 'SELF',
      amountCents: independentQuote.amountCents,
      currency: 'ZAR',
      coversAssignedDriver: false,
      enrolledVehicleIds: existingIndependent?.enrolledVehicleIds || [],
      vehicleCount: 1,
      invoiceReference: existingIndependent?.invoiceReference || `INV-${randomBytes(3).toString('hex').toUpperCase()}`,
      invoiceDate: existingIndependent?.invoiceDate || opened,
      status: 'AWAITING_PAYMENT',
      periodStart: opened,
      periodEnd: opened + BILLING_MONTH_MS,
      dueAt: existingIndependent?.dueAt || opened + BILLING_DUE_MS,
      graceUntil: existingIndependent?.graceUntil || opened + BILLING_GRACE_MS,
      paymentCollectedByApp: false,
      paid: false,
      paymentReference: null,
      label: independentQuote.label,
      createdAt: existingIndependent?.createdAt || opened,
      updatedAt: now(),
      note: 'Independent membership invoice restored for sandbox self-pay because fleet coverage is not active.',
    };
    await db.set(COL.subscriptions, sub.subscriptionId, sub);
    // Keep fleet-awaiting coverage row for audit, but eligibility will prefer SANDBOX_RECORDED independent once paid.
  }
  if (sub.uid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_MEMBERSHIP', 'You can only pay your own membership invoice.');
  }
  const status = derivedBillingStatus(sub);
  if (status === 'SANDBOX_RECORDED' || status === 'COVERED_BY_FLEET') {
    throw new TaxiError(409, 'MEMBERSHIP_ALREADY_PAID', 'This membership is already recorded as paid or covered. No new charge was created.');
  }
  // Amount, environment, and provider are server-owned. Client amountCents / environment / provider / live flags are ignored.
  void body.amountCents;
  void body.environment;
  void body.provider;
  void body.liveChargingEnabled;
  const amountCents = Number(sub.amountCents);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw new TaxiError(500, 'INVALID_MEMBERSHIP_AMOUNT', 'Membership amount is not configured on the server.');
  }
  const existingPending = (await db.list(COL.payments))
    .map((row) => row.data)
    .find(
      (row) =>
        row.uid === uid &&
        row.subscriptionId === sub.subscriptionId &&
        row.purpose === MEMBERSHIP_PAYMENT_PURPOSE &&
        ['INITIATED', 'PENDING'].includes(row.status) &&
        (!row.expiresAt || row.expiresAt > now())
    );
  if (existingPending) {
    return {
      ...publicPaymentView(existingPending, true),
      replayed: true,
      checkout: {
        provider: SANDBOX_PROVIDER,
        environment: 'SANDBOX_ONLY',
        amountCents: existingPending.amountCents,
        currency: existingPending.currency,
        instructions:
          'Complete the Elite Go sandbox checkout in-app. No live card charge occurs. Confirmation must be verified by the API using the checkout secret.',
      },
      message: 'Existing pending sandbox checkout returned. Duplicate initiation did not create a second charge.',
    };
  }
  const paymentId = id('pay');
  const checkoutSecret = randomBytes(24).toString('hex');
  const createdAt = now();
  const payment = {
    paymentId,
    subscriptionId: sub.subscriptionId,
    uid,
    associationId: sub.associationId || null,
    membershipId: sub.membershipId || sub.subscriptionId,
    amountCents,
    currency: sub.currency || 'ZAR',
    purpose: MEMBERSHIP_PAYMENT_PURPOSE,
    status: 'PENDING',
    provider: SANDBOX_PROVIDER,
    providerReference: null,
    paymentReference: null,
    invoiceReference: sub.invoiceReference || null,
    environment: 'SANDBOX_ONLY',
    checkoutSecret,
    checkoutSecretHash: hash(checkoutSecret),
    createdAt,
    updatedAt: createdAt,
    expiresAt: createdAt + CHECKOUT_TTL_MS,
    confirmedAt: null,
    failureReason: null,
    receipt: null,
    events: [{ type: 'INITIATED', at: createdAt, actorUid: uid }],
  };
  await db.set(COL.payments, paymentId, payment);
  await audit(db, uid, 'MEMBERSHIP_SANDBOX_CHECKOUT_INITIATED', {
    paymentId,
    subscriptionId: sub.subscriptionId,
    amountCents,
  });
  void import('../services/emailDispatch').then(({ dispatchMembershipPayment }) => {
    dispatchMembershipPayment({
      uid,
      relatedId: paymentId,
      kind: 'INITIATED',
      sandbox: true,
      amountCents,
    });
  }).catch(() => undefined);
  return {
    ...publicPaymentView(payment, true),
    replayed: false,
    checkout: {
      provider: SANDBOX_PROVIDER,
      environment: 'SANDBOX_ONLY',
      amountCents,
      currency: payment.currency,
      instructions:
        'Complete the Elite Go sandbox checkout in-app. No live card charge occurs. Confirmation must be verified by the API using the checkout secret.',
    },
    message: 'Sandbox checkout initiated. Amount and purpose are server-controlled.',
  };
}

export async function confirmMembershipSandboxCheckout(
  db: TaxiDb,
  uid: string,
  paymentId: string,
  body: Record<string, any> = {}
) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(
      403,
      'PILOT_ONLY',
      'Sandbox checkout confirmation is available only in EMULATOR_PILOT / sandbox tests.'
    );
  }
  const payment = await db.get(COL.payments, paymentId);
  if (!payment || payment.purpose !== MEMBERSHIP_PAYMENT_PURPOSE) {
    throw new TaxiError(404, 'PAYMENT_NOT_FOUND', 'Membership payment not found.');
  }
  if (payment.uid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_PAYMENT', 'You cannot confirm another driver\'s membership payment.');
  }
  const outcome = String(body.outcome || 'SUCCESS').toUpperCase();
  if (!['SUCCESS', 'FAILED', 'CANCELLED'].includes(outcome)) {
    throw new TaxiError(400, 'BAD_OUTCOME', 'outcome must be SUCCESS, FAILED or CANCELLED.');
  }
  if (payment.status === 'SUCCESSFUL' && outcome === 'SUCCESS') {
    return {
      payment: publicPaymentView(payment),
      subscription: await db.get(COL.subscriptions, payment.subscriptionId),
      receipt: payment.receipt || null,
      eligibility: await explainOnlineEligibility(db, uid),
      replayed: true,
      message: 'Payment already verified. Membership activation was not repeated.',
    };
  }
  const secret = String(body.checkoutSecret || '');
  if (!secret || hash(secret) !== payment.checkoutSecretHash) {
    throw new TaxiError(403, 'INVALID_CHECKOUT_SECRET', 'Checkout secret is invalid. Client success alone cannot confirm payment.');
  }
  if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(payment.status)) {
    throw new TaxiError(409, 'PAYMENT_NOT_CONFIRMABLE', `Payment is ${payment.status} and cannot be confirmed as successful.`);
  }
  if (payment.expiresAt && payment.expiresAt < now() && payment.status !== 'SUCCESSFUL') {
    payment.status = 'EXPIRED';
    payment.updatedAt = now();
    payment.failureReason = 'Checkout expired before verification.';
    payment.events = Array.isArray(payment.events) ? payment.events : [];
    payment.events.push({ type: 'EXPIRED', at: now(), actorUid: uid });
    await db.set(COL.payments, paymentId, payment);
    throw new TaxiError(410, 'PAYMENT_EXPIRED', 'Sandbox checkout expired. Initiate a new payment.');
  }

  if (outcome !== 'SUCCESS') {
    payment.status = outcome === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
    payment.updatedAt = now();
    payment.failureReason = String(body.reason || (outcome === 'CANCELLED' ? 'Driver cancelled sandbox checkout.' : 'Sandbox payment declined.'));
    payment.events = Array.isArray(payment.events) ? payment.events : [];
    payment.events.push({ type: payment.status, at: now(), actorUid: uid, reason: payment.failureReason });
    await db.set(COL.payments, paymentId, payment);
    await audit(db, uid, 'MEMBERSHIP_SANDBOX_CHECKOUT_' + payment.status, { paymentId });
    void import('../services/emailDispatch').then(({ dispatchMembershipPayment }) => {
      dispatchMembershipPayment({
        uid,
        relatedId: paymentId,
        kind: 'FAILED',
        sandbox: true,
        amountCents: Number(payment.amountCents) || null,
      });
    }).catch(() => undefined);
    return {
      payment: publicPaymentView(payment),
      subscription: await db.get(COL.subscriptions, payment.subscriptionId),
      replayed: false,
      message: 'Sandbox checkout did not succeed. Membership remains unpaid.',
    };
  }

  const sub = await db.get(COL.subscriptions, payment.subscriptionId);
  if (!sub || sub.uid !== uid) {
    throw new TaxiError(409, 'MEMBERSHIP_MISMATCH', 'Payment does not belong to an active membership for this driver.');
  }
  if (Number(payment.amountCents) !== Number(sub.amountCents)) {
    payment.status = 'FAILED';
    payment.failureReason = 'Amount mismatch between payment and membership invoice.';
    payment.updatedAt = now();
    await db.set(COL.payments, paymentId, payment);
    throw new TaxiError(409, 'AMOUNT_MISMATCH', payment.failureReason);
  }
  if ((payment.currency || 'ZAR') !== (sub.currency || 'ZAR')) {
    payment.status = 'FAILED';
    payment.failureReason = 'Currency mismatch between payment and membership invoice.';
    payment.updatedAt = now();
    await db.set(COL.payments, paymentId, payment);
    throw new TaxiError(409, 'CURRENCY_MISMATCH', payment.failureReason);
  }

  const providerReference = `SBX-${randomBytes(4).toString('hex').toUpperCase()}`;
  const paymentReference = `SANDBOX:${providerReference}`;
  const confirmedAt = now();
  const activated = await activateSubscriptionFromVerifiedPayment(db, uid, payment.subscriptionId, paymentReference, paymentId);
  payment.status = 'SUCCESSFUL';
  payment.providerReference = providerReference;
  payment.paymentReference = paymentReference;
  payment.confirmedAt = confirmedAt;
  payment.updatedAt = confirmedAt;
  payment.failureReason = null;
  payment.receipt = {
    receiptId: `RCP-${randomBytes(3).toString('hex').toUpperCase()}`,
    paymentId,
    paymentReference,
    providerReference,
    subscriptionId: payment.subscriptionId,
    membershipId: payment.membershipId || payment.subscriptionId,
    invoiceReference: payment.invoiceReference,
    amountCents: payment.amountCents,
    currency: payment.currency,
    paidAt: confirmedAt,
    environment: 'SANDBOX_ONLY',
    sandbox: true,
    collectedLive: false,
    description: sub.label || 'Taxi association / operator membership (sandbox)',
  };
  payment.events = Array.isArray(payment.events) ? payment.events : [];
  payment.events.push({ type: 'SUCCESSFUL', at: confirmedAt, actorUid: uid, providerReference });
  // Strip secret after success so it cannot be reused for a second membership.
  payment.checkoutSecret = null;
  await db.set(COL.payments, paymentId, payment);
  await audit(db, uid, 'MEMBERSHIP_SANDBOX_PAYMENT_VERIFIED', { paymentId, subscriptionId: payment.subscriptionId });
  return {
    payment: publicPaymentView(payment),
    subscription: { ...activated, status: derivedBillingStatus(activated) },
    receipt: payment.receipt,
    eligibility: await explainOnlineEligibility(db, uid),
    replayed: !!activated.replayed,
    message:
      'Sandbox payment verified by the API. Membership gate updated. Live funds were not collected. Going online still requires every other eligibility rule.',
  };
}

export async function cancelMembershipSandboxCheckout(db: TaxiDb, uid: string, paymentId: string, reason?: string) {
  const payment = await db.get(COL.payments, paymentId);
  if (!payment || payment.purpose !== MEMBERSHIP_PAYMENT_PURPOSE) {
    throw new TaxiError(404, 'PAYMENT_NOT_FOUND', 'Membership payment not found.');
  }
  if (payment.uid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_PAYMENT', 'You cannot cancel another driver\'s membership payment.');
  }
  if (payment.status === 'SUCCESSFUL') {
    throw new TaxiError(409, 'PAYMENT_ALREADY_SUCCESSFUL', 'A verified payment cannot be cancelled.');
  }
  if (['CANCELLED', 'FAILED', 'EXPIRED'].includes(payment.status)) {
    return {
      payment: publicPaymentView(payment),
      subscription: await db.get(COL.subscriptions, payment.subscriptionId),
      replayed: true,
      message: `Payment already ${payment.status}. Membership remains unpaid.`,
    };
  }
  payment.status = 'CANCELLED';
  payment.updatedAt = now();
  payment.failureReason = reason || 'Driver cancelled sandbox checkout.';
  payment.events = Array.isArray(payment.events) ? payment.events : [];
  payment.events.push({ type: 'CANCELLED', at: now(), actorUid: uid, reason: payment.failureReason });
  await db.set(COL.payments, paymentId, payment);
  await audit(db, uid, 'MEMBERSHIP_SANDBOX_CHECKOUT_CANCELLED', { paymentId });
  void import('../services/emailDispatch').then(({ dispatchMembershipPayment }) => {
    dispatchMembershipPayment({
      uid,
      relatedId: paymentId,
      kind: 'FAILED',
      sandbox: true,
      amountCents: Number(payment.amountCents) || null,
    });
  }).catch(() => undefined);
  return {
    payment: publicPaymentView(payment),
    subscription: await db.get(COL.subscriptions, payment.subscriptionId),
    replayed: false,
    message: 'Sandbox checkout cancelled. Membership remains unpaid.',
  };
}

export async function listMembershipPayments(db: TaxiDb, uid: string) {
  const rows = (await db.list(COL.payments))
    .map((row) => row.data)
    .filter((row) => row.uid === uid && row.purpose === MEMBERSHIP_PAYMENT_PURPOSE)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map((row) => publicPaymentView(row));
  return {
    payments: rows,
    environment: 'SANDBOX_ONLY',
    provider: SANDBOX_PROVIDER,
    note: 'Elite Go taxi membership uses the first-party SANDBOX provider. No live PSP is configured. Sandbox success is not a collected live payment.',
  };
}

export async function membershipPaymentReceipt(db: TaxiDb, uid: string, paymentId: string) {
  const payment = await db.get(COL.payments, paymentId);
  if (!payment || payment.purpose !== MEMBERSHIP_PAYMENT_PURPOSE) {
    throw new TaxiError(404, 'PAYMENT_NOT_FOUND', 'Membership payment not found.');
  }
  if (payment.uid !== uid) {
    throw new TaxiError(403, 'NOT_YOUR_PAYMENT', 'You cannot read another driver\'s payment receipt.');
  }
  if (payment.status !== 'SUCCESSFUL' || !payment.receipt) {
    throw new TaxiError(409, 'RECEIPT_UNAVAILABLE', 'A successful receipt is only available after backend-verified payment.');
  }
  return { receipt: payment.receipt, payment: publicPaymentView(payment) };
}

export async function publishRoute(db: TaxiDb, actorUid: string, body: Record<string, any>) {
  if (!body.origin || !body.destination || !body.serviceType) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Origin, destination and service type are required.');
  }
  const routeId = id('rte');
  const route = {
    routeId,
    origin: String(body.origin),
    destination: String(body.destination),
    serviceType: body.serviceType,
    farePerPassengerCents: Number(body.farePerPassengerCents || 0),
    reservationsEnabled: body.reservationsEnabled === true,
    queuePolicy: (body.queuePolicy || 'ARRIVAL_ORDER') as QueuePolicy,
    status: 'APPROVED',
    pickupPoint: clip(body.pickupPoint, 160),
    destinationPoint: clip(body.destinationPoint, 160),
    restrictions: clip(body.restrictions, 300),
    authorisedOperatorUids: Array.isArray(body.authorisedOperatorUids) ? body.authorisedOperatorUids.map((item: unknown) => String(item)).slice(0, 40) : [],
    stops: Array.isArray(body.stops) ? body.stops.map((s: unknown) => String(s).slice(0, 120)).filter(Boolean).slice(0, 20) : [],
    luggageAllowance: clip(body.luggageAllowance, 200),
    createdBy: actorUid,
    createdAt: now(),
  };
  await db.set(COL.routes, routeId, route);
  await audit(db, actorUid, 'ROUTE_PUBLISHED', { routeId });
  return route;
}

/**
 * EMULATOR_PILOT only — ensures an APPROVED LOCAL route exists so Phase 4 dispatch can be tested
 * without inventing passenger-side fake availability. Production still uses /admin/routes.
 */
export async function pilotEnsureLocalRoute(db: TaxiDb, actorUid: string, body: Record<string, any> = {}) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'Pilot local route seeding is available only in EMULATOR_PILOT / sandbox tests.');
  }
  const origin = String(body.origin || 'Boitekong').slice(0, 120);
  const destination = String(body.destination || 'Rustenburg Taxi Rank').slice(0, 120);
  const existing = (await db.list(COL.routes))
    .map((row) => row.data)
    .find(
      (row) =>
        row.status === 'APPROVED' &&
        (row.serviceType === 'LOCAL' || row.serviceType === 'BOTH') &&
        String(row.origin).toLowerCase() === origin.toLowerCase() &&
        String(row.destination).toLowerCase() === destination.toLowerCase()
    );
  if (existing) {
    const authorised = Array.isArray(existing.authorisedOperatorUids) ? existing.authorisedOperatorUids : [];
    if (authorised.length && !authorised.includes(actorUid)) {
      existing.authorisedOperatorUids = [...authorised, actorUid].slice(0, 40);
      existing.updatedAt = now();
      await db.set(COL.routes, existing.routeId, existing);
    }
    return {
      routeId: existing.routeId,
      origin: existing.origin,
      destination: existing.destination,
      serviceType: existing.serviceType,
      farePerPassengerCents: existing.farePerPassengerCents,
      status: existing.status,
      authorisedOperatorUids: existing.authorisedOperatorUids || [],
      replayed: true,
      note: 'Existing APPROVED LOCAL route reused. Not a municipal route permit.',
    };
  }
  const route = await publishRoute(db, actorUid, {
    origin,
    destination,
    serviceType: 'LOCAL',
    farePerPassengerCents: Number(body.farePerPassengerCents != null ? body.farePerPassengerCents : 1500),
    pickupPoint: body.pickupPoint || `${origin} pickup`,
    destinationPoint: body.destinationPoint || destination,
    authorisedOperatorUids: [actorUid],
  });
  return {
    ...route,
    replayed: false,
    note: 'EMULATOR_PILOT APPROVED LOCAL route seeded for dispatch testing. Android cannot invent routes or fares.',
  };
}

/**
 * EMULATOR_PILOT only — ensures an APPROVED LONG_DISTANCE route (optional stops) for device/Jest LD tests.
 * Production still uses /admin/routes.
 */
export async function pilotEnsureLdRoute(db: TaxiDb, actorUid: string, body: Record<string, any> = {}) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'Pilot long-distance route seeding is available only in EMULATOR_PILOT / sandbox tests.');
  }
  const origin = String(body.origin || 'Rustenburg').slice(0, 120);
  const destination = String(body.destination || 'Johannesburg').slice(0, 120);
  const stops = Array.isArray(body.stops)
    ? body.stops.map((s: unknown) => String(s).slice(0, 120)).filter(Boolean).slice(0, 20)
    : [];
  const existing = (await db.list(COL.routes))
    .map((row) => row.data)
    .find(
      (row) =>
        row.status === 'APPROVED' &&
        row.serviceType === 'LONG_DISTANCE' &&
        String(row.origin).toLowerCase() === origin.toLowerCase() &&
        String(row.destination).toLowerCase() === destination.toLowerCase()
    );
  if (existing) {
    const authorised = Array.isArray(existing.authorisedOperatorUids) ? existing.authorisedOperatorUids : [];
    let changed = false;
    if (authorised.length && !authorised.includes(actorUid)) {
      existing.authorisedOperatorUids = [...authorised, actorUid].slice(0, 40);
      changed = true;
    }
    if (stops.length && (!Array.isArray(existing.stops) || existing.stops.length === 0)) {
      existing.stops = stops;
      changed = true;
    }
    if (existing.reservationsEnabled !== true) {
      existing.reservationsEnabled = true;
      changed = true;
    }
    if (changed) {
      existing.updatedAt = now();
      await db.set(COL.routes, existing.routeId, existing);
    }
    return {
      routeId: existing.routeId,
      origin: existing.origin,
      destination: existing.destination,
      serviceType: existing.serviceType,
      farePerPassengerCents: existing.farePerPassengerCents,
      stops: existing.stops || [],
      reservationsEnabled: existing.reservationsEnabled === true,
      status: existing.status,
      authorisedOperatorUids: existing.authorisedOperatorUids || [],
      replayed: true,
      note: 'Existing APPROVED LONG_DISTANCE route reused. Not a municipal route permit.',
    };
  }
  const route = await publishRoute(db, actorUid, {
    origin,
    destination,
    serviceType: 'LONG_DISTANCE',
    farePerPassengerCents: Number(body.farePerPassengerCents != null ? body.farePerPassengerCents : 25000),
    reservationsEnabled: true,
    pickupPoint: body.pickupPoint || `${origin} long-distance rank`,
    destinationPoint: body.destinationPoint || destination,
    authorisedOperatorUids: [actorUid],
    stops,
    luggageAllowance: body.luggageAllowance || 'One medium bag per seat unless noted on the departure.',
  });
  return {
    ...route,
    replayed: false,
    note: 'EMULATOR_PILOT APPROVED LONG_DISTANCE route seeded for LD device tests. Android cannot invent routes or fares.',
  };
}

export async function publishRank(db: TaxiDb, actorUid: string, body: Record<string, any>) {
  if (!body.name) throw new TaxiError(400, 'MISSING_FIELD', 'Rank name is required.');
  const rankId = id('rnk');
  const rank = {
    rankId,
    name: String(body.name),
    queuePolicy: (body.queuePolicy || 'ARRIVAL_ORDER') as QueuePolicy,
    loadingBays: Array.isArray(body.loadingBays) ? body.loadingBays : ['Bay 1'],
    marshalUids: Array.isArray(body.marshalUids) ? body.marshalUids : [],
    createdBy: actorUid,
    createdAt: now(),
  };
  await db.set(COL.ranks, rankId, rank);
  await audit(db, actorUid, 'RANK_PUBLISHED', { rankId });
  return rank;
}

async function assertCanPublish(db: TaxiDb, uid: string, serviceType: string, vehicleId: string) {
  const operator = await db.get(COL.operators, uid);
  let vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle) {
    throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  }
  if (vehicle.ownerUid !== uid) {
    const assignment = await db.get(COL.assignments, `${vehicleId}_${uid}`);
    if (!assignment || assignment.status !== 'ACTIVE' || assignment.driverUid !== uid) {
      throw new TaxiError(403, 'VEHICLE_NOT_ASSIGNED', 'You are not authorised to operate this vehicle.');
    }
  }
  // Prefer derived billing status so SANDBOX_RECORDED / COVERED_BY_FLEET remain authoritative.
  const billing = await billingFor(db, uid);
  const fleetBilling = vehicle.ownerUid !== uid ? await billingFor(db, vehicle.ownerUid) : [];
  const active =
    billing.find((row) => ['ACTIVE', 'SANDBOX_RECORDED', 'COVERED_BY_FLEET'].includes(row.status)) ||
    fleetBilling.find((row) => ['ACTIVE', 'SANDBOX_RECORDED'].includes(row.status) && row.coversAssignedDriver === true);
  const gate = canOperate({
    accountStatus: operator?.accountStatus || 'UNDER_REVIEW',
    subscriptionStatus: active ? 'ACTIVE' : 'AWAITING_PAYMENT',
    servicesApproved: operator?.servicesApproved || [],
    requestedService: serviceType,
    vehicleStatus: vehicle.operatingStatus || 'INSPECTION_REQUIRED',
    criticalDefectOpen: vehicle.criticalDefectOpen === true,
    documentsVerified: operator?.accountStatus === 'ACTIVE' || operator?.accountStatus === 'APPROVED_PENDING_PAYMENT',
  });
  if (!gate.allowed) throw new TaxiError(403, 'NOT_ELIGIBLE', gate.reason);
  const vehicleCheck = await taxiVehicleCheck(db, vehicle);
  if (!vehicleCheck.eligible) throw new TaxiError(403, vehicleCheck.code, vehicleCheck.message);
  return { operator, vehicle };
}

export async function publishDeparture(db: TaxiDb, uid: string, body: Record<string, any>) {
  const route = await db.get(COL.routes, body.routeId);
  if (!route || route.status !== 'APPROVED') {
    throw new TaxiError(409, 'ROUTE_NOT_APPROVED', 'Departures can only be published on an approved route.');
  }
  const allowed = Array.isArray(route.authorisedOperatorUids) ? route.authorisedOperatorUids : [];
  if (allowed.length && !allowed.includes(uid)) {
    throw new TaxiError(403, 'ROUTE_NOT_AUTHORISED', 'This account is not authorised to publish that route.');
  }
  const serviceType = route.serviceType;
  const checked = await assertCanPublish(db, uid, serviceType === 'BOTH' ? body.serviceType : serviceType, body.vehicleId);
  const vehicle = checked.vehicle;
  const operator = checked.operator;
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  if (!body.travelDate || !body.departureTime) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Travel date and departure time are required.');
  }
  const leaves = departureEpoch(body.travelDate, body.departureTime);
  if (!Number.isFinite(leaves)) {
    throw new TaxiError(400, 'INVALID_DEPARTURE_TIME', 'Use travel date YYYY-MM-DD and departure time HH:MM.');
  }
  if (leaves <= Date.now()) {
    throw new TaxiError(400, 'DEPARTURE_IN_PAST', 'The departure time has already passed. Choose a future time.');
  }
  const departureId = id('dep');
  const seats = quantumLayout(vehicle.capacity);
  const bodyStops = Array.isArray(body.stops)
    ? body.stops.map((s: unknown) => String(s).slice(0, 120)).filter(Boolean).slice(0, 20)
    : [];
  const departure = {
    departureId,
    routeId: route.routeId,
    serviceType: route.serviceType === 'BOTH' ? body.serviceType : route.serviceType,
    origin: route.origin,
    destination: route.destination,
    stops: bodyStops.length ? bodyStops : route.stops || [],
    travelDate: body.travelDate,
    departureTime: body.departureTime,
    estimatedArrivalTime: body.estimatedArrivalTime || null,
    departureRank: body.departureRank || route.pickupPoint || '',
    arrivalRank: body.arrivalRank || route.destinationPoint || '',
    farePerPassengerCents: route.farePerPassengerCents,
    currency: 'ZAR',
    operatorUid: uid,
    operatorName: operator?.fullName || 'Operator',
    vehicleId: vehicle.vehicleId,
    vehicleLabel: vehicle.makeModel || 'Minibus',
    vehicleRegistration: vehicle.registration,
    driverVerified: true,
    vehicleVerified: vehicle.operatingStatus === 'FRESH_CERTIFIED',
    luggageAllowance: body.luggageAllowance || route.luggageAllowance || '',
    cancellationPolicy:
      body.cancellationPolicy ||
      'Operator policy applies. Elite Go does not refund cash fares because it does not collect them.',
    reservationsEnabled: route.reservationsEnabled === true || route.serviceType === 'LONG_DISTANCE',
    rankId: body.rankId || null,
    status: 'PUBLISHED',
    seats,
    createdAt: now(),
  };
  await db.set(COL.departures, departureId, departure);
  await audit(db, uid, 'DEPARTURE_PUBLISHED', { departureId });
  return redactDepartureForPassenger(departure);
}

function placeMatches(field: unknown, query: unknown): boolean {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  const hay = String(field || '').toLowerCase();
  return hay === needle || hay.includes(needle);
}

export async function searchDepartures(db: TaxiDb, query: Record<string, any>) {
  const rows = await db.list(COL.departures);
  const passengers = Math.max(1, Number(query.passengers || 1));
  const matches: Record<string, any>[] = [];
  for (const row of rows) {
    const departure = row.data;
    if (departure.status !== 'PUBLISHED') continue;
    departure.seats = releaseExpiredSeats(departure.seats || [], now());
    if (query.serviceType && departure.serviceType !== query.serviceType) continue;
    if (query.origin && !placeMatches(departure.origin, query.origin)) continue;
    if (query.destination && !placeMatches(departure.destination, query.destination)) continue;
    if (query.travelDate && departure.travelDate !== query.travelDate) continue;
    const available = (departure.seats as SeatCell[]).filter((seat) => seat.status === 'AVAILABLE').length;
    if (available < passengers) continue;
    matches.push(redactDepartureForPassenger(departure));
  }
  return { departures: matches, note: matches.length ? undefined : 'No published departures match this search.' };
}

/** Thin duplicate of passengerServices.assertPassengerNotSuspended — avoids circular import. */
async function assertPassengerNotSuspended(db: TaxiDb, uid: string) {
  const state = await db.get(COL.passengerAdminState, uid);
  if (state?.status === 'SUSPENDED') {
    throw new TaxiError(403, 'PASSENGER_SUSPENDED', 'This passenger account is suspended for taxi services.');
  }
}

export async function holdDepartureSeats(
  db: TaxiDb,
  uid: string,
  departureId: string,
  seatNumbers: string[],
  passengers: Array<{ fullName: string; phone?: string }>,
  clientRequestId?: string
) {
  await assertPassengerNotSuspended(db, uid);
  if (passengers.length !== seatNumbers.length) {
    throw new TaxiError(400, 'PASSENGER_COUNT', 'Enter details for each selected seat.');
  }
  const stableId = clientRequestId ? `bkg_${hash(`${uid}:${clientRequestId}`).slice(0, 24)}` : '';
  return db.transact(async (tx) => {
    if (stableId) {
      const prior = await tx.get(COL.bookings, stableId);
      if (prior?.passengerUid === uid) {
        return {
          bookingId: prior.bookingId,
          status: prior.status,
          seatNumbers: prior.seatNumbers,
          totalFareCents: prior.totalFareCents,
          cashLabel: cashLabel(prior.cashStatus),
          replayed: true,
        };
      }
    }
    const departure = await tx.get(COL.departures, departureId);
    if (!departure) throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'Departure not found.');
    assertRequestsOpen(departure, now());
    const bookingId = stableId || id('bkg');
    const seats = holdSeats({
      seats: departure.seats || [],
      requested: seatNumbers,
      uid,
      bookingId,
      now: now(),
      departureActive: departure.status === 'PUBLISHED',
    });
    departure.seats = seats;
    const booking = {
      bookingId,
      departureId,
      passengerUid: uid,
      operatorUid: departure.operatorUid,
      seatNumbers,
      passengers: passengers.map((p) => ({ fullName: String(p.fullName).slice(0, 120), phone: String(p.phone || '').slice(0, 20), email: String((p as any).email || '').slice(0, 120) })),
      bookedForOther: Boolean((passengers[0] as any)?.forOther),
      relationship: String((passengers[0] as any)?.relationship || '').slice(0, 80),
      status: 'SEATS_HELD' as BookingStatus,
      cashStatus: 'CASH_AWAITING' as CashStatus,
      farePerPassengerCents: departure.farePerPassengerCents,
      totalFareCents: departure.farePerPassengerCents * seatNumbers.length,
      currency: 'ZAR',
      serviceType: departure.serviceType,
      origin: departure.origin,
      destination: departure.destination,
      travelDate: departure.travelDate,
      departureTime: departure.departureTime,
      operatorName: departure.operatorName,
      vehicleLabel: departure.vehicleLabel,
      luggageCount: 0,
      createdAt: now(),
      holdExpiresAt: now() + 10 * 60 * 1000,
      clientRequestId: clientRequestId || null,
      replayed: false,
    };
    tx.set(COL.departures, departureId, departure);
    tx.set(COL.bookings, bookingId, booking);
    return { bookingId, status: booking.status, seatNumbers, totalFareCents: booking.totalFareCents, cashLabel: cashLabel(booking.cashStatus) };
  });
}

export async function confirmBooking(db: TaxiDb, uid: string, bookingId: string, extras: Record<string, any> = {}) {
  await assertPassengerNotSuspended(db, uid);
  const result = await db.transact(async (tx) => {
    const booking = await tx.get(COL.bookings, bookingId);
    if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    if (booking.status === 'PENDING_APPROVAL') {
      return { booking, replayed: true };
    }
    assertTransition(booking.status, 'PENDING_APPROVAL');
    const departure = await tx.get(COL.departures, booking.departureId);
    if (!departure || departure.status !== 'PUBLISHED') {
      throw new TaxiError(409, 'DEPARTURE_INACTIVE', 'This departure can no longer be confirmed.');
    }
    // Do not apply TAXI_FULL here — existing holds already occupy seats.
    assertDepartureStillOpen(departure, now());
    // Keep seats TEMPORARILY_HELD until the operator accepts — do not BOOK or mint QR here.
    const leaves = departureEpoch(departure.travelDate, departure.departureTime);
    const approvalHoldUntil = Number.isFinite(leaves) ? leaves - REQUEST_CLOSE_MS : now() + 10 * 60 * 1000;
    departure.seats = (departure.seats || []).map((seat: SeatCell) => {
      if (seat.holdBookingId !== bookingId) return seat;
      if (seat.holdBy !== uid || seat.status !== 'TEMPORARILY_HELD' || (seat.holdExpiresAt || 0) <= now()) {
        throw new TaxiError(409, 'HOLD_EXPIRED', `Seat ${seat.number} is no longer held for you.`);
      }
      return { ...seat, holdExpiresAt: approvalHoldUntil };
    });
    const held = (departure.seats || []).filter((seat: SeatCell) => seat.holdBookingId === bookingId);
    if (!held.length) {
      throw new TaxiError(409, 'HOLD_MISSING', 'The seat hold has expired or does not belong to this booking.');
    }
    booking.status = 'PENDING_APPROVAL';
    booking.operatorUid = booking.operatorUid || departure.operatorUid;
    booking.boardedAt = null;
    booking.luggageCount = Number(extras.luggageCount || 0);
    booking.luggageNote = String(extras.luggageNote || '').slice(0, 200);
    booking.submittedAt = now();
    booking.holdExpiresAt = approvalHoldUntil;
    booking.cashStatus = 'CASH_AWAITING';
    // Explicitly no ticket until driver accept.
    booking.reference = booking.reference || null;
    booking.ticketToken = null;
    booking.tokenHash = null;
    tx.set(COL.departures, departure.departureId, departure);
    tx.set(COL.bookings, bookingId, booking);
    return { booking, replayed: false, operatorUid: departure.operatorUid };
  });
  if (!result.replayed && result.operatorUid) {
    await notify(
      db,
      result.operatorUid,
      'BOOKING_PENDING_APPROVAL',
      'Seat booking awaits your approval',
      `${result.booking.origin} to ${result.booking.destination} · ${result.booking.seatNumbers?.length || 0} seat(s) · ${result.booking.travelDate} ${result.booking.departureTime}. Accept to confirm seats and issue the boarding QR.`
    );
  }
  if (!result.replayed) {
    await notify(
      db,
      uid,
      'BOOKING_SUBMITTED',
      'Booking submitted for driver approval',
      `${result.booking.origin} to ${result.booking.destination} on ${result.booking.travelDate} at ${result.booking.departureTime}. Your seats are held pending the operator's accept. No boarding QR yet.`
    );
  }
  return {
    bookingId,
    reference: result.booking.reference || null,
    status: result.booking.status,
    cashStatus: result.booking.cashStatus,
    cashLabel: cashLabel(result.booking.cashStatus),
    totalFareCents: result.booking.totalFareCents,
    seatNumbers: result.booking.seatNumbers,
    qrPayload: null,
    boardingInstructions:
      'Waiting for the operator to accept. A boarding QR is issued only after approval. Pay cash to the operator at boarding.',
  };
}

/** Driver/operator accepts a LONG_DISTANCE (or seat-held) booking that is PENDING_APPROVAL. */
export async function acceptHeldBooking(db: TaxiDb, operatorUid: string, bookingId: string) {
  const result = await db.transact(async (tx) => {
    const booking = await tx.get(COL.bookings, bookingId);
    if (!booking) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    // Local *request* flow (status REQUESTED, capacity seats) uses /local-requests/:id/accept.
    // Local *seat-hold* flow (PENDING_APPROVAL + seatNumbers) uses this held-booking accept path.
    if (
      booking.serviceType === 'LOCAL' &&
      booking.status === 'REQUESTED' &&
      !(Array.isArray(booking.seatNumbers) && booking.seatNumbers.length)
    ) {
      throw new TaxiError(400, 'USE_LOCAL_ACCEPT', 'Use the local-request accept endpoint for LOCAL bookings.');
    }
    const departure = await tx.get(COL.departures, booking.departureId);
    if (!departure) throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'Departure not found.');
    if (departure.operatorUid !== operatorUid && booking.operatorUid !== operatorUid) {
      throw new TaxiError(403, 'NOT_YOUR_BOOKING', 'Only the assigned operator can accept this booking.');
    }
    if (booking.status === 'AWAITING_CASH_AT_BOARDING' && booking.acceptedAt && booking.ticketToken) {
      return { booking, token: booking.ticketToken, replayed: true };
    }
    assertTransition(booking.status, 'AWAITING_CASH_AT_BOARDING');
    if (departure.status !== 'PUBLISHED') {
      throw new TaxiError(409, 'DEPARTURE_INACTIVE', 'This departure can no longer accept bookings.');
    }
    // Do not apply TAXI_FULL here — accepting converts existing holds; other holds may fill availability.
    assertDepartureStillOpen(departure, now());
    departure.seats = confirmHeldSeats({
      seats: departure.seats || [],
      bookingId,
      uid: booking.passengerUid,
      now: now(),
    });
    const token = randomBytes(18).toString('hex');
    booking.status = 'AWAITING_CASH_AT_BOARDING';
    booking.reference = booking.reference || `EG${ref()}`;
    booking.tokenHash = hash(token);
    booking.ticketToken = token;
    booking.acceptedAt = now();
    booking.confirmedAt = now();
    booking.cashStatus = 'CASH_AWAITING';
    booking.operatorUid = booking.operatorUid || departure.operatorUid;
    tx.set(COL.departures, departure.departureId, departure);
    tx.set(COL.bookings, bookingId, booking);
    const cashId = id('csh');
    tx.set(COL.cash, cashId, {
      cashId,
      bookingId,
      amountCents: booking.totalFareCents,
      currency: 'ZAR',
      status: 'CASH_AWAITING',
      reportedBy: null,
      independentlyVerified: false,
      createdAt: now(),
    });
    return { booking, token, replayed: false };
  });
  if (!result.replayed) {
    await notify(
      db,
      result.booking.passengerUid,
      'BOOKING_CONFIRMED',
      'Driver accepted your booking',
      `${result.booking.origin} to ${result.booking.destination} on ${result.booking.travelDate} at ${result.booking.departureTime}. Reference ${result.booking.reference}. Pay the driver in cash. Elite Go does not collect this fare.`
    );
  }
  return {
    bookingId,
    reference: result.booking.reference,
    status: result.booking.status,
    cashStatus: result.booking.cashStatus,
    cashLabel: cashLabel(result.booking.cashStatus),
    totalFareCents: result.booking.totalFareCents,
    seatNumbers: result.booking.seatNumbers,
    qrPayload: result.token ? publicTicketPayload(bookingId, result.token) : null,
    boardingInstructions: `Show this QR ticket at ${result.booking.origin}. The code does not contain your ID number. Pay cash to the operator.`,
    replayed: result.replayed === true,
  };
}

/** Driver/operator declines a PENDING_APPROVAL seat booking and releases holds. */
export async function declineHeldBooking(db: TaxiDb, operatorUid: string, bookingId: string, reason: string) {
  const booking = await db.transact(async (tx) => {
    const current = await tx.get(COL.bookings, bookingId);
    if (!current) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    if (current.serviceType === 'LOCAL') {
      throw new TaxiError(400, 'USE_LOCAL_DECLINE', 'Use the local-request decline endpoint for LOCAL bookings.');
    }
    const departure = await tx.get(COL.departures, current.departureId);
    if (!departure) throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'Departure not found.');
    if (departure.operatorUid !== operatorUid && current.operatorUid !== operatorUid) {
      throw new TaxiError(403, 'NOT_YOUR_BOOKING', 'Only the assigned operator can decline this booking.');
    }
    assertTransition(current.status, 'DECLINED');
    departure.seats = releaseBookingSeats(departure.seats || [], bookingId);
    current.status = 'DECLINED';
    current.declineReason = String(reason || 'Driver declined').slice(0, 240);
    current.declinedAt = now();
    tx.set(COL.departures, departure.departureId, departure);
    tx.set(COL.bookings, bookingId, current);
    return current;
  });
  await notify(db, booking.passengerUid, 'BOOKING_DECLINED', 'Driver declined your booking', booking.declineReason);
  return {
    bookingId,
    status: booking.status,
    declineReason: booking.declineReason,
    seatNumbers: booking.seatNumbers,
  };
}

export async function scanTicket(db: TaxiDb, actorUid: string, bookingId: string, token: string) {
  const booking = await db.transact(async (tx) => {
    const current = await tx.get(COL.bookings, bookingId);
    if (!current) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Ticket not found.');
    if (!token || hash(token) !== current.tokenHash) {
      throw new TaxiError(403, 'INVALID_TICKET', 'This ticket is not valid.');
    }
    if (current.boardedAt) {
      throw new TaxiError(409, 'ALREADY_BOARDED', 'This ticket has already been used to board.');
    }
    if (['CANCELLED', 'EXPIRED', 'MISSED_DEPARTURE', 'COMPLETED'].includes(current.status)) {
      throw new TaxiError(409, 'TICKET_CLOSED', `This ticket is ${current.status}.`);
    }
    const departure = await tx.get(COL.departures, current.departureId);
    if (!departure) throw new TaxiError(404, 'DEPARTURE_NOT_FOUND', 'Departure not found.');
    const rank = departure.rankId ? await tx.get(COL.ranks, departure.rankId) : null;
    const isAssignedMarshal = Boolean(rank?.marshalUids?.includes(actorUid));
    if (actorUid !== departure.operatorUid && !isAssignedMarshal) {
      throw new TaxiError(403, 'CANNOT_SCAN', 'Only the assigned operator or a rank marshal can scan this ticket.');
    }
    const cashRecorded = current.cashStatus === 'CASH_RECORDED_BY_DRIVER' || current.cashStatus === 'CASH_COLLECTED_DRIVER_REPORTED';
    if (!cashRecorded && !isAuditedBoardingException(current.boardingException)) {
      throw new TaxiError(409, 'CASH_OUTSTANDING', 'Boarding is blocked until the driver records the cash receipt, unless an authorised exception is stored on this booking.');
    }
    assertTransition(current.status, 'BOARDED');
    current.status = 'BOARDED';
    current.boardedAt = now();
    current.boardedBy = actorUid;
    current.boardingReceipt = {
      reference: current.reference || current.bookingId,
      route: `${current.origin || current.pickup || ''} → ${current.destination || ''}`,
      driverName: current.driverName || current.operatorName || departure.operatorName || null,
      vehicleRegistration: current.vehicleRegistration || departure.vehicleRegistration || null,
      fareDueCents: current.totalFareCents,
      cashStatus: current.cashStatus,
      cashLabel: cashLabel(current.cashStatus),
      boardedAt: current.boardedAt,
      departureStatus: departure.status,
      independentlyVerified: false,
    };
    tx.set(COL.bookings, bookingId, current);
    return current;
  });
  const slip = booking.boardingReceipt;
  await notify(
    db,
    booking.passengerUid,
    'BOARDING_RECEIPT',
    'Boarding receipt',
    `${slip.reference}. ${slip.route}. ${slip.vehicleRegistration || 'Vehicle not listed'}. ${slip.cashLabel}. Boarded. Departure ${slip.departureStatus}. This cash record is not independently verified.`
  );
  return { bookingId, status: booking.status, seatNumbers: booking.seatNumbers, boardingReceipt: slip };
}

export async function markDeparted(db: TaxiDb, uid: string, departureId: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'You cannot depart this journey.');
  const bookings = (await db.list(COL.bookings)).filter((b) => b.data.departureId === departureId);
  for (const row of bookings) {
    const booking = row.data;
    if (booking.status === 'BOARDED') {
      assertTransition(booking.status, 'DEPARTED');
      booking.status = 'DEPARTED';
      await db.set(COL.bookings, booking.bookingId, booking);
      await notify(db, booking.passengerUid, 'TAXI_DEPARTED', 'Taxi departed', `${departure.origin} to ${departure.destination} has departed.`);
    } else if (['AWAITING_CASH_AT_BOARDING', 'CONFIRMED', 'BOARDING', 'SEATS_HELD', 'PENDING_APPROVAL'].includes(booking.status)) {
      const target: BookingStatus =
        booking.status === 'SEATS_HELD' || booking.status === 'PENDING_APPROVAL' ? 'EXPIRED' : 'MISSED_DEPARTURE';
      assertTransition(booking.status, target);
      booking.status = target;
      departure.seats = releaseBookingSeats(departure.seats || [], booking.bookingId);
      await db.set(COL.bookings, booking.bookingId, booking);
      await notify(
        db,
        booking.passengerUid,
        target === 'EXPIRED' ? 'BOOKING_EXPIRED' : 'MISSED_DEPARTURE',
        target === 'EXPIRED' ? 'Booking expired' : 'Missed departure',
        target === 'EXPIRED'
          ? 'The departure left before the operator accepted this seat hold.'
          : 'Boarding closed before this ticket was scanned.'
      );
    }
  }
  departure.status = 'DEPARTED';
  departure.departedAt = now();
  await db.set(COL.departures, departureId, departure);
  return { departureId, status: 'DEPARTED' };
}

export async function markArrived(db: TaxiDb, uid: string, departureId: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'You cannot close this journey.');
  if (departure.status !== 'DEPARTED') throw new TaxiError(409, 'NOT_DEPARTED', 'Confirm departure before arrival.');
  const bookings = (await db.list(COL.bookings)).filter((b) => b.data.departureId === departureId && b.data.status === 'DEPARTED');
  for (const row of bookings) {
    const booking = row.data;
    assertTransition(booking.status, 'COMPLETED');
    booking.status = 'COMPLETED';
    booking.completedAt = now();
    await db.set(COL.bookings, booking.bookingId, booking);
    await notify(
      db,
      booking.passengerUid,
      'ARRIVAL_CONFIRMED',
      'Journey completed',
      `Arrived at ${departure.destination}. ${cashLabel(booking.cashStatus)}. This is a digital cash receipt, not an electronic payment.`
    );
  }
  departure.status = 'COMPLETED';
  departure.arrivedAt = now();
  await db.set(COL.departures, departureId, departure);
  return { departureId, status: 'COMPLETED' };
}

export async function reportCash(db: TaxiDb, uid: string, bookingId: string, collected: boolean) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  const departure = await db.get(COL.departures, booking.departureId);
  if (departure?.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_BOOKING', 'Only the operator can report cash collection.');
  const records = await db.list(COL.cash);
  const record = records.find((r) => r.data.bookingId === bookingId);
  const status: CashStatus = collected ? 'CASH_RECORDED_BY_DRIVER' : 'CASH_AWAITING';
  booking.cashStatus = status;
  await db.set(COL.bookings, bookingId, booking);
  if (record) {
    record.data.status = status;
    record.data.reportedBy = uid;
    record.data.reportedAt = now();
    record.data.independentlyVerified = false;
    await db.set(COL.cash, record.id, record.data);
  }
  await audit(db, uid, 'CASH_REPORTED', { bookingId, status });
  return { bookingId, cashStatus: status, cashLabel: cashLabel(status), independentlyVerified: false };
}

export async function disputeCash(db: TaxiDb, uid: string, bookingId: string, reason: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  booking.cashStatus = 'CASH_DISPUTED';
  booking.cashDisputeReason = String(reason || '').slice(0, 300);
  await db.set(COL.bookings, bookingId, booking);
  return { bookingId, cashStatus: booking.cashStatus, cashLabel: cashLabel(booking.cashStatus) };
}

export async function cancelBooking(db: TaxiDb, uid: string, bookingId: string, body: Record<string, any> = {}) {
  const reason = String(body.reason || '').trim().slice(0, 240);
  const booking: Record<string, any> = await db.transact(async (tx) => {
    const current = await tx.get(COL.bookings, bookingId);
    if (!current || current.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    if (current.status === 'CANCELLED') {
      return { ...current, replayed: true };
    }
    if (['DECLINED', 'EXPIRED'].includes(current.status)) {
      throw new TaxiError(409, 'NOT_CANCELLABLE', `This booking is already ${current.status}.`);
    }
    if (['BOARDED', 'DEPARTED', 'COMPLETED'].includes(current.status) || current.boardedAt) {
      throw new TaxiError(409, 'TOO_LATE', 'A boarded passenger cannot be cancelled through the normal booking flow.');
    }
    const departure = await tx.get(COL.departures, current.departureId);
    assertPassengerCanCancel(departure, current, now());
    if (current.serviceType === 'LOCAL') {
      assertLocalTransition(current.status, 'CANCELLED');
    } else {
      assertTransition(current.status, 'CANCELLED');
    }
    if (departure && current.status !== 'REQUESTED') {
      departure.seats = releaseBookingSeats(departure.seats || [], bookingId);
      if (current.serviceType === 'LOCAL') {
        departure.acceptedSeatCount = Math.max(0, Number(departure.acceptedSeatCount || 0) - Number(current.seatCount || 0));
      }
      tx.set(COL.departures, departure.departureId, departure);
    }
    current.status = 'CANCELLED';
    current.cancelledAt = now();
    current.cancelledBy = uid;
    current.cancelledByRole = 'PASSENGER';
    current.cancelReason = reason || 'Passenger cancelled';
    // Never invent a refund — Elite Go does not hold taxi cash fares.
    current.refund = null;
    current.paymentStatus = current.paymentStatus || 'UNPAID_CASH_TO_DRIVER';
    tx.set(COL.bookings, bookingId, current);
    return { ...current, replayed: false };
  });
  if (!booking.replayed) {
    await notify(
      db,
      uid,
      'BOOKING_CANCELLED',
      'Booking cancelled',
      'The seat was released. Cash fares are not refunded in the app because Elite Go does not hold them.'
    );
    if (booking.operatorUid && booking.operatorUid !== uid) {
      await notify(
        db,
        booking.operatorUid,
        'BOOKING_CANCELLED_BY_PASSENGER',
        'Passenger cancelled',
        `${booking.reference || booking.bookingId} was cancelled. This offer is no longer actionable.`
      );
    }
    await audit(db, uid, 'BOOKING_CANCELLED', {
      bookingId,
      serviceType: booking.serviceType || null,
      reason: booking.cancelReason || null,
    });
  }
  return {
    bookingId,
    status: booking.status,
    replayed: booking.replayed === true,
    cancelReason: booking.cancelReason || null,
    cancelledAt: booking.cancelledAt || null,
    refund: 'No in-app refund. Any operator reimbursement follows that operator\'s written policy, not an Elite Go payment.',
    paymentNote: 'Cancellation does not mark cash as paid or refunded.',
  };
}

export async function myBookings(db: TaxiDb, uid: string): Promise<Array<Record<string, any>>> {
  const rows = await db.list(COL.bookings);
  return rows
    .map((r) => r.data)
    .filter((b) => b.passengerUid === uid)
    .map((b) => {
      const copy: Record<string, any> = { ...b, cashLabel: cashLabel(b.cashStatus) };
      if (b.ticketToken && !['CANCELLED', 'EXPIRED', 'COMPLETED', 'MISSED_DEPARTURE'].includes(b.status)) {
        copy.qrPayload = publicTicketPayload(b.bookingId, b.ticketToken);
      }
      delete copy.tokenHash;
      delete copy.ticketToken;
      return copy;
    });
}

function laneId(rankId: string, routeId: string, kind: string) {
  return `${rankId}__${routeId}__${kind}`;
}

export async function joinQueue(
  db: TaxiDb,
  uid: string,
  body: { rankId: string; routeId: string; kind: 'PASSENGER' | 'DRIVER'; availableSeats?: number }
) {
  const rank = await db.get(COL.ranks, body.rankId);
  const route = await db.get(COL.routes, body.routeId);
  if (!rank || !route) throw new TaxiError(404, 'RANK_OR_ROUTE_MISSING', 'Choose a published rank and approved route.');
  let driverSeats = 0;
  if (body.kind === 'DRIVER') {
    const operator = await db.get(COL.operators, uid);
    const vehicles = (await db.list(COL.vehicles)).filter((v) => v.data.ownerUid === uid);
    const vehicle = vehicles[0]?.data;
    if (!vehicle) throw new TaxiError(403, 'NO_VEHICLE', 'Register a vehicle before joining a driver queue.');
    driverSeats = Number(vehicle.capacity || 0);
    const docs = operator?.documents || {};
    const gate = canOperate({
      accountStatus: operator?.accountStatus || 'UNDER_REVIEW',
      subscriptionStatus: membershipGateStatus(
        (await db.list(COL.subscriptions)).map((s) => s.data).filter((s) => s.uid === uid)
      ),
      servicesApproved: operator?.servicesApproved || [],
      requestedService: 'LOCAL',
      vehicleStatus: vehicle.operatingStatus,
      criticalDefectOpen: vehicle.criticalDefectOpen === true,
      documentsVerified: ['drivingLicence', 'prdp', 'operatingLicence'].every((k) => docs[k] === 'VERIFIED'),
    });
    if (!gate.allowed) throw new TaxiError(403, 'NOT_ELIGIBLE', gate.reason);
  }
  const idKey = laneId(body.rankId, body.routeId, body.kind);
  const entryId = id('que');
  const lane = (await db.get(COL.lanes, idKey)) || {
    laneId: idKey,
    rankId: body.rankId,
    routeId: body.routeId,
    kind: body.kind,
    policy: rank.queuePolicy || 'ARRIVAL_ORDER',
    entries: [],
  };
  if (lane.entries.some((e: QueueEntry) => e.actorUid === uid && ['WAITING', 'CALLED', 'LOADING'].includes(e.status))) {
    throw new TaxiError(409, 'ALREADY_QUEUED', 'You already have an open queue entry on this route.');
  }
  const entry: QueueEntry = {
    entryId,
    actorUid: uid,
    joinedAt: now(),
    associationSequence: 0,
    availableSeats: body.kind === 'DRIVER' ? driverSeats : 0,
    status: 'WAITING',
  };
  lane.entries = orderQueue([...lane.entries, entry], lane.policy);
  lane.reference = `Q${ref()}`;
  await db.set(COL.lanes, idKey, lane);
  const position = lane.entries.filter((e: QueueEntry) => ['WAITING', 'CALLED', 'LOADING'].includes(e.status)).findIndex((e: QueueEntry) => e.entryId === entryId) + 1;
  return {
    entryId,
    reference: lane.reference,
    position,
    policy: lane.policy,
    kind: body.kind,
    note:
      body.kind === 'PASSENGER'
        ? 'This is a queue ticket, not a reserved seat.'
        : 'Queue position follows the rank policy. Paying a higher membership does not move you forward.',
  };
}

export async function queueOverride(
  db: TaxiDb,
  actorUid: string,
  body: { rankId: string; routeId: string; kind: 'PASSENGER' | 'DRIVER'; entryId: string; newIndex: number; reason: string }
) {
  if (!body.reason || body.reason.trim().length < 4) {
    throw new TaxiError(400, 'REASON_REQUIRED', 'An authorised queue change needs a reason.');
  }
  const rank = await db.get(COL.ranks, body.rankId);
  if (!rank?.marshalUids?.includes(actorUid)) {
    throw new TaxiError(403, 'NOT_MARSHAL', 'Only an assigned marshal can record a queue exception.');
  }
  const key = laneId(body.rankId, body.routeId, body.kind);
  const lane = await db.get(COL.lanes, key);
  if (!lane) throw new TaxiError(404, 'LANE_NOT_FOUND', 'Queue not found.');
  const index = lane.entries.findIndex((e: QueueEntry) => e.entryId === body.entryId);
  if (index < 0) throw new TaxiError(404, 'ENTRY_NOT_FOUND', 'Queue entry not found.');
  const [entry] = lane.entries.splice(index, 1);
  const target = Math.max(0, Math.min(body.newIndex, lane.entries.length));
  lane.entries.splice(target, 0, entry);
  await db.set(COL.lanes, key, lane);
  await audit(db, actorUid, 'QUEUE_OVERRIDE', {
    entryId: body.entryId,
    reason: body.reason.trim(),
    from: index,
    to: target,
  });
  return { laneId: key, entries: lane.entries.map((e: QueueEntry) => ({ entryId: e.entryId, status: e.status })) };
}

export async function advanceLoading(db: TaxiDb, actorUid: string, body: Record<string, any>) {
  const rank = await db.get(COL.ranks, body.rankId);
  const operator = await db.get(COL.operators, actorUid);
  const marshal = rank?.marshalUids?.includes(actorUid);
  if (!marshal && !operator) throw new TaxiError(403, 'NOT_AUTHORISED', 'Only a marshal or the operating driver can update loading.');
  const key = laneId(body.rankId, body.routeId, body.kind || 'PASSENGER');
  const lane = await db.get(COL.lanes, key);
  if (!lane) throw new TaxiError(404, 'LANE_NOT_FOUND', 'Queue not found.');
  const entry = lane.entries.find((e: any) => e.entryId === body.entryId);
  if (!entry) throw new TaxiError(404, 'ENTRY_NOT_FOUND', 'Queue entry not found.');
  const next = String(body.status || '');
  const allowed: Record<string, string[]> = {
    WAITING: ['CALLED', 'CANCELLED'],
    CALLED: ['LOADING', 'CANCELLED'],
    LOADING: ['BOARDED', 'CANCELLED'],
    BOARDED: ['DEPARTED'],
    DEPARTED: [],
    CANCELLED: [],
  };
  if (!allowed[entry.status]?.includes(next)) {
    throw new TaxiError(409, 'INVALID_QUEUE_TRANSITION', `Cannot move queue entry from ${entry.status} to ${next}.`);
  }
  entry.status = next;
  await db.set(COL.lanes, key, lane);
  if (body.kind !== 'DRIVER') {
    await notify(db, entry.actorUid, 'LOADING_BEGINS', 'Rank update', `Your queue status is now ${next}.`);
  }
  return { entryId: entry.entryId, status: entry.status };
}

export async function listRoutes(db: TaxiDb) {
  return (await db.list(COL.routes)).map((r) => r.data).filter((r) => r.status === 'APPROVED');
}

export async function listRanks(db: TaxiDb) {
  return (await db.list(COL.ranks)).map((r) => r.data);
}

export async function getLane(db: TaxiDb, rankId: string, routeId: string, kind: string) {
  const lane = await db.get(COL.lanes, laneId(rankId, routeId, kind));
  if (!lane) return { entries: [], policy: null };
  return {
    policy: lane.policy,
    entries: lane.entries.map((e: any) => ({
      entryId: e.entryId,
      status: e.status,
      positionHint: e.joinedAt,
      actorUid: e.actorUid,
    })),
  };
}

export async function assignDriver(db: TaxiDb, ownerUid: string, vehicleId: string, driverUid: string): Promise<Record<string, any>> {
  const other = (await db.list(COL.assignments)).map((row) => row.data).find((row) => row.driverUid === driverUid && row.ownerUid === ownerUid && row.status === 'ACTIVE' && row.vehicleId !== vehicleId);
  if (other) {
    throw new TaxiError(409, 'DRIVER_ALREADY_ASSIGNED', 'Remove the current vehicle assignment before assigning this driver to another vehicle.');
  }
  return db.transact(async (tx) => {
    const vehicle = await tx.get(COL.vehicles, vehicleId);
    if (!vehicle || vehicle.ownerUid !== ownerUid || (vehicle.fleetId && vehicle.fleetId !== ownerUid)) {
      throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only assign drivers to a vehicle in your own fleet.');
    }
    if (vehicle.freshCertified !== true || vehicle.operatingStatus !== 'FRESH_CERTIFIED' || vehicle.criticalDefectOpen === true) {
      throw new TaxiError(409, 'VEHICLE_NOT_CERTIFIED', 'This vehicle is not Fresh Certified. An authorised inspection must pass before a driver can be assigned.');
    }
    const driver = await tx.get(COL.operators, driverUid);
    if (!driver || driver.accountKind === 'FLEET_OWNER') {
      throw new TaxiError(404, 'DRIVER_NOT_FOUND', 'The driver must complete a separate Taxi Driver application. Fleet approval does not create a driver.');
    }
    if (driver.sponsoredByFleetId && driver.sponsoredByFleetId !== ownerUid) {
      throw new TaxiError(403, 'OTHER_FLEET', 'That driver is linked to another fleet.');
    }
    if (driver.sponsoredByFleetId !== ownerUid) {
      throw new TaxiError(
        403,
        'DRIVER_NOT_LINKED',
        'Invite and accept this Taxi Driver on your fleet before assigning a vehicle. An unlinked account cannot receive a fleet vehicle.'
      );
    }
    const approved = driver.applicationStatus === 'APPROVED' || driver.accountStatus === 'APPROVED_PENDING_PAYMENT' || driver.accountStatus === 'ACTIVE';
    if (!approved) throw new TaxiError(409, 'DRIVER_NOT_APPROVED', 'The driver application must be approved before assignment. Fleet approval does not approve the driver.');
    const verified = ['drivingLicence', 'prdp'].every((k) => driver.documents?.[k] === 'VERIFIED');
    if (!verified) throw new TaxiError(409, 'DRIVER_NOT_VERIFIED', 'Licence and PrDP must be verified before assignment.');
    const assignmentId = `${vehicleId}_${driverUid}`;
    const current = await tx.get(COL.assignments, assignmentId);
    if (current?.status === 'ACTIVE') return { ...current, replayed: true };
    const assignment = {
      assignmentId,
      vehicleId,
      driverUid,
      ownerUid,
      fleetId: ownerUid,
      status: 'ACTIVE',
      assignedAt: now(),
      vehicleCertified: true,
      driverApprovedSeparately: true,
      replayed: false,
    };
    tx.set(COL.assignments, assignmentId, assignment);
    return assignment;
  }).then(async (assignment) => {
    if (!assignment.replayed) {
      await audit(db, ownerUid, 'DRIVER_ASSIGNED', { vehicleId, driverUid });
      await notify(db, driverUid, 'ASSIGNMENT', 'Vehicle assignment', 'A fleet assigned you to a Fresh Certified taxi. Fleet coverage does not replace your own approval.');
      await syncDriverCoverage(db, driverUid);
      const applicationId = (await db.get(COL.operators, driverUid))?.fleetDriverApplicationId;
      if (applicationId) {
        const application = await db.get(COL.sponsoredDrivers, applicationId);
        if (application && application.ownerUid === ownerUid) {
          application.assignmentStatus = 'ACTIVE';
          application.assignedVehicleId = vehicleId;
          application.updatedAt = now();
          await db.set(COL.sponsoredDrivers, applicationId, application);
        }
      }
    }
    return assignment;
  });
}

export async function unassignDriver(db: TaxiDb, ownerUid: string, vehicleId: string, driverUid: string) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle || vehicle.ownerUid !== ownerUid) throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only change drivers on your vehicle.');
  const assignmentId = `${vehicleId}_${driverUid}`;
  const assignment = await db.get(COL.assignments, assignmentId);
  if (!assignment || assignment.ownerUid !== ownerUid) throw new TaxiError(404, 'ASSIGNMENT_NOT_FOUND', 'That driver is not assigned to this vehicle.');
  assignment.status = 'REMOVED';
  assignment.removedAt = now();
  await db.set(COL.assignments, assignmentId, assignment);
  await audit(db, ownerUid, 'DRIVER_UNASSIGNED', { vehicleId, driverUid });
  return assignment;
}

export async function explainOnlineEligibility(db: TaxiDb, uid: string) {
  const operator = await db.get(COL.operators, uid);
  if (!operator) {
    return { allowed: false, code: 'OPERATOR_NOT_FOUND', reason: 'Submit a taxi driver application before going online.', nextStep: 'APPLY' };
  }
  if (operator.accountKind === 'FLEET_OWNER') {
    return { allowed: false, code: 'FLEET_NOT_A_DRIVER', reason: 'A fleet owner does not go online. Register and assign an approved driver to an inspected vehicle.', nextStep: 'DRIVERS' };
  }
  const profile = await db.get('users', uid);
  if (isStagingTestFixture(profile) && ['TAXI_DRIVER', 'FLEET_DRIVER', 'INDEPENDENT_DRIVER', 'TAXI'].includes(String(profile?.role || '').toUpperCase())) {
    return {
      allowed: false,
      code: 'STAGING_TEST_ACCOUNT',
      reason: stagingFixtureEligibilityNote(),
      nextStep: 'NONE',
      subscriptionStatus: 'NOT_CHARGED',
      stagingTestFixture: true,
      legalVerification: false,
    };
  }
  const billing = await billingFor(db, uid);
  const paidSelf = billing.find((row) => row.status === 'SANDBOX_RECORDED' || row.status === 'ACTIVE');
  const covered = billing.find((row) => row.status === 'COVERED_BY_FLEET');
  const payable = billing.find((row) => row.kind === 'INDEPENDENT' && row.coverage !== 'COVERED_BY_FLEET' && row.status !== 'NOT_CHARGED');
  const fleetAwaiting = billing.find((row) => row.status === 'FLEET_AWAITING_PAYMENT');
  const subscriptionStatus =
    paidSelf?.status || covered?.status || payable?.status || fleetAwaiting?.status || 'AWAITING_PAYMENT';
  const vehicles = (await db.list(COL.vehicles, { field: 'ownerUid', value: uid })).map((row) => row.data);
  const ownCertified = vehicles.some((row) => row.ownerUid === uid && isFreshCertifiedVehicle(row));
  const assignments = (await db.list(COL.assignments, { field: 'driverUid', value: uid })).map((row) => row.data).filter((row) => row.driverUid === uid && row.status === 'ACTIVE');
  for (const a of assignments) {
    if (a.vehicleId && !vehicles.some((v) => v.vehicleId === a.vehicleId)) {
      const assigned = await db.get(COL.vehicles, a.vehicleId);
      if (assigned) vehicles.push(assigned);
    }
  }
  const assignedCertified = assignments.some((row) => isFreshCertifiedVehicle(vehicles.find((vehicle) => vehicle.vehicleId === row.vehicleId)));
  const vehicleReady = ownCertified || assignedCertified;
  const approvedAccount = operator.accountStatus === 'ACTIVE' || operator.accountStatus === 'APPROVED_PENDING_PAYMENT' || operator.applicationStatus === 'APPROVED';
  if (!approvedAccount) {
    return { allowed: false, code: 'NOT_APPROVED', reason: operator.activationBlockedReason || 'This driver application is not approved yet.', nextStep: 'VERIFICATION' };
  }
  const today = todayJohannesburg();
  if (operator.identityDocumentType === 'PASSPORT' && operator.passportExpiry && operator.passportExpiry < today) {
    return { allowed: false, code: 'IDENTITY_DOCUMENT_EXPIRED', reason: 'Your passport has expired. Upload a valid passport for review before going online.', nextStep: 'VERIFICATION' };
  }
  if (operator.licenceExpiry && operator.licenceExpiry < today) {
    return { allowed: false, code: 'LICENCE_EXPIRED', reason: 'Your driving licence has expired. Submit the renewed licence for review.', nextStep: 'VERIFICATION' };
  }
  if (operator.prdpExpiry && operator.prdpExpiry < today) {
    return { allowed: false, code: 'PRDP_EXPIRED', reason: 'Your PrDP has expired. Submit the renewed PrDP for review.', nextStep: 'VERIFICATION' };
  }
  if (subscriptionStatus !== 'ACTIVE' && subscriptionStatus !== 'COVERED_BY_FLEET' && subscriptionStatus !== 'SANDBOX_RECORDED') {
    return {
      allowed: false,
      code: 'MEMBERSHIP_AWAITING_PAYMENT',
      reason: 'Your driver account is approved, but your membership is awaiting payment. Complete the subscription step before going online.',
      nextStep: 'SUBSCRIPTION',
      subscriptionStatus,
    };
  }
  const ownsAnyVehicle = vehicles.some((row) => row.ownerUid === uid && row.operatingStatus !== 'REMOVED');
  if (!ownsAnyVehicle && assignments.length === 0) {
    return {
      allowed: false,
      code: 'VEHICLE_NOT_ASSIGNED',
      reason: 'No taxi is assigned to this driver yet. A fleet vehicle assignment or your own registered taxi is required before going online.',
      nextStep: 'VEHICLE',
      subscriptionStatus,
    };
  }
  if (!vehicleReady) {
    return {
      allowed: false,
      code: 'VEHICLE_NOT_CERTIFIED',
      reason: 'Fresh Taxi certification is required before this vehicle can operate. Document upload alone is not a certificate.',
      nextStep: 'VEHICLE',
      subscriptionStatus,
    };
  }
  const certified = vehicles.filter(
    (row) =>
      isFreshCertifiedVehicle(row) &&
      (row.ownerUid === uid || assignments.some((a) => a.vehicleId === row.vehicleId))
  );
  const checks = await Promise.all(certified.map((row) => taxiVehicleCheck(db, row)));
  if (!checks.some((c) => c.eligible)) {
    return { allowed: false, code: checks[0].code, reason: checks[0].message, nextStep: 'VEHICLE', subscriptionStatus };
  }
  if (operator.accountStatus !== 'ACTIVE' && subscriptionStatus !== 'COVERED_BY_FLEET' && subscriptionStatus !== 'SANDBOX_RECORDED') {
    return { allowed: false, code: 'NOT_ACTIVE', reason: operator.activationBlockedReason || 'This taxi profile is not activated.', nextStep: 'VERIFICATION', subscriptionStatus };
  }
  return { allowed: true, code: 'ELIGIBLE', reason: 'Eligible to go online.', nextStep: 'NONE', subscriptionStatus };
}

export async function setAvailability(db: TaxiDb, uid: string, online: boolean) {
  const operator = await db.get(COL.operators, uid);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'Submit a taxi application before changing availability.');
  if (online) {
    const gate = await explainOnlineEligibility(db, uid);
    if (!gate.allowed) throw new TaxiError(403, gate.code, gate.reason);
  }
  operator.operationalStatus = online ? 'ONLINE' : 'OFFLINE';
  operator.availabilityNote = 'Online status does not approve a service or a vehicle.';
  await db.set(COL.operators, uid, operator);
  return {
    operationalStatus: operator.operationalStatus,
    accountStatus: operator.accountStatus,
    servicesApproved: operator.servicesApproved || [],
    online: operator.operationalStatus === 'ONLINE',
    note: online
      ? 'Server confirmed online. Eligibility was checked before this status was stored.'
      : 'Server confirmed offline.',
  };
}

export async function reportIncident(db: TaxiDb, uid: string, body: Record<string, any>) {
  const incidentId = id('inc');
  const incident = {
    incidentId,
    reporterUid: uid,
    bookingId: body.bookingId || null,
    category: String(body.category || 'SAFETY'),
    description: String(body.description || '').slice(0, 1000),
    status: 'SUBMITTED',
    escalation: 'NOT_ESCALATED',
    deliveryAttempts: [{ channel: 'IN_APP_SUPPORT', at: now(), result: 'RECORDED' }],
    emergencyServicesContacted: false,
    createdAt: now(),
  };
  await db.set(COL.incidents, incidentId, incident);
  await notify(db, uid, 'INCIDENT_UPDATE', 'Report recorded', sosView(incident).note);
  return sosView(incident);
}

export async function openSupport(db: TaxiDb, uid: string, body: Record<string, any>) {
  const caseId = id('sup');
  const supportCase = {
    caseId,
    uid,
    type: body.type || 'SUPPORT',
    details: String(body.details || '').slice(0, 1000),
    bookingId: body.bookingId || null,
    status: 'OPEN',
    createdAt: now(),
  };
  await db.set(COL.support, caseId, supportCase);
  return supportCase;
}

export async function shareJourney(db: TaxiDb, uid: string, bookingId: string, contactName: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  const shareId = id('shr');
  const token = randomBytes(12).toString('hex');
  await db.set(COL.shares, shareId, {
    shareId,
    bookingId,
    ownerUid: uid,
    contactName: String(contactName || 'Trusted contact').slice(0, 80),
    tokenHash: hash(token),
    createdAt: now(),
  });
  return {
    shareId,
    token,
    sharedFields: ['route', 'operator name', 'vehicle label', 'status'],
    withheld: ['ID number', 'phone', 'exact cash record'],
  };
}

export async function resolveShare(db: TaxiDb, shareId: string, token: string) {
  const share = await db.get(COL.shares, shareId);
  if (!share || hash(token) !== share.tokenHash) throw new TaxiError(403, 'BAD_SHARE', 'This share link is not valid.');
  const booking = await db.get(COL.bookings, share.bookingId);
  if (!booking) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  return {
    origin: booking.origin,
    destination: booking.destination,
    travelDate: booking.travelDate,
    departureTime: booking.departureTime,
    status: booking.status,
    operatorName: booking.operatorName,
    vehicleLabel: booking.vehicleLabel,
    seatNumbers: booking.seatNumbers,
  };
}

export async function addReview(db: TaxiDb, uid: string, bookingId: string, body: Record<string, any>) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  if (booking.status !== 'COMPLETED') throw new TaxiError(409, 'NOT_COMPLETE', 'Reviews open after the journey is completed.');
  const existing = (await db.list(COL.reviews)).find((r) => r.data.bookingId === bookingId);
  if (existing) throw new TaxiError(409, 'ALREADY_REVIEWED', 'This journey already has a review.');
  const reviewId = id('rev');
  const review = {
    reviewId,
    bookingId,
    uid,
    driverScore: clampScore(body.driverScore),
    vehicleScore: clampScore(body.vehicleScore),
    journeyScore: clampScore(body.journeyScore),
    comment: String(body.comment || '').slice(0, 500),
    createdAt: now(),
  };
  await db.set(COL.reviews, reviewId, review);
  return review;
}

function clampScore(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 5) throw new TaxiError(400, 'BAD_SCORE', 'Scores are 1 to 5.');
  return n;
}

export async function saveFavourite(db: TaxiDb, uid: string, routeId: string) {
  const pref = (await db.get(COL.favourites, uid)) || { uid, favourites: [], recent: [] };
  if (!pref.favourites.includes(routeId)) pref.favourites.push(routeId);
  pref.recent = [routeId, ...pref.recent.filter((id: string) => id !== routeId)].slice(0, 8);
  await db.set(COL.favourites, uid, pref);
  return pref;
}

export async function myNotifications(db: TaxiDb, uid: string) {
  return (await db.list(COL.notifications, { field: 'uid', value: uid }))
    .map((n) => n.data)
    .filter((n) => n.uid === uid)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function retryNotification(db: TaxiDb, uid: string, notificationId: string) {
  const item = await db.get(COL.notifications, notificationId);
  if (!item || item.uid !== uid) throw new TaxiError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
  item.attempts = Number(item.attempts || 1) + 1;
  item.status = 'DELIVERY_RECORDED';
  item.lastError = null;
  item.retriedAt = now();
  await db.set(COL.notifications, notificationId, item);
  return item;
}

export async function createParcel() {
  throw new TaxiError(
    403,
    'PARCEL_NOT_ACTIVATED',
    'Parcel transport is designed but not activated. It stays separate from passenger bookings until security and legal review.'
  );
}

export async function verifyVehiclePublic(db: TaxiDb, vehicleId: string) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle) throw new TaxiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
  return {
    vehicleId,
    registrationMasked: `ending ${String(vehicle.registration || '').slice(-3)}`,
    operatingStatus: vehicle.operatingStatus,
    criticalDefectOpen: vehicle.criticalDefectOpen === true,
    freshCertified: vehicle.freshCertified === true && vehicle.operatingStatus === 'FRESH_CERTIFIED',
  };
}

export async function listOperatorVehicles(db: TaxiDb, uid: string): Promise<Record<string, any>[]> {
  const owned = (await db.list(COL.vehicles)).map((v) => v.data).filter((v) => v.ownerUid === uid && v.operatingStatus !== 'REMOVED');
  const assignmentRows = (await db.list(COL.assignments))
    .map((row) => row.data)
    .filter((row) => row.driverUid === uid && row.status === 'ACTIVE');
  const assigned: Record<string, any>[] = [];
  for (const assignment of assignmentRows) {
    if (owned.some((row) => row.vehicleId === assignment.vehicleId)) continue;
    const vehicle = await db.get(COL.vehicles, assignment.vehicleId);
    if (!vehicle || vehicle.operatingStatus === 'REMOVED') continue;
    assigned.push({
      ...vehicle,
      assignmentStatus: assignment.status,
      assignmentId: assignment.assignmentId,
      assignedByFleetId: assignment.ownerUid || assignment.fleetId || null,
      ownedByCaller: false,
    });
  }
  return [
    ...owned.map((row) => ({ ...row, ownedByCaller: true })),
    ...assigned,
  ];
}

/** EMULATOR_PILOT only — authorised inspection still required in non-pilot environments via /admin/inspections. */
export async function pilotRecordVehicleInspection(db: TaxiDb, ownerUid: string, body: Record<string, any>) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'Pilot vehicle inspection is available only in EMULATOR_PILOT / sandbox tests. Production requires an authorised safety inspector.');
  }
  const vehicleId = String(body.vehicleId || '');
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle || vehicle.ownerUid !== ownerUid) {
    throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only request a pilot inspection for a vehicle you own.');
  }
  if (body.outcome && body.outcome !== 'PASS' && body.outcome !== 'FAIL') {
    throw new TaxiError(400, 'BAD_OUTCOME', 'outcome must be PASS or FAIL.');
  }
  const inspection = await recordInspection(db, ownerUid, {
    vehicleId,
    outcome: body.outcome === 'FAIL' ? 'FAIL' : 'PASS',
    defects: Array.isArray(body.defects) ? body.defects : [],
    nextInspectionDate: body.nextInspectionDate || null,
  });
  return {
    ...inspection,
    note: 'EMULATOR_PILOT inspection recorded. This is not a municipal or regulatory certificate. Android cannot set Fresh Certified directly.',
  };
}

export async function listForAdmin(db: TaxiDb, col: string) {
  return (await db.list(col)).map((r) => r.data);
}

export async function receipt(db: TaxiDb, uid: string, bookingId: string) {
  const booking = await db.get(COL.bookings, bookingId);
  if (!booking || booking.passengerUid !== uid) throw new TaxiError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  const confirmed = ['CONFIRMED', 'AWAITING_CASH_AT_BOARDING', 'BOARDING', 'BOARDED', 'DEPARTED', 'COMPLETED'];
  if (!confirmed.includes(booking.status)) {
    throw new TaxiError(409, 'NOT_CONFIRMED', 'A receipt is available after the booking is confirmed.');
  }
  return {
    reference: booking.reference || null,
    passengerName: booking.passengerName || null,
    driverName: booking.driverName || booking.operatorName || null,
    vehicleRegistration: booking.vehicleRegistration || null,
    route: `${booking.pickup || booking.origin} → ${booking.destination}`,
    travelDate: booking.travelDate,
    departureTime: booking.departureTime || null,
    seatNumbers: booking.seatNumbers || null,
    seatCount: booking.seatCount || null,
    fareDueCents: booking.totalFareCents,
    cashLabel: cashLabel(booking.cashStatus),
    status: booking.status,
    boardedAt: booking.boardedAt || null,
    departureStatus: booking.boardingReceipt?.departureStatus || booking.status,
    independentlyVerified: false,
    statement: booking.boardedAt
      ? 'Boarding receipt. Cash was recorded by the driver and is not independently verified. Elite Go did not collect this fare.'
      : 'Digital cash receipt. Elite Go did not collect or verify this fare.',
  };
}

export async function availableTaxis(db: TaxiDb, routeId: string) {
  const route = await db.get(COL.routes, routeId);
  if (!route) throw new TaxiError(404, 'ROUTE_NOT_FOUND', 'Route not found.');
  const checkedIn = await db.list(COL.lanes);
  const vehicles = await db.list(COL.vehicles);
  const freshCutoff = now() - LOCATION_FRESH_MS;
  return vehicles
    .map((v) => v.data)
    .filter((v) => v.operatingStatus === 'FRESH_CERTIFIED' && v.criticalDefectOpen !== true)
    .map((v) => {
      const lane = checkedIn.find((l) => l.data.routeId === routeId && l.data.kind === 'DRIVER' && l.data.entries?.some((e: any) => e.actorUid === v.ownerUid && e.status === 'WAITING'));
      const locationAt = v.locationUpdatedAt || 0;
      return {
        vehicleId: v.vehicleId,
        registrationMasked: `ending ${String(v.registration).slice(-3)}`,
        operatingStatus: v.operatingStatus,
        checkedIn: Boolean(lane),
        locationFresh: locationAt >= freshCutoff,
        availabilityClaim: locationAt >= freshCutoff ? 'Location recently reported' : 'Do not treat this taxi as available from location data. The last report is stale or missing.',
      };
    });
}

export async function reportDelay(db: TaxiDb, uid: string, departureId: string, note: string) {
  const departure = await db.get(COL.departures, departureId);
  if (!departure || departure.operatorUid !== uid) throw new TaxiError(403, 'NOT_YOUR_DEPARTURE', 'You cannot delay this departure.');
  departure.delayNote = String(note || '').slice(0, 300);
  departure.delayedAt = now();
  await db.set(COL.departures, departureId, departure);
  const bookings = (await db.list(COL.bookings)).filter((b) => b.data.departureId === departureId);
  for (const row of bookings) {
    if (['CANCELLED', 'EXPIRED', 'COMPLETED'].includes(row.data.status)) continue;
    await notify(db, row.data.passengerUid, 'DEPARTURE_DELAYED', 'Departure delayed', departure.delayNote || 'The operator reported a delay.');
  }
  return { departureId, delayNote: departure.delayNote };
}

export async function recordMaintenance(db: TaxiDb, uid: string, vehicleId: string, note: string) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle || vehicle.ownerUid !== uid) throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only record maintenance for your vehicle.');
  const maintenanceId = id('mnt');
  const record = { maintenanceId, vehicleId, note: String(note).slice(0, 500), createdAt: now(), createdBy: uid };
  await db.set(COL.maintenance, maintenanceId, record);
  return record;
}

async function requireVerifiedFleet(db: TaxiDb, ownerUid: string) {
  const fleet = await db.get(COL.fleets, ownerUid);
  const owner = await db.get(COL.operators, ownerUid);
  if (!fleet || fleet.ownerUid !== ownerUid || owner?.accountKind !== 'FLEET_OWNER') {
    throw new TaxiError(403, 'NOT_A_FLEET', 'Only the verified fleet owner can manage that fleet.');
  }
  const status = owner.applicationStatus || fleet.applicationStatus;
  const allowed = status === 'APPROVED' || owner.accountStatus === 'APPROVED_PENDING_PAYMENT' || owner.accountStatus === 'ACTIVE';
  if (!allowed) {
    throw new TaxiError(403, 'FLEET_NOT_VERIFIED', 'The fleet must be verified before drivers can be registered.');
  }
  return { fleet, owner };
}

function publicDriverApplication(row: Record<string, any>) {
  return maskTaxiIdentity(row);
}

function applicationIdentityKey(applicationId: string) {
  return `app_${applicationId}`;
}

/** Moves a fleet application's restricted identity record to the activated driver uid. */
async function moveApplicationIdentity(db: TaxiDb, application: Record<string, any>, uid: string) {
  const store = taxiIdentityStore(db);
  const fromKey = application.identityRef;
  if (!fromKey || fromKey === uid) return application.identityRef || null;
  const record = await store.get(fromKey);
  if (!record || !record.number) return fromKey;
  const existing = await store.get(uid);
  if (!existing) {
    await store.set(uid, { ...record, subjectUid: uid, movedFrom: fromKey, updatedAt: now() });
  }
  const copied = existing ?? (await store.get(uid));
  if (!copied || copied.number !== record.number) {
    // Keep the application record intact if the copy cannot be confirmed.
    return fromKey;
  }
  await store.set(fromKey, {
    documentType: record.documentType,
    numberLast4: record.numberLast4,
    numberMasked: record.numberMasked,
    movedTo: uid,
    applicationId: application.applicationId,
    updatedAt: now(),
    createdAt: record.createdAt,
  });
  return uid;
}

async function issueDriverInvitation(db: TaxiDb, ownerUid: string, fleet: Record<string, any>, application: Record<string, any>) {
  const rawToken = randomBytes(24).toString('hex');
  const invitationId = id('inv');
  const invitation: Record<string, any> = {
    invitationId,
    applicationId: application.applicationId,
    fleetId: fleet.fleetId,
    ownerUid,
    email: application.email,
    phone: application.phone,
    tokenHash: hash(rawToken),
    expiresAt: now() + 72 * 60 * 60 * 1000,
    status: 'CREATED',
    emailStatus: 'NOT_SENT',
    accountState: 'INVITED',
    createdAt: now(),
  };
  const link = `elitego://fleet-driver/activate?token=${rawToken}`;
  if (!process.env.JEST_WORKER_ID) {
    try {
      const { sendEmailWithRetry } = await import('../services/emailService');
      const sent = await sendEmailWithRetry({
        to: application.email,
        subject: 'Elite Taxi fleet driver activation',
        textBody: `${link}\n\nActivate your own Fleet Driver sign-in for ${fleet.businessName}. Create your password in the app. This message does not contain a password. Acceptance is not approval.`,
        idempotencyKey: `fleet-driver-${invitationId}`,
        metadata: { invitationId, applicationId: application.applicationId },
      });
      invitation.emailStatus = sent.status;
      invitation.emailEvidence = sent.evidence;
      if (sent.status === 'SENT' || sent.status === 'ACCEPTED') invitation.status = 'EMAIL_SENT';
    } catch (error) {
      invitation.emailStatus = 'FAILED';
      invitation.emailEvidence = error instanceof Error ? error.message : 'Email was not sent.';
    }
  } else {
    invitation.emailStatus = 'QUEUED';
    invitation.emailEvidence = 'TEST_SKIPPED_NO_MAILBOX';
  }
  await db.set(COL.invitations, invitationId, invitation);
  return {
    invitationId,
    status: invitation.status,
    emailStatus: invitation.emailStatus,
    emailEvidence: invitation.emailEvidence || null,
    expiresAt: invitation.expiresAt,
    mailboxDelivered: invitation.status === 'EMAIL_DELIVERED',
    note: invitation.status === 'EMAIL_SENT'
      ? 'The email provider accepted the activation message. Delivery to the mailbox is not confirmed unless the provider reports it.'
      : 'No mailbox delivery was confirmed. The activation link was not included in this response and no password was created.',
  };
}

export async function activateFleetDriver(db: TaxiDb, body: Record<string, any>) {
  const token = String(body.token || '');
  const password = String(body.password || '');
  const email = String(body.email || '').trim().toLowerCase();
  if (token.length < 20) throw new TaxiError(400, 'BAD_TOKEN', 'The activation link is not valid.');
  const passwordProblem = newPasswordProblem(password, email);
  if (passwordProblem) {
    throw new TaxiError(400, 'WEAK_PASSWORD', `${passwordProblem} It is not stored in the invitation.`);
  }
  const tokenHash = hash(token);
  const invitation = (await db.list(COL.invitations)).map((row) => row.data).find((row) => row.tokenHash === tokenHash);
  if (!invitation) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'This activation link is not valid.');
  if (invitation.status === 'REVOKED' || invitation.status === 'EXPIRED' || invitation.expiresAt < now()) {
    invitation.status = invitation.status === 'REVOKED' ? 'REVOKED' : 'EXPIRED';
    await db.set(COL.invitations, invitation.invitationId, invitation);
    throw new TaxiError(409, 'INVITE_EXPIRED', 'This activation link has expired or was revoked.');
  }
  if (invitation.status === 'ACCEPTED' && invitation.driverUid) {
    return { replayed: true, status: 'ACCEPTED', accountState: 'REGISTRATION_REQUIRED', uid: invitation.driverUid };
  }
  const application = await db.get(COL.sponsoredDrivers, invitation.applicationId);
  if (!application || application.email !== email) {
    throw new TaxiError(403, 'EMAIL_MISMATCH', 'Use the email address on the fleet driver application.');
  }
  const { admin } = await import('../config/firebase');
  let user;
  try {
    user = await admin.auth().createUser({ email, password, displayName: application.fullName, emailVerified: true });
  } catch (error: any) {
    if (error?.code === 'auth/email-already-exists') {
      throw new TaxiError(409, 'EMAIL_IN_USE', 'That email already has a sign-in. Use a separate driver email.');
    }
    throw new TaxiError(503, 'AUTH_UNAVAILABLE', 'The driver sign-in could not be created.');
  }
  const identityRef = await moveApplicationIdentity(db, application, user.uid);
  const operator = {
    operatorId: user.uid,
    uid: user.uid,
    accountKind: 'FLEET_DRIVER',
    fullName: application.fullName,
    phone: application.phone,
    email,
    identityDocumentType: application.identityDocumentType || 'SA_ID',
    saIdNumber: maskedTaxiNumber(application.saIdNumber),
    passportNumber: maskedTaxiNumber(application.passportNumber),
    passportIssueCountry: application.passportIssueCountry || '',
    nationality: application.nationality || '',
    passportExpiry: application.passportExpiry || '',
    idNumberLast4: application.idNumberLast4 || '',
    identityRef,
    dateOfBirth: application.dateOfBirth,
    residentialAddress: application.residentialAddress,
    emergencyContact: application.emergencyContactName,
    licenceNumber: application.licenceNumber,
    licenceCode: application.licenceCode,
    licenceExpiry: application.licenceExpiry,
    prdpNumber: application.prdpNumber,
    prdpCategory: application.prdpCategory,
    prdpExpiry: application.prdpExpiry,
    servicesRequestedList: application.servicesRequestedList,
    servicesApproved: [],
    documents: application.documents,
    sponsoredByFleetId: application.ownerUid,
    fleetId: application.fleetId,
    fleetDriverApplicationId: application.applicationId,
    employerName: application.fleetId,
    applicationReference: application.applicationId,
    accountStatus: 'UNDER_REVIEW',
    applicationStatus: 'SUBMITTED',
    accountState: 'REGISTRATION_REQUIRED',
    activationBlockedReason: 'Password created. Review your details and record your own consent. The fleet owner cannot approve you.',
    createdAt: now(),
    updatedAt: now(),
  };
  await db.set(COL.operators, user.uid, operator);
  invitation.status = 'ACCEPTED';
  invitation.driverUid = user.uid;
  invitation.acceptedAt = now();
  invitation.tokenHash = null;
  await db.set(COL.invitations, invitation.invitationId, invitation);
  application.linkedDriverUid = user.uid;
  application.identityRef = identityRef;
  application.accountState = 'REGISTRATION_REQUIRED';
  application.updatedAt = now();
  await db.set(COL.sponsoredDrivers, application.applicationId, application);
  await audit(db, user.uid, 'FLEET_DRIVER_ACTIVATED', { applicationId: application.applicationId, fleetId: application.fleetId });
  return {
    replayed: false,
    uid: user.uid,
    email,
    accountKind: 'FLEET_DRIVER',
    accountState: 'REGISTRATION_REQUIRED',
    invitationStatus: 'ACCEPTED',
    note: 'Sign in with this email and the password you just created. Consent is still required. This is not approval.',
    fullName: application.fullName,
    phone: application.phone,
  };
}

export async function registerFleetDriver(db: TaxiDb, ownerUid: string, body: Record<string, any>): Promise<Record<string, any>> {
  const { fleet } = await requireVerifiedFleet(db, ownerUid);
  const required = [
    'fullName', 'phone', 'email', 'dateOfBirth', 'residentialAddress',
    'emergencyContactName', 'emergencyContactPhone', 'emergencyRelationship',
    'yearsDriving', 'taxiExperience', 'townsAndRoutes', 'licenceNumber', 'licenceCode', 'licenceExpiry',
    'prdpNumber', 'prdpCategory', 'prdpExpiry', 'employmentStart',
  ];
  for (const field of required) {
    if (!body[field]) throw new TaxiError(400, 'MISSING_FIELD', `${field} is required.`);
  }
  if (!/^(\d{4})-(\d{2})-(\d{2})$/.test(String(body.dateOfBirth))) {
    throw new TaxiError(400, 'BAD_DATE', 'Date of birth must be YYYY-MM-DD.');
  }
  if (body.photographSubmitted !== true) {
    throw new TaxiError(400, 'PHOTO_REQUIRED', 'A driver photograph must be marked as submitted. The fleet owner still cannot approve the identity.');
  }
  if (body.ownerConsent !== true) {
    throw new TaxiError(400, 'CONSENT_REQUIRED', 'The fleet owner must confirm this registration. The owner cannot approve the driver.');
  }
  if (!hasIdentityNumber(body)) {
    throw new TaxiError(400, 'IDENTITY_REQUIRED', 'Enter the driver South African ID number or passport details.');
  }
  const { identity, ...maskedIdentity } = operatorIdentity(body, undefined, 'FLEET_DRIVER');
  if (identity.documentType === 'SA_ID' && identity.dateOfBirth !== String(body.dateOfBirth)) {
    throw new TaxiError(400, 'DOB_MISMATCH', 'The date of birth does not match the South African ID number.');
  }
  const phone = saMobile(body.phone);
  const requestKey = String(body.clientRequestId || `${phone}:${hash(identity.number).slice(0, 16)}`).slice(0, 80);
  const existing = (await db.list(COL.sponsoredDrivers)).map((row) => row.data).find((row) =>
    row.ownerUid === ownerUid && row.clientRequestId === requestKey && row.applicationStatus !== 'WITHDRAWN'
  );
  if (existing) return { ...publicDriverApplication(existing), replayed: true };
  const applicationId = id('drv');
  const services = normalizeRequestedServices(body);
  if (!services.list.length) {
    throw new TaxiError(400, 'MISSING_FIELD', 'Select the services this driver is being put forward for. Selecting them does not approve them.');
  }
  if (!languageList(body).length) {
    throw new TaxiError(400, 'MISSING_FIELD', 'languages is required.');
  }
  const record = {
    applicationId,
    clientRequestId: requestKey,
    fleetId: fleet.fleetId,
    ownerUid,
    sponsoredByFleetId: ownerUid,
    fullName: clip(body.fullName, 120),
    surname: clip(body.surname, 80),
    ...maskedIdentity,
    identityRef: applicationIdentityKey(applicationId),
    dateOfBirth: clip(body.dateOfBirth, 10),
    phone,
    email: clip(body.email, 120).toLowerCase(),
    residentialAddress: clip(body.residentialAddress, 200),
    emergencyContact: clip(body.emergencyContactName, 120),
    emergencyContactName: clip(body.emergencyContactName, 120),
    emergencyContactPhone: saMobile(body.emergencyContactPhone),
    emergencyRelationship: clip(body.emergencyRelationship, 40),
    photographSubmitted: true,
    association: clip(body.association, 160),
    employmentStart: clip(body.employmentStart, 10),
    fleetRelationship: 'FLEET_DRIVER',
    experience: {
      yearsDriving: clip(body.yearsDriving, 20),
      taxiExperience: clip(body.taxiExperience, 400),
      previousTransport: clip(body.previousTransport, 400),
      languages: languageList(body),
      townsAndRoutes: clip(body.townsAndRoutes, 400),
      previousOperator: clip(body.previousOperator, 160),
    },
    documents: {
      identity: 'SUBMITTED',
      drivingLicence: body.licenceNumber ? 'SUBMITTED' : 'NOT_STARTED',
      prdp: body.prdpNumber ? 'SUBMITTED' : 'NOT_STARTED',
      operatingLicence: body.operatingLicenceNumber ? 'SUBMITTED' : 'NOT_STARTED',
    },
    licenceNumber: clip(body.licenceNumber, 40),
    licenceCode: clip(body.licenceCode, 12),
    licenceExpiry: clip(body.licenceExpiry, 10),
    prdpNumber: clip(body.prdpNumber, 40),
    prdpCategory: clip(body.prdpCategory, 40),
    prdpExpiry: clip(body.prdpExpiry, 10),
    servicesRequestedList: services.list,
    requestedVehicleId: body.vehicleId || null,
    consent: { ownerConfirmed: true, driverConsent: false, driverConsentAt: null },
    applicationStatus: 'AWAITING_DRIVER_CONSENT',
    accountState: 'INVITED',
    verificationStatus: 'NOT_STARTED',
    assignmentStatus: 'UNASSIGNED',
    accountKind: 'FLEET_DRIVER_APPLICATION',
    createdAt: now(),
    updatedAt: now(),
  };
  await storeTaxiIdentity(db, applicationIdentityKey(applicationId), identity, {
    applicationId,
    source: 'FLEET_DRIVER_APPLICATION',
  });
  await db.set(COL.sponsoredDrivers, applicationId, record);
  const invitation = await issueDriverInvitation(db, ownerUid, fleet, record);
  await audit(db, ownerUid, 'FLEET_DRIVER_REGISTERED', { applicationId, fleetId: fleet.fleetId, invitationId: invitation.invitationId });
  return {
    ...publicDriverApplication(record),
    replayed: false,
    invitation,
    note: 'The fleet owner cannot approve this identity. The driver must open the activation link, create a password and consent. No password is sent by email.',
  };
}

export async function inviteFleetDriver(db: TaxiDb, ownerUid: string, body: Record<string, any>) {
  const { fleet } = await requireVerifiedFleet(db, ownerUid);
  if (!body.phone && !body.email) throw new TaxiError(400, 'MISSING_FIELD', 'A mobile number or email is required to invite a driver.');
  const phone = body.phone ? saMobile(body.phone) : '';
  const inviteEmail = clip(body.email, 120).toLowerCase();
  const requestKey = String(body.clientRequestId || `${phone}:${inviteEmail}`).slice(0, 80);
  const invitations = (await db.list(COL.invitations)).map((row) => row.data);

  // Expire stale open invites so legitimate re-invite after expiry is allowed.
  for (const row of invitations) {
    if (
      row.ownerUid === ownerUid &&
      row.status === 'INVITED' &&
      typeof row.expiresAt === 'number' &&
      row.expiresAt < now()
    ) {
      row.status = 'EXPIRED';
      await db.set(COL.invitations, row.invitationId, row);
    }
  }

  const replayOpenInvite = (existing: Record<string, any>) => ({
    invitationId: existing.invitationId,
    fleetId: existing.fleetId,
    ownerUid: existing.ownerUid,
    phone: existing.phone || '',
    email: existing.email || '',
    driverUid: existing.driverUid || null,
    servicesRequested: existing.servicesRequested || [],
    status: existing.status,
    expiresAt: existing.expiresAt || null,
    claimToken: undefined as string | undefined,
    qrPayload: undefined as string | undefined,
    replayed: true,
    note: 'Invitation already open for this driver identity. The claim token is only returned when the invitation is first created.',
  });

  const existingByClient = invitations.find(
    (row) => row.ownerUid === ownerUid && row.clientRequestId === requestKey && row.status === 'INVITED'
  );
  if (existingByClient) return replayOpenInvite(existingByClient);

  // Identity idempotency: same fleet + email/phone cannot hold two active INVITED rows
  // even when clientRequestId differs (accidental double-tap / duplicate submit).
  const existingByIdentity = invitations.find((row) => {
    if (row.ownerUid !== ownerUid || row.status !== 'INVITED') return false;
    if (typeof row.expiresAt === 'number' && row.expiresAt < now()) return false;
    const emailMatch =
      !!inviteEmail && !!row.email && String(row.email).toLowerCase() === inviteEmail;
    const phoneMatch = !!phone && !!row.phone && row.phone === phone;
    return emailMatch || phoneMatch;
  });
  if (existingByIdentity) return replayOpenInvite(existingByIdentity);

  const services = normalizeRequestedServices(body);
  const operators = (await db.list(COL.operators)).map((row) => row.data);
  const match = operators.find(
    (row) =>
      (row.accountKind === 'INDEPENDENT_DRIVER' || row.accountKind === 'FLEET_DRIVER') &&
      ((phone && row.phone === phone) ||
        (inviteEmail && row.email && String(row.email).toLowerCase() === inviteEmail))
  );
  const invitationId = id('inv');
  const rawToken = randomBytes(24).toString('hex');
  const invitation = {
    invitationId,
    clientRequestId: requestKey,
    fleetId: fleet.fleetId,
    ownerUid,
    phone,
    email: inviteEmail,
    driverUid: match?.uid || match?.operatorId || null,
    servicesRequested: services.list,
    status: 'INVITED',
    tokenHash: hash(rawToken),
    expiresAt: now() + 72 * 60 * 60 * 1000,
    createdAt: now(),
  };
  await db.set(COL.invitations, invitationId, invitation);
  if (match?.uid || match?.operatorId) {
    await notify(db, match.uid || match.operatorId, 'FLEET_INVITE', 'Fleet invitation', `${fleet.businessName} invited you to drive. Accepting does not approve you.`);
  }
  await audit(db, ownerUid, 'FLEET_DRIVER_INVITED', { invitationId, matched: Boolean(match), driverUid: invitation.driverUid });
  return {
    invitationId,
    fleetId: fleet.fleetId,
    ownerUid,
    phone: invitation.phone,
    email: invitation.email,
    driverUid: invitation.driverUid,
    servicesRequested: invitation.servicesRequested,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    claimToken: rawToken,
    qrPayload: `elitego://fleet-invite/claim?token=${rawToken}`,
    replayed: false,
    note: 'Show or share the QR once. The token is hashed server-side. Accepting does not approve the driver.',
  };
}

export async function listPendingFleetInvitations(db: TaxiDb, driverUid: string) {
  const driver = await db.get(COL.operators, driverUid);
  if (!driver || (driver.accountKind !== 'INDEPENDENT_DRIVER' && driver.accountKind !== 'FLEET_DRIVER')) {
    return [];
  }
  const fleets = (await db.list(COL.fleets)).map((row) => row.data);
  return (await db.list(COL.invitations))
    .map((row) => row.data)
    .filter((row) => {
      if (row.status !== 'INVITED') return false;
      if (row.expiresAt && row.expiresAt < now()) return false;
      if (row.driverUid && row.driverUid === driverUid) return true;
      if (row.phone && driver.phone && row.phone === driver.phone) return true;
      if (row.email && driver.email && String(row.email).toLowerCase() === String(driver.email).toLowerCase()) return true;
      return false;
    })
    .map((row) => {
      const fleet = fleets.find((item) => item.fleetId === row.fleetId || item.ownerUid === row.ownerUid);
      return {
        invitationId: row.invitationId,
        fleetId: row.fleetId,
        ownerUid: row.ownerUid,
        businessName: fleet?.businessName || '',
        status: row.status,
        expiresAt: row.expiresAt || null,
        servicesRequested: row.servicesRequested || [],
        createdAt: row.createdAt,
      };
    });
}

export async function claimFleetInvitationByToken(db: TaxiDb, driverUid: string, token: string, accept = true) {
  const tokenHash = hash(String(token || '').trim());
  if (!tokenHash || String(token || '').trim().length < 20) {
    throw new TaxiError(400, 'BAD_TOKEN', 'A valid fleet invitation token is required.');
  }
  const invitation = (await db.list(COL.invitations))
    .map((row) => row.data)
    .find((row) => row.tokenHash === tokenHash && row.status === 'INVITED');
  if (!invitation) {
    throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation token is invalid, used or unknown.');
  }
  if (invitation.expiresAt && invitation.expiresAt < now()) {
    invitation.status = 'EXPIRED';
    await db.set(COL.invitations, invitation.invitationId, invitation);
    throw new TaxiError(410, 'INVITE_EXPIRED', 'This fleet invitation has expired.');
  }
  return respondFleetInvitation(db, driverUid, invitation.invitationId, accept);
}

/** EMULATOR_PILOT / Jest only — advances the caller's own application after document submit. */
export function isEmulatorPilotRuntime() {
  const env = String(process.env.ELITE_ENV || process.env.EG_ENV || '').toUpperCase();
  if (env === 'PRODUCTION' || process.env.NODE_ENV === 'production') return false;
  if (process.env.ELITE_DATA_BACKEND === 'postgres' && process.env.NODE_ENV !== 'test') return false;
  return (
    process.env.USE_EMULATOR === 'true' ||
    !!process.env.FIRESTORE_EMULATOR_HOST ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    !!process.env.JEST_WORKER_ID
  );
}

export async function pilotSelfReviewOperator(db: TaxiDb, uid: string) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'Self-review is available only in EMULATOR_PILOT / sandbox tests.');
  }
  const operator = await db.get(COL.operators, uid);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'No taxi application found for this account.');
  const docs =
    operator.accountKind === 'FLEET_OWNER'
      ? { identity: 'VERIFIED', personal: 'VERIFIED', businessRegistration: 'VERIFIED' }
      : { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' };
  const services =
    Array.isArray(operator.servicesRequestedList) && operator.servicesRequestedList.length
      ? operator.servicesRequestedList
      : ['LOCAL'];
  return reviewOperator(db, uid, uid, {
    documents: docs,
    servicesApproved: services,
    reason: 'EMULATOR_PILOT self-review. Not official regulatory approval.',
  });
}

/**
 * EMULATOR_PILOT only — merge service approvals onto an already-active operator
 * without resetting membership to APPROVED_PENDING_PAYMENT.
 * Does not grant municipal permits; sandbox eligibility only.
 */
/**
 * EMULATOR_PILOT only — ensure Auth + admin_users for ops/support pilot accounts.
 * Creates or updates password PilotPass1! and writes admin_users/{uid}.
 * Never runs outside emulator / Jest.
 */
export async function pilotEnsureOpsAdmin() {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'ensure-ops-admin is available only in EMULATOR_PILOT / sandbox tests.');
  }
  const { admin } = await import('../config/firebase');
  const firestore = admin.firestore();

  async function ensureAdminUser(
    email: string,
    password: string,
    role: 'OPERATIONS_ADMIN' | 'SUPPORT_AGENT'
  ) {
    let uid: string;
    let created = false;
    try {
      const existing = await admin.auth().getUserByEmail(email);
      uid = existing.uid;
      await admin.auth().updateUser(uid, { password, emailVerified: true });
    } catch (error: any) {
      if (error?.code !== 'auth/user-not-found') {
        throw new TaxiError(503, 'AUTH_UNAVAILABLE', `Could not load Auth user for ${email}.`);
      }
      try {
        const user = await admin.auth().createUser({
          email,
          password,
          emailVerified: true,
          displayName: role === 'OPERATIONS_ADMIN' ? 'Taxi Ops Pilot' : 'Taxi Support Pilot',
        });
        uid = user.uid;
        created = true;
      } catch (createErr: any) {
        throw new TaxiError(503, 'AUTH_UNAVAILABLE', `Could not create Auth user for ${email}: ${createErr?.message || createErr}`);
      }
    }
    await firestore.collection('admin_users').doc(uid).set(
      {
        uid,
        email,
        role,
        isActive: true,
        status: 'ACTIVE',
        updatedAt: now(),
        ...(created ? { createdAt: now() } : {}),
        pilotNote: 'EMULATOR_PILOT seed only. Not a production admin grant.',
      },
      { merge: true }
    );
    return { uid, email, role, created };
  }

  const ops = await ensureAdminUser('taxi-ops-pilot@elitego.test', 'PilotPass1!', 'OPERATIONS_ADMIN');
  const support = await ensureAdminUser('taxi-support-pilot@elitego.test', 'PilotPass1!', 'SUPPORT_AGENT');
  return {
    opsAdminUid: ops.uid,
    supportAgentUid: support.uid,
    ops,
    support,
    note: 'EMULATOR_PILOT admin seed. Sign in with PilotPass1! Password never used outside emulator.',
  };
}

export async function pilotApproveServices(db: TaxiDb, uid: string, body: Record<string, any> = {}) {
  if (!isEmulatorPilotRuntime()) {
    throw new TaxiError(403, 'PILOT_ONLY', 'Pilot service approval is available only in EMULATOR_PILOT / sandbox tests.');
  }
  const operator = await db.get(COL.operators, uid);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'No taxi application found for this account.');
  const requested = Array.isArray(body.services)
    ? body.services.map((s: unknown) => String(s).toUpperCase())
    : ['LOCAL', 'LONG_DISTANCE', 'SCHOOL', 'WORK'];
  const add = requested.filter((s: string) => TAXI_SERVICES.includes(s));
  if (!add.length) throw new TaxiError(400, 'MISSING_FIELD', 'Provide at least one of LOCAL, LONG_DISTANCE, SCHOOL, WORK.');
  const prior = Array.isArray(operator.servicesApproved) ? operator.servicesApproved : [];
  operator.servicesApproved = Array.from(new Set([...prior, ...add]));
  operator.pilotServicesNote =
    'EMULATOR_PILOT service merge only. Not municipal or association approval.';
  operator.updatedAt = now();
  await db.set(COL.operators, uid, operator);
  await audit(db, uid, 'PILOT_SERVICES_APPROVED', { servicesApproved: operator.servicesApproved });
  return {
    uid,
    accountStatus: operator.accountStatus,
    servicesApproved: operator.servicesApproved,
    note: operator.pilotServicesNote,
  };
}

export async function respondFleetInvitation(db: TaxiDb, driverUid: string, invitationId: string, accept: boolean) {
  const existing = await db.get(COL.invitations, invitationId);
  if (!existing) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
  if (existing.status === 'INVITED' && existing.expiresAt && existing.expiresAt < now()) {
    existing.status = 'EXPIRED';
    await db.set(COL.invitations, invitationId, existing);
    throw new TaxiError(410, 'INVITE_EXPIRED', 'This fleet invitation has expired.');
  }

  type RespondResult = {
    invitationId: string;
    fleetId: string;
    ownerUid: string;
    driverUid: string;
    status: string;
    respondedAt: number | null;
    expiresAt: number | null;
    replayed: boolean;
    accept: boolean;
    idempotent: boolean;
  };

  const result = await db.transact(async (tx): Promise<RespondResult> => {
    const invitation = await tx.get(COL.invitations, invitationId);
    if (!invitation) throw new TaxiError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');

    if (invitation.status === 'ACCEPTED' && invitation.driverUid === driverUid) {
      const driver = await tx.get(COL.operators, driverUid);
      if (accept) {
        if (driver && driver.sponsoredByFleetId !== invitation.ownerUid) {
          driver.sponsoredByFleetId = invitation.ownerUid;
          driver.fleetId = invitation.fleetId || invitation.ownerUid;
          driver.updatedAt = now();
          tx.set(COL.operators, driverUid, driver);
        }
        return {
          invitationId: invitation.invitationId,
          fleetId: invitation.fleetId,
          ownerUid: invitation.ownerUid,
          driverUid,
          status: invitation.status,
          respondedAt: invitation.respondedAt || null,
          expiresAt: invitation.expiresAt || null,
          replayed: true,
          accept: true,
          idempotent: true,
        };
      }
      throw new TaxiError(409, 'INVITE_CONSUMED', 'This invitation was already accepted and cannot be declined.');
    }

    if (invitation.status !== 'INVITED') {
      throw new TaxiError(409, 'INVITE_CONSUMED', 'This invitation has already been used, declined or expired.');
    }
    if (invitation.expiresAt && invitation.expiresAt < now()) {
      throw new TaxiError(410, 'INVITE_EXPIRED', 'This fleet invitation has expired.');
    }

    const fleet = await tx.get(COL.fleets, invitation.fleetId || invitation.ownerUid);
    if (!fleet || fleet.ownerUid !== invitation.ownerUid) {
      throw new TaxiError(404, 'FLEET_NOT_FOUND', 'The inviting fleet is no longer available.');
    }

    const driver = await tx.get(COL.operators, driverUid);
    if (!driver || (driver.accountKind !== 'INDEPENDENT_DRIVER' && driver.accountKind !== 'FLEET_DRIVER')) {
      throw new TaxiError(403, 'DRIVER_PROFILE_REQUIRED', 'Accept the invitation from a Taxi Driver account. A fleet owner cannot consent as the driver.');
    }
    if (invitation.driverUid && invitation.driverUid !== driverUid) {
      throw new TaxiError(403, 'NOT_YOUR_INVITE', 'This invitation belongs to another driver.');
    }
    const emailMatch =
      !!invitation.email &&
      !!driver.email &&
      String(invitation.email).toLowerCase() === String(driver.email).toLowerCase();
    const phoneMatch = !!invitation.phone && !!driver.phone && invitation.phone === driver.phone;
    if (!invitation.driverUid && !emailMatch && !phoneMatch) {
      throw new TaxiError(403, 'NOT_YOUR_INVITE', 'This invitation does not match your driver profile.');
    }
    if (accept && driver.sponsoredByFleetId && driver.sponsoredByFleetId !== invitation.ownerUid) {
      throw new TaxiError(409, 'OTHER_FLEET', 'This driver is already linked to another fleet. Clear that relationship before accepting a new invitation.');
    }

    invitation.status = accept ? 'ACCEPTED' : 'DECLINED';
    invitation.driverUid = driverUid;
    invitation.respondedAt = now();
    tx.set(COL.invitations, invitationId, invitation);

    if (accept) {
      driver.sponsoredByFleetId = invitation.ownerUid;
      driver.fleetId = invitation.fleetId || invitation.ownerUid;
      driver.fleetLinkedAt = now();
      driver.updatedAt = now();
      tx.set(COL.operators, driverUid, driver);
    }

    return {
      invitationId: invitation.invitationId,
      fleetId: invitation.fleetId,
      ownerUid: invitation.ownerUid,
      driverUid,
      status: invitation.status,
      respondedAt: invitation.respondedAt || null,
      expiresAt: invitation.expiresAt || null,
      replayed: false,
      accept,
      idempotent: false,
    };
  });

  if (result.accept && !result.idempotent) {
    await audit(db, driverUid, 'FLEET_INVITE_ACCEPTED', {
      invitationId,
      fleetId: result.fleetId,
      ownerUid: result.ownerUid,
    });
    await notify(
      db,
      result.ownerUid,
      'FLEET_INVITE_ACCEPTED',
      'Driver accepted invitation',
      'A taxi driver accepted your fleet invitation. Acceptance does not approve documents or certify a vehicle.'
    );
  } else if (!result.accept) {
    await audit(db, driverUid, 'FLEET_INVITE_DECLINED', { invitationId, fleetId: result.fleetId });
  }

  return {
    invitationId: result.invitationId,
    fleetId: result.fleetId,
    ownerUid: result.ownerUid,
    driverUid: result.driverUid,
    status: result.status,
    respondedAt: result.respondedAt,
    expiresAt: result.expiresAt,
    replayed: result.replayed,
    relationship: result.accept
      ? {
          sponsoredByFleetId: result.ownerUid,
          fleetId: result.fleetId,
          driverUid: result.driverUid,
          note: 'Fleet link recorded. Association membership, vehicle assignment and operating eligibility remain separate.',
        }
      : null,
  };
}

export interface ConsentCaller {
  email?: string | null;
  emailVerified?: boolean;
}

/**
 * Only the invited driver may consent: the uid linked at activation, or — when no uid
 * is linked yet — a caller whose verified sign-in email matches the application.
 * A repeat by the same driver is idempotent; anyone else is refused and audited.
 */
export async function consentFleetDriver(
  db: TaxiDb,
  driverUid: string,
  applicationId: string,
  body: Record<string, any>,
  caller: ConsentCaller = {}
) {
  const application = await db.get(COL.sponsoredDrivers, applicationId);
  if (!application) throw new TaxiError(404, 'APPLICATION_NOT_FOUND', 'Driver application not found.');
  if (driverUid === application.ownerUid) {
    throw new TaxiError(403, 'OWNER_CANNOT_CONSENT', 'The fleet owner cannot consent to or approve the driver identity.');
  }
  const deny = async (reason: string) => {
    await audit(db, driverUid, 'FLEET_CONSENT_DENIED', { applicationId, reason });
    return new TaxiError(403, 'NOT_INVITED_DRIVER', 'Only the invited driver can consent to this fleet application.');
  };
  if (application.consent?.driverConsent === true) {
    if (application.consent.driverUid === driverUid) {
      const operator = await db.get(COL.operators, driverUid);
      return {
        application: publicDriverApplication(application),
        operator: operator ? publicOperator(operator) : null,
        replayed: true,
      };
    }
    throw await deny('CONSENT_ALREADY_RECORDED');
  }
  if (application.linkedDriverUid) {
    if (application.linkedDriverUid !== driverUid) throw await deny('LINKED_TO_OTHER_UID');
  } else {
    const email = String(caller.email || '').trim().toLowerCase();
    if (caller.emailVerified !== true || !email || email !== String(application.email || '').toLowerCase()) {
      throw await deny('EMAIL_NOT_VERIFIED_OR_MISMATCH');
    }
  }
  if (application.applicationStatus !== 'AWAITING_DRIVER_CONSENT') {
    throw new TaxiError(409, 'CONSENT_NOT_OPEN', 'This application is not waiting for driver consent.');
  }
  if (body.declarationAccepted !== true) throw new TaxiError(400, 'CONSENT_REQUIRED', 'The driver must accept the declaration.');
  const existing = await db.get(COL.operators, driverUid);
  if (existing?.accountKind === 'FLEET_OWNER') {
    throw new TaxiError(409, 'ROLE_CONFLICT', 'This sign-in is a Fleet Owner. The driver needs a separate Taxi Driver account.');
  }
  if ((existing?.accountKind === 'INDEPENDENT_DRIVER' || existing?.accountKind === 'FLEET_DRIVER') && existing.sponsoredByFleetId && existing.sponsoredByFleetId !== application.ownerUid) {
    throw new TaxiError(403, 'OTHER_FLEET', 'This driver is already linked to another fleet.');
  }
  application.consent = { ownerConfirmed: true, driverConsent: true, driverConsentAt: now(), driverUid };
  application.applicationStatus = 'SUBMITTED';
  application.accountState = 'UNDER_REVIEW';
  application.verificationStatus = 'UNDER_REVIEW';
  application.linkedDriverUid = driverUid;
  application.updatedAt = now();
  await db.set(COL.sponsoredDrivers, applicationId, application);
  const operator = {
    ...(existing || {}),
    operatorId: driverUid,
    uid: driverUid,
    accountKind: 'FLEET_DRIVER',
    fullName: application.fullName,
    phone: application.phone,
    email: application.email,
    identityDocumentType: existing?.identityRef ? existing.identityDocumentType : application.identityDocumentType || 'SA_ID',
    saIdNumber: maskedTaxiNumber(existing?.identityRef ? existing.saIdNumber : application.saIdNumber),
    passportNumber: maskedTaxiNumber(existing?.identityRef ? existing.passportNumber : application.passportNumber),
    passportIssueCountry: existing?.identityRef ? existing.passportIssueCountry || '' : application.passportIssueCountry || '',
    nationality: existing?.identityRef ? existing.nationality || '' : application.nationality || '',
    passportExpiry: existing?.identityRef ? existing.passportExpiry || '' : application.passportExpiry || '',
    identityRef: existing?.identityRef || application.identityRef || null,
    residentialAddress: application.residentialAddress,
    emergencyContact: application.emergencyContact,
    licenceNumber: application.licenceNumber,
    licenceCode: application.licenceCode,
    licenceExpiry: application.licenceExpiry,
    prdpNumber: application.prdpNumber,
    prdpCategory: application.prdpCategory,
    prdpExpiry: application.prdpExpiry,
    servicesRequestedList: application.servicesRequestedList,
    servicesApproved: existing?.servicesApproved || [],
    documents: application.documents,
    documentNote: 'Fleet registration does not verify these documents.',
    sponsoredByFleetId: application.ownerUid,
    fleetDriverApplicationId: applicationId,
    applicationReference: existing?.applicationReference || applicationId,
    accountStatus: existing?.accountStatus === 'ACTIVE' ? 'ACTIVE' : 'UNDER_REVIEW',
    applicationStatus: existing?.applicationStatus === 'APPROVED' ? 'APPROVED' : 'SUBMITTED',
    activationBlockedReason: 'Driver consent recorded. Identity, licence and PrDP still need authorised review. The fleet owner cannot approve this.',
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };
  await db.set(COL.operators, driverUid, operator);
  await audit(db, driverUid, 'FLEET_DRIVER_CONSENT', { applicationId, fleetId: application.fleetId });
  return { application: publicDriverApplication(application), operator: publicOperator(operator) };
}

export async function submitVehicleDocuments(db: TaxiDb, uid: string, vehicleId: string, body: Record<string, any>) {
  const vehicle = await db.get(COL.vehicles, vehicleId);
  if (!vehicle || vehicle.ownerUid !== uid) throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'You can only update documents for your own vehicle.');
  const key = String(body.clientRequestId || `${vehicleId}:documents`).slice(0, 80);
  if (vehicle.documentRequestId === key) return { ...vehicle, replayed: true };
  const allowedKinds = ['licenceDisc', 'roadworthy', 'ownership', 'operatingAuthority'] as const;
  const pathsIn = body.documentStoragePaths && typeof body.documentStoragePaths === 'object' ? body.documentStoragePaths : {};
  const priorPaths = vehicle.documentStoragePaths && typeof vehicle.documentStoragePaths === 'object' ? vehicle.documentStoragePaths : {};
  const nextPaths: Record<string, string> = { ...priorPaths };
  for (const kind of allowedKinds) {
    const p = String(pathsIn[kind] || '').trim();
    if (!p) continue;
    const expectedPrefix = `fleet_vehicles/${uid}/${vehicleId}/`;
    if (!p.startsWith(expectedPrefix)) {
      throw new TaxiError(400, 'BAD_STORAGE_PATH', `Document path for ${kind} must be under ${expectedPrefix}`);
    }
    if (isPostgresBackend()) {
      const { privateFileMeta } = await import('../db/privateFiles');
      if (!(await privateFileMeta(p))) throw new TaxiError(400, 'DOCUMENT_OBJECT_MISSING', `The ${kind} document did not reach Elite Go. Upload it again.`);
    }
    nextPaths[kind] = p.slice(0, 240);
  }
  const submitted = (kind: (typeof allowedKinds)[number]) =>
    (nextPaths[kind] || (!isPostgresBackend() && body[kind]) ? 'SUBMITTED' : vehicle.documents?.[kind] || 'NOT_STARTED');
  vehicle.documents = {
    licenceDisc: submitted('licenceDisc'),
    roadworthy: submitted('roadworthy'),
    ownership: submitted('ownership'),
    operatingAuthority: submitted('operatingAuthority'),
  };
  vehicle.documentStoragePaths = nextPaths;
  vehicle.documentRequestId = key;
  // Uploading documents never grants Fresh Certification.
  vehicle.freshCertified = vehicle.operatingStatus === 'FRESH_CERTIFIED' ? vehicle.freshCertified === true : false;
  if (!['FRESH_CERTIFIED', 'MANUAL_REVIEW_REQUIRED', 'REJECTED_ELIGIBILITY'].includes(vehicle.operatingStatus)) vehicle.operatingStatus = 'INSPECTION_REQUIRED';
  vehicle.updatedAt = now();
  await db.set(COL.vehicles, vehicleId, vehicle);
  await audit(db, uid, 'VEHICLE_DOCUMENTS_SUBMITTED', { vehicleId, uploadedKinds: Object.keys(nextPaths) });
  return {
    ...vehicle,
    replayed: false,
    note: 'Documents submitted. This is not a Fresh Taxi certificate.',
  };
}

const SAFE_STORAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._\- ]{0,119}$/;
const ALLOWED_OPERATOR_DOC_EXT = /\.(jpe?g|png|webp|pdf)$/i;

export async function submitOperatorDocuments(
  db: TaxiDb,
  uid: string,
  body: Record<string, any>,
  opts?: { verifyUploadedObject?: (storagePath: string) => Promise<{ contentType: string; sizeBytes: number }> }
) {
  const operator = await db.get(COL.operators, uid);
  if (!operator) throw new TaxiError(404, 'OPERATOR_NOT_FOUND', 'Operator application not found.');
  if (operator.accountStatus === 'SUSPENDED') throw new TaxiError(403, 'OPERATOR_SUSPENDED', 'This operator account is suspended. Contact Elite Go support.');
  const explicitKey = typeof body.clientRequestId === 'string' && body.clientRequestId.trim() ? body.clientRequestId.trim().slice(0, 80) : null;
  if (explicitKey && operator.documentRequestId === explicitKey) {
    return { ...publicOperator(operator), replayed: true };
  }
  const allowedKinds = ['identity', 'drivingLicence', 'prdp', 'operatingLicence', 'association', 'businessRegistration'] as const;
  const mandatoryKinds = new Set(['identity', 'drivingLicence', 'prdp', 'operatingLicence']);
  const pathsIn = body.documentStoragePaths && typeof body.documentStoragePaths === 'object' ? (body.documentStoragePaths as Record<string, unknown>) : {};
  const priorPaths: Record<string, string> = operator.documentStoragePaths && typeof operator.documentStoragePaths === 'object' ? { ...operator.documentStoragePaths } : {};
  const nextPaths: Record<string, string> = { ...priorPaths };
  const priorMeta: Record<string, any> = operator.documentMeta && typeof operator.documentMeta === 'object' ? { ...operator.documentMeta } : {};
  const nextMeta: Record<string, any> = { ...priorMeta };
  const history: Array<Record<string, any>> = Array.isArray(operator.documentHistory) ? [...operator.documentHistory] : [];
  const uploadedNow: string[] = [];
  const submittedAt = now();

  for (const key of Object.keys(pathsIn)) {
    if (!(allowedKinds as readonly string[]).includes(key)) {
      throw new TaxiError(400, 'UNKNOWN_DOCUMENT', `Unknown operator document category "${String(key).slice(0, 40)}".`);
    }
  }

  for (const kind of allowedKinds) {
    if (kind === 'businessRegistration' && operator.accountKind !== 'FLEET_OWNER') continue;
    const raw = pathsIn[kind];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const p = String(raw).trim();
    if (p.includes('\\') || p.includes('%') || p.includes('..') || /^[a-z]+:\/\//i.test(p)) {
      throw new TaxiError(400, 'BAD_STORAGE_PATH', `Document path for ${kind} contains invalid characters.`);
    }
    const parts = p.split('/');
    const validFolder = parts[0] === 'taxi_documents' || parts[0] === 'driver_documents';
    if (parts.length !== 3 || !validFolder || parts[1] !== uid || !SAFE_STORAGE_FILE.test(parts[2]) || !ALLOWED_OPERATOR_DOC_EXT.test(parts[2])) {
      throw new TaxiError(
        400,
        'BAD_STORAGE_PATH',
        `Document path for ${kind} must be an image or PDF under taxi_documents/${uid}/ or driver_documents/${uid}/.`
      );
    }
    const cleanPath = p.slice(0, 240);
    let verifiedMeta: { contentType: string; sizeBytes: number } | null = null;
    if (opts?.verifyUploadedObject) {
      try {
        verifiedMeta = await opts.verifyUploadedObject(cleanPath);
      } catch (err: any) {
        const status = typeof err?.status === 'number' ? err.status : 400;
        const code = typeof err?.code === 'string' ? err.code : 'DOCUMENT_VERIFICATION_FAILED';
        throw new TaxiError(status, code, err?.message || `Uploaded file for ${kind} could not be verified in private storage.`);
      }
    }
    const hadPrior = Boolean(priorPaths[kind]);
    nextPaths[kind] = cleanPath;
    nextMeta[kind] = {
      storagePath: nextPaths[kind],
      uploadedAt: submittedAt,
      replacementCount: Number(priorMeta[kind]?.replacementCount || 0) + (hadPrior ? 1 : 0),
      ...(verifiedMeta ? { contentType: verifiedMeta.contentType, sizeBytes: verifiedMeta.sizeBytes, storageVerified: true } : {}),
    };
    history.push({
      action: hadPrior ? 'REPLACED' : 'UPLOADED',
      kind,
      at: submittedAt,
      actorUid: uid,
      ...(verifiedMeta ? { contentType: verifiedMeta.contentType, sizeBytes: verifiedMeta.sizeBytes } : {}),
    });
    uploadedNow.push(kind);
  }

  if (uploadedNow.length === 0) {
    throw new TaxiError(400, 'NO_DOCUMENTS_SUPPLIED', 'Upload at least one valid operator document file.');
  }

  // Optional expiry updates supplied during renewal/resubmission (validated ISO YYYY-MM-DD).
  const expiryUpdates: Array<['licenceExpiry' | 'prdpExpiry' | 'passportExpiry', string]> = [
    ['licenceExpiry', 'driving licence expiry'],
    ['prdpExpiry', 'PrDP expiry'],
    ['passportExpiry', 'passport expiry'],
  ];
  for (const [field, label] of expiryUpdates) {
    if (body[field] !== undefined && String(body[field]).trim() !== '') {
      const val = String(body[field]).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        throw new TaxiError(400, 'BAD_EXPIRY_DATE', `Provide ${label} in YYYY-MM-DD format.`);
      }
      operator[field] = val;
    }
  }

  // Only transition newly uploaded/replaced document categories to SUBMITTED; preserve unaffected VERIFIED documents.
  const currentDocs: Record<string, string> = { ...(operator.documents || {}) };
  const rejectionReasons: Record<string, string> = { ...(operator.documentRejectionReasons || {}) };
  let replacedMandatory = false;
  for (const kind of uploadedNow) {
    currentDocs[kind] = 'SUBMITTED';
    delete rejectionReasons[kind];
    if (mandatoryKinds.has(kind)) replacedMandatory = true;
  }

  operator.documents = currentDocs;
  operator.documentRejectionReasons = rejectionReasons;
  operator.documentStoragePaths = nextPaths;
  operator.documentMeta = nextMeta;
  operator.documentHistory = history.slice(-60);
  if (explicitKey) operator.documentRequestId = explicitKey;
  operator.documentNote = 'Document files uploaded and recorded in private storage vault. Uploading does not equal approval; admin review is required.';
  operator.accountStatus = 'UNDER_REVIEW';
  operator.applicationStatus = 'SUBMITTED';
  operator.activationBlockedReason = 'Submitted for review. Uploading or replacing documents does not approve your application.';

  // Replacement in progress on a mandatory document must immediately suspend online operation.
  if (replacedMandatory && operator.operationalStatus === 'ONLINE') {
    operator.operationalStatus = 'OFFLINE';
    operator.availabilityNote = 'Taken offline automatically while replacement compliance documents await review.';
    await audit(db, 'system', 'AUTO_OFFLINE_DOCUMENT_REPLACEMENT', { operatorUid: uid, uploadedKinds: uploadedNow });
  }

  operator.updatedAt = submittedAt;
  await db.set(COL.operators, uid, operator);
  await syncFleetReview(db, operator);
  await audit(db, uid, 'OPERATOR_DOCUMENTS_SUBMITTED', { uploadedKinds: uploadedNow });
  return {
    ...publicOperator(operator),
    replayed: false,
    uploadedKinds: uploadedNow,
    note: 'Documents uploaded to secure vault and queued for review. Uploading is not approval.',
  };
}

export async function saveChecklist(db: TaxiDb, uid: string, body: Record<string, any>) {
  const vehicleId = String(body.vehicleId || '');
  const vehicle = await db.get(COL.vehicles, vehicleId);
  const assignment = (await db.list(COL.assignments)).map((row) => row.data).find((row) => row.vehicleId === vehicleId && row.driverUid === uid && row.status === 'ACTIVE');
  if (!vehicle || (vehicle.ownerUid !== uid && !assignment)) throw new TaxiError(403, 'NOT_YOUR_VEHICLE', 'This checklist is only for your vehicle.');
  const day = new Date().toISOString().slice(0, 10);
  const checklistId = `${vehicleId}_${uid}_${day}`;
  const items = ['exterior', 'interior', 'seatbelts', 'doors', 'tyres', 'lights', 'safetyKit'];
  const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
  const record = {
    maintenanceId: checklistId,
    kind: 'DAILY_CHECKLIST',
    vehicleId,
    createdBy: uid,
    answers,
    complete: items.every((item) => answers[item] === true),
    createdAt: now(),
  };
  await db.set(COL.maintenance, checklistId, record);
  return record;
}

export async function driverPerformance(db: TaxiDb, uid: string) {
  const bookings = (await db.list(COL.bookings)).map((row) => row.data).filter((row) => row.operatorUid === uid);
  const reviews = (await db.list(COL.reviews)).map((row) => row.data).filter((row) => bookings.some((booking) => booking.bookingId === row.bookingId));
  const completed = bookings.filter((row) => row.status === 'COMPLETED').length;
  const scores = reviews.map((row) => Number(row.score || 0)).filter((score) => score > 0);
  return {
    completedTrips: completed,
    openBookings: bookings.filter((row) => !['COMPLETED', 'CANCELLED', 'DECLINED', 'EXPIRED'].includes(row.status)).length,
    reviewCount: reviews.length,
    averageScore: scores.length ? Math.round((scores.reduce((sum, score) => sum + score, 0) / scores.length) * 10) / 10 : null,
    note: 'Scores come from completed journeys only. There is no estimated rating.',
  };
}

export async function fleetOperations(db: TaxiDb, uid: string) {
  const desk = await fleetDashboard(db, uid);
  const vehicleIds = new Set((desk.vehicles as Array<Record<string, any>>).map((row) => row.vehicleId));
  const departures = (await db.list(COL.departures)).map((row) => row.data).filter((row) => row.operatorUid === uid || vehicleIds.has(row.vehicleId));
  const bookings = (await db.list(COL.bookings)).map((row) => row.data).filter((row) => row.operatorUid === uid || vehicleIds.has(row.vehicleId));
  return {
    departures: departures.map((row) => ({
      departureId: row.departureId,
      origin: row.origin,
      destination: row.destination,
      travelDate: row.travelDate,
      departureTime: row.departureTime,
      status: row.status,
      vehicleId: row.vehicleId,
    })),
    bookings: bookings.map((row) => ({
      bookingId: row.bookingId,
      reference: row.reference,
      status: row.status,
      origin: row.origin || row.pickup,
      destination: row.destination,
      cashLabel: cashLabel(row.cashStatus),
    })),
    routes: await listRoutes(db),
    ranks: await listRanks(db),
  };
}

export async function duplicateVehiclePlan(db: TaxiDb, uid: string) {
  const rows = (await db.list(COL.vehicles)).map((row) => row.data).filter((row) => row.ownerUid === uid);
  const groups = new Map<string, Array<Record<string, any>>>();
  for (const row of rows) {
    const key = registrationKey(row.registration);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  const duplicates = [];
  for (const [registration, group] of groups) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    duplicates.push({
      registration,
      keepVehicleId: ordered[0].vehicleId,
      others: ordered.slice(1).map((row) => ({
        vehicleId: row.vehicleId,
        operatingStatus: row.operatingStatus,
        createdAt: row.createdAt,
        action: 'HOLD_ONLY_IF_NO_LINKS',
      })),
    });
  }
  return { duplicates, note: 'Nothing is deleted. A later correction can hold an unlinked duplicate.' };
}

export async function holdUnlinkedDuplicates(db: TaxiDb, uid: string) {
  const plan = await duplicateVehiclePlan(db, uid);
  const held: string[] = [];
  const blocked: string[] = [];
  for (const group of plan.duplicates) {
    for (const other of group.others) {
      const vehicle = await db.get(COL.vehicles, other.vehicleId);
      if (!vehicle || vehicle.ownerUid !== uid) continue;
      const linked = (await db.list(COL.assignments)).some((row) => row.data.vehicleId === vehicle.vehicleId && row.data.status === 'ACTIVE');
      const inspected = Boolean(vehicle.latestInspectionId);
      if (linked || inspected || vehicle.operatingStatus === 'FRESH_CERTIFIED') {
        blocked.push(vehicle.vehicleId);
        continue;
      }
      vehicle.operatingStatus = 'DUPLICATE_HELD';
      vehicle.duplicateOf = group.keepVehicleId;
      vehicle.heldAt = now();
      await db.set(COL.vehicles, vehicle.vehicleId, vehicle);
      held.push(vehicle.vehicleId);
    }
  }
  await audit(db, uid, 'DUPLICATE_VEHICLES_HELD', { held, blocked });
  return { held, blocked, note: 'Unlinked duplicates were held. Linked or inspected records were left unchanged.' };
}

async function syncDriverCoverage(db: TaxiDb, driverUid: string) {
  const assignment = (await db.list(COL.assignments)).map((row) => row.data).find((row) => row.driverUid === driverUid && row.status === 'ACTIVE');
  if (!assignment) return null;
  const fleetBilling = (await billingFor(db, assignment.ownerUid)).find((row) => row.kind === 'FLEET_VEHICLE');
  const fleetActive = fleetBilling?.status === 'ACTIVE' || fleetBilling?.status === 'SANDBOX_RECORDED';
  const existing = (await db.list(COL.subscriptions)).map((row) => row.data).find((row) => row.uid === driverUid && row.coverage === 'COVERED_BY_FLEET');
  const independent = (await db.list(COL.subscriptions)).map((row) => row.data).find((row) => row.uid === driverUid && row.kind === 'INDEPENDENT' && row.coverage !== 'COVERED_BY_FLEET');
  if (independent && !independent.paymentReference) {
    independent.coverage = 'SUPERSEDED_BY_FLEET';
    independent.amountCents = 0;
    independent.status = 'NOT_CHARGED';
    independent.paid = false;
    independent.updatedAt = now();
    await db.set(COL.subscriptions, independent.subscriptionId, independent);
  }
  const coverage = {
    ...(existing || {}),
    subscriptionId: existing?.subscriptionId || id('sub'),
    uid: driverUid,
    kind: 'INDEPENDENT',
    coverage: 'COVERED_BY_FLEET',
    fleetId: assignment.ownerUid,
    amountCents: 0,
    currency: 'ZAR',
    paid: false,
    paymentCollectedByApp: false,
    label: fleetBilling?.status === 'SANDBOX_RECORDED'
      ? 'Covered by the fleet sandbox reference. This is not a collected payment and there is no separate driver charge.'
      : fleetActive
      ? 'Covered by an active fleet membership. No separate driver charge.'
      : 'Assigned to a fleet. The fleet membership is not active, so this is not paid coverage.',
    status: fleetActive ? 'COVERED_BY_FLEET' : 'FLEET_AWAITING_PAYMENT',
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };
  await db.set(COL.subscriptions, coverage.subscriptionId, coverage);
  return coverage;
}

export async function updateFleetBusiness(db: TaxiDb, uid: string, body: Record<string, any>) {
  const fleet = await db.get(COL.fleets, uid);
  const owner = await db.get(COL.operators, uid);
  if (!fleet || fleet.ownerUid !== uid || owner?.accountKind !== 'FLEET_OWNER') {
    throw new TaxiError(403, 'NOT_A_FLEET', 'Only this fleet can update its business profile.');
  }
  if (body.businessAddress) fleet.businessAddress = clip(body.businessAddress, 200);
  if (body.operatingAddress) fleet.operatingAddress = clip(body.operatingAddress, 200);
  if (body.phone) fleet.phone = saMobile(body.phone);
  if (body.email) fleet.email = clip(body.email, 120);
  if (body.companyRegistration) fleet.companyRegistration = clip(body.companyRegistration, 40);
  if (body.businessName) fleet.businessName = clip(body.businessName, 160);
  fleet.documents = {
    ...(fleet.documents || {}),
    businessRegistration: fleet.companyRegistration ? 'SUBMITTED' : fleet.documents?.businessRegistration || 'NOT_STARTED',
    proofOfAddress: body.proofOfAddress === true ? 'SUBMITTED' : fleet.documents?.proofOfAddress || 'NOT_STARTED',
  };
  fleet.outstanding = [
    fleet.companyRegistration ? null : 'Company registration',
    fleet.businessAddress ? null : 'Business address',
    fleet.documents.proofOfAddress === 'SUBMITTED' ? null : 'Proof of business address',
  ].filter(Boolean);
  fleet.updatedAt = now();
  fleet.applicationStatus = owner.applicationStatus;
  fleet.accountStatus = owner.accountStatus;
  await db.set(COL.fleets, fleet.fleetId || uid, fleet);
  await audit(db, uid, 'FLEET_PROFILE_UPDATED', { fleetId: fleet.fleetId, outstanding: fleet.outstanding });
  return fleet;
}

export async function fleetDriverDetail(db: TaxiDb, ownerUid: string, applicationId: string) {
  await requireVerifiedFleet(db, ownerUid);
  const application = await db.get(COL.sponsoredDrivers, applicationId);
  if (!application || application.ownerUid !== ownerUid) {
    throw new TaxiError(404, 'APPLICATION_NOT_FOUND', 'That driver application is not in this fleet.');
  }
  const driver = application.linkedDriverUid ? await db.get(COL.operators, application.linkedDriverUid) : null;
  const assignment = driver
    ? (await db.list(COL.assignments)).map((row) => row.data).find((row) => row.driverUid === driver.uid && row.ownerUid === ownerUid && row.status === 'ACTIVE')
    : null;
  const vehicle = assignment ? await db.get(COL.vehicles, assignment.vehicleId) : null;
  const eligibility = driver ? await explainOnlineEligibility(db, driver.uid) : { allowed: false, reason: 'The driver has not consented yet.', code: 'AWAITING_CONSENT' };
  const history = (await db.list(COL.audit)).map((row) => row.data).filter((row) => row.details?.applicationId === applicationId || row.details?.driverUid === driver?.uid);
  return {
    application: publicDriverApplication(application),
    verification: {
      consent: application.consent,
      applicationStatus: application.applicationStatus,
      verificationStatus: application.verificationStatus,
      licence: application.documents?.drivingLicence || 'NOT_STARTED',
      prdp: application.documents?.prdp || 'NOT_STARTED',
      ownerCannotApprove: true,
    },
    assignment: assignment ? { status: assignment.status, vehicleId: assignment.vehicleId, registration: vehicle?.registration || '', freshCertified: vehicle?.freshCertified === true } : null,
    eligibility,
    history: history.slice(-20),
  };
}

export async function suspendAssignment(db: TaxiDb, ownerUid: string, vehicleId: string, driverUid: string) {
  const assignmentId = `${vehicleId}_${driverUid}`;
  const assignment = await db.get(COL.assignments, assignmentId);
  if (!assignment || assignment.ownerUid !== ownerUid) throw new TaxiError(404, 'ASSIGNMENT_NOT_FOUND', 'That assignment is not in this fleet.');
  if (assignment.status !== 'ACTIVE') throw new TaxiError(409, 'NOT_ACTIVE', 'Only an active assignment can be suspended.');
  assignment.status = 'SUSPENDED';
  assignment.suspendedAt = now();
  await db.set(COL.assignments, assignmentId, assignment);
  await audit(db, ownerUid, 'DRIVER_SUSPENDED', { vehicleId, driverUid });
  return assignment;
}

export async function fleetAudit(db: TaxiDb, uid: string) {
  const fleet = await db.get(COL.fleets, uid);
  if (!fleet || fleet.ownerUid !== uid) throw new TaxiError(404, 'NO_FLEET', 'This account does not have a fleet.');
  const rows = (await db.list(COL.audit)).map((row) => row.data).filter((row) => row.actorUid === uid || row.details?.fleetId === fleet.fleetId);
  return rows.slice(-40);
}

export { cashLabel, sosView };
