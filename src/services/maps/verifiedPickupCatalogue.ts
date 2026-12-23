/**
 * Elite Go verified pickup-point catalogue.
 *
 * Passenger-facing verified entrances may only come from VERIFIED + active records.
 * The curated mall list remains UNVERIFIED and is never auto-promoted.
 * User submissions enter PENDING_REVIEW and cannot approve themselves.
 */

import { db } from '../../config/firebase';
import { SA_MALL_ENTRANCES } from './placesCategories';

export const PICKUP_VERIFICATION_STATUSES = [
  'UNVERIFIED',
  'PENDING_REVIEW',
  'VERIFIED',
  'REJECTED',
  'OUTDATED',
  'DISABLED',
] as const;

export type PickupVerificationStatus = (typeof PICKUP_VERIFICATION_STATUSES)[number];

export const PICKUP_LOCATION_TYPES = [
  'SHOPPING_MALL',
  'HOSPITAL',
  'CLINIC',
  'SCHOOL',
  'UNIVERSITY',
  'AIRPORT',
  'TAXI_RANK',
  'BUS_STATION',
  'TRAIN_STATION',
  'HOTEL',
  'RESIDENTIAL_ESTATE',
  'APARTMENT_COMPLEX',
  'BUSINESS_PARK',
  'OFFICE_BUILDING',
  'STADIUM',
  'PUBLIC_LANDMARK',
] as const;

export type PickupLocationType = (typeof PICKUP_LOCATION_TYPES)[number];

export type PickupPointRecord = {
  id: string;
  locationName: string;
  locationType: PickupLocationType;
  fullAddress: string | null;
  latitude: number;
  longitude: number;
  entranceName: string;
  entranceType: string | null;
  vehicleAccessible: boolean | null;
  pickupZoneType: string | null;
  accessStatus: 'PUBLIC' | 'RESTRICTED' | 'UNKNOWN';
  accessibilityDetails: string | null;
  source: string;
  verificationStatus: PickupVerificationStatus;
  verificationDate: string | null;
  lastReviewDate: string | null;
  evidenceReference: string | null;
  reviewerUid: string | null;
  submittedByUid: string | null;
  changeHistory: Array<{ at: string; actorUid: string; action: string }>;
  active: boolean;
  internalReviewNotes?: string | null;
};

export class PickupCatalogueError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function isPassengerVisibleVerified(record: PickupPointRecord): boolean {
  return record.verificationStatus === 'VERIFIED' && record.active === true;
}

export function canReviewerApprove(submitterUid: string | null, reviewerUid: string): boolean {
  if (!reviewerUid.trim()) return false;
  if (!submitterUid) return true;
  return submitterUid !== reviewerUid;
}

export function listedMallCatalogueAsUnverified(): PickupPointRecord[] {
  return SA_MALL_ENTRANCES.map((row) => ({
    id: `catalogue:${row.id}`,
    locationName: row.mallName,
    locationType: 'SHOPPING_MALL',
    fullAddress: row.city || null,
    latitude: row.latitude,
    longitude: row.longitude,
    entranceName: row.gateName,
    entranceType: row.zoneType,
    vehicleAccessible: null,
    pickupZoneType: row.zoneType,
    accessStatus: 'UNKNOWN',
    accessibilityDetails: null,
    source: 'CURATED_CATALOGUE_UNVERIFIED',
    verificationStatus: 'UNVERIFIED',
    verificationDate: null,
    lastReviewDate: null,
    evidenceReference: null,
    reviewerUid: null,
    submittedByUid: null,
    changeHistory: [],
    active: true,
  }));
}

export function toPassengerPickupPoint(record: PickupPointRecord) {
  if (!isPassengerVisibleVerified(record)) return null;
  return {
    id: record.id,
    locationName: record.locationName,
    locationType: record.locationType,
    fullAddress: record.fullAddress,
    latitude: record.latitude,
    longitude: record.longitude,
    entranceName: record.entranceName,
    entranceType: record.entranceType,
    vehicleAccessible: record.vehicleAccessible,
    pickupZoneType: record.pickupZoneType,
    accessStatus: record.accessStatus,
    accessibilityDetails: record.accessibilityDetails,
    verificationStatus: 'VERIFIED' as const,
    verified: true,
  };
}

export function assertCanMarkVerified(record: PickupPointRecord, reviewerUid: string, evidenceReference: string) {
  if (!canReviewerApprove(record.submittedByUid, reviewerUid)) {
    throw new PickupCatalogueError(403, 'SELF_APPROVAL_FORBIDDEN', 'A reviewer cannot approve their own submission.');
  }
  if (!String(evidenceReference || '').trim()) {
    throw new PickupCatalogueError(400, 'EVIDENCE_REQUIRED', 'Verification requires an evidence reference.');
  }
  if (record.verificationStatus === 'DISABLED') {
    throw new PickupCatalogueError(409, 'RECORD_DISABLED', 'Disabled pickup points cannot be verified.');
  }
}

type Store = {
  list: () => Promise<PickupPointRecord[]>;
  get: (id: string) => Promise<PickupPointRecord | null>;
  save: (record: PickupPointRecord) => Promise<void>;
};

const memory = new Map<string, PickupPointRecord>();

const memoryStore: Store = {
  async list() {
    return [...memory.values()];
  },
  async get(id) {
    return memory.get(id) || null;
  },
  async save(record) {
    memory.set(record.id, record);
  },
};

const COLLECTION = 'verifiedPickupPoints';

const firestoreStore: Store = {
  async list() {
    try {
      const snap = await db.collection(COLLECTION).limit(500).get();
      return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Omit<PickupPointRecord, 'id'>) }));
    } catch {
      return [];
    }
  },
  async get(id) {
    try {
      const doc = await db.collection(COLLECTION).doc(id).get();
      if (!doc.exists) return null;
      return { id: doc.id, ...(doc.data() as Omit<PickupPointRecord, 'id'>) };
    } catch {
      return null;
    }
  },
  async save(record) {
    const { id, ...data } = record;
    await db.collection(COLLECTION).doc(id).set(data, { merge: false });
  },
};

let storeOverride: Store | null = null;

export function setPickupCatalogueStoreForTests(store: Store | null) {
  storeOverride = store;
  if (!store) memory.clear();
}

function store(): Store {
  if (storeOverride) return storeOverride;
  if (process.env.NODE_ENV === 'test') return memoryStore;
  return firestoreStore;
}

export async function listAdminPickupPoints(query?: { name?: string; city?: string; status?: string }) {
  const listed = listedMallCatalogueAsUnverified();
  const stored = await store().list();
  const all = [...listed, ...stored];
  const name = String(query?.name || '').trim().toLowerCase();
  const city = String(query?.city || '').trim().toLowerCase();
  const status = String(query?.status || '').trim().toUpperCase();
  return all.filter((row) => {
    if (name && !`${row.locationName} ${row.entranceName}`.toLowerCase().includes(name)) return false;
    if (city && !String(row.fullAddress || '').toLowerCase().includes(city)) return false;
    if (status && row.verificationStatus !== status) return false;
    return true;
  });
}

export async function listPassengerVerifiedPickupPoints() {
  const stored = await store().list();
  return stored.map(toPassengerPickupPoint).filter((row): row is NonNullable<typeof row> => row != null);
}

export async function submitPickupPointProposal(input: {
  submitterUid: string;
  locationName: string;
  locationType: string;
  entranceName: string;
  latitude: number;
  longitude: number;
  fullAddress?: string;
}) {
  const locationName = String(input.locationName || '').trim();
  const entranceName = String(input.entranceName || '').trim();
  if (locationName.length < 3 || entranceName.length < 2) {
    throw new PickupCatalogueError(400, 'INVALID_PROPOSAL', 'Location name and entrance name are required.');
  }
  if (!Number.isFinite(input.latitude) || !Number.isFinite(input.longitude)) {
    throw new PickupCatalogueError(400, 'BAD_COORDINATES', 'Valid coordinates are required.');
  }
  const locationType = PICKUP_LOCATION_TYPES.includes(input.locationType as PickupLocationType)
    ? (input.locationType as PickupLocationType)
    : 'PUBLIC_LANDMARK';
  const now = new Date().toISOString();
  const record: PickupPointRecord = {
    id: `proposal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    locationName,
    locationType,
    fullAddress: input.fullAddress?.trim() || null,
    latitude: input.latitude,
    longitude: input.longitude,
    entranceName,
    entranceType: null,
    vehicleAccessible: null,
    pickupZoneType: null,
    accessStatus: 'UNKNOWN',
    accessibilityDetails: null,
    source: 'USER_OR_STAFF_SUBMISSION',
    verificationStatus: 'PENDING_REVIEW',
    verificationDate: null,
    lastReviewDate: null,
    evidenceReference: null,
    reviewerUid: null,
    submittedByUid: input.submitterUid,
    changeHistory: [{ at: now, actorUid: input.submitterUid, action: 'SUBMITTED' }],
    active: true,
  };
  await store().save(record);
  return record;
}

export async function decidePickupPoint(input: {
  id: string;
  reviewerUid: string;
  decision: 'VERIFIED' | 'REJECTED' | 'OUTDATED' | 'DISABLED';
  evidenceReference?: string;
  internalReviewNotes?: string;
}) {
  if (input.id.startsWith('catalogue:')) {
    throw new PickupCatalogueError(
      409,
      'CATALOGUE_LOCKED',
      'The curated mall catalogue stays UNVERIFIED until a surveyed record replaces it.',
    );
  }
  const current = await store().get(input.id);
  if (!current) throw new PickupCatalogueError(404, 'NOT_FOUND', 'Pickup point not found.');
  if (input.decision === 'VERIFIED') {
    assertCanMarkVerified(current, input.reviewerUid, String(input.evidenceReference || ''));
  } else if (!canReviewerApprove(current.submittedByUid, input.reviewerUid)) {
    throw new PickupCatalogueError(403, 'SELF_APPROVAL_FORBIDDEN', 'A reviewer cannot decide their own submission.');
  }
  const now = new Date().toISOString();
  const next: PickupPointRecord = {
    ...current,
    verificationStatus: input.decision,
    verificationDate: input.decision === 'VERIFIED' ? now : current.verificationDate,
    lastReviewDate: now,
    evidenceReference: input.evidenceReference?.trim() || current.evidenceReference,
    reviewerUid: input.reviewerUid,
    internalReviewNotes: input.internalReviewNotes?.trim() || current.internalReviewNotes || null,
    active: input.decision !== 'DISABLED' && input.decision !== 'OUTDATED',
    changeHistory: [
      ...current.changeHistory,
      { at: now, actorUid: input.reviewerUid, action: input.decision },
    ],
  };
  await store().save(next);
  return next;
}
