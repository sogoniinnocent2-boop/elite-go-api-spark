/**
 * Admin read models for pending trip edits and fare proposals.
 * Authoritative Firestore fields only — never invent live counts.
 */
import { db } from '../config/firebase';
import { deriveLifecycleStage } from './tripLifecycleView';
import { resolveBookingProduct } from './bookingProductPolicy';
import { tripDisplayReference } from './tripReference';

export type BookingLifecycleRow = {
  tripId: string;
  bookingReference: string | null;
  bookingProduct: string;
  bookingType: string | null;
  rideProduct: string | null;
  status: string | null;
  lifecycleStage: string;
  passengerUid: string | null;
  driverUid: string | null;
  pickupAddress: string | null;
  destinationAddress: string | null;
  fareEstimate: number | null;
  originalFareZar: number | null;
  proposedFareZar: number | null;
  pendingEditStatus: string | null;
  pendingEditRequestedAt: number | null;
  pendingEditReason: string | null;
  pendingEditPatch: Record<string, unknown> | null;
  pendingEditResolvedAt: number | null;
  pendingEditResolvedBy: string | null;
  pendingEditResolutionNote: string | null;
  pendingFareProposalStatus: string | null;
  pendingFareProposalRequestedAt: number | null;
  pendingFareProposalExpiresAt: number | null;
  pendingFareProposalResolvedAt: number | null;
  pendingFareProposalResolvedBy: string | null;
  pendingFareProposalHistory: Array<Record<string, unknown>>;
  fareIncreaseHistory: Array<Record<string, unknown>>;
  lastFareIncrease: Record<string, unknown> | null;
  offerVersion: number | null;
  originalFareEstimate: number | null;
  scheduledFor: number | null;
  requestedAt: number | null;
  editRevisionHistory: Array<Record<string, unknown>>;
  updatedAt: number | null;
  createdAt: number | null;
};

function toRow(id: string, t: FirebaseFirestore.DocumentData): BookingLifecycleRow {
  const pendingEdit = t.pendingEdit && typeof t.pendingEdit === 'object' ? (t.pendingEdit as any) : null;
  const pendingFare =
    t.pendingFareProposal && typeof t.pendingFareProposal === 'object' ? (t.pendingFareProposal as any) : null;
  const bookingProduct = resolveBookingProduct({
    bookingType: t.bookingType,
    rideProduct: t.rideProduct,
    status: t.status,
    serviceLine: t.serviceLine,
    serviceType: t.serviceType,
  });
  const fareEstimate =
    typeof t.fareEstimate === 'number'
      ? t.fareEstimate
      : typeof t.shareFareEstimateZar === 'number'
        ? t.shareFareEstimateZar
        : null;
  return {
    tripId: id,
    bookingReference: tripDisplayReference(t.bookingReference, id),
    bookingProduct,
    bookingType: t.bookingType ?? null,
    rideProduct: t.rideProduct ?? null,
    status: t.status ?? null,
    lifecycleStage: deriveLifecycleStage({
      status: t.status,
      assignmentStatus: t.assignmentStatus,
      driverUid: t.driverUid,
    }),
    passengerUid: t.passengerUid ?? null,
    driverUid: t.driverUid ?? null,
    pickupAddress: t.pickupLocation?.address ?? null,
    destinationAddress: t.destination?.address ?? null,
    fareEstimate,
    originalFareZar:
      typeof pendingFare?.originalFareZar === 'number'
        ? pendingFare.originalFareZar
        : fareEstimate,
    proposedFareZar: typeof pendingFare?.proposedFareZar === 'number' ? pendingFare.proposedFareZar : null,
    pendingEditStatus: pendingEdit?.status ? String(pendingEdit.status) : null,
    pendingEditRequestedAt: typeof pendingEdit?.requestedAt === 'number' ? pendingEdit.requestedAt : null,
    pendingEditReason: pendingEdit?.reason ? String(pendingEdit.reason) : null,
    pendingEditPatch:
      pendingEdit?.patch && typeof pendingEdit.patch === 'object' ? (pendingEdit.patch as Record<string, unknown>) : null,
    pendingEditResolvedAt: typeof pendingEdit?.resolvedAt === 'number' ? pendingEdit.resolvedAt : null,
    pendingEditResolvedBy: pendingEdit?.resolvedBy ? String(pendingEdit.resolvedBy) : null,
    pendingEditResolutionNote: pendingEdit?.resolutionNote ? String(pendingEdit.resolutionNote) : null,
    pendingFareProposalStatus: pendingFare?.status ? String(pendingFare.status) : null,
    pendingFareProposalRequestedAt:
      typeof pendingFare?.requestedAt === 'number' ? pendingFare.requestedAt : null,
    pendingFareProposalExpiresAt: typeof pendingFare?.expiresAt === 'number' ? pendingFare.expiresAt : null,
    pendingFareProposalResolvedAt: typeof pendingFare?.resolvedAt === 'number' ? pendingFare.resolvedAt : null,
    pendingFareProposalResolvedBy: pendingFare?.resolvedBy ? String(pendingFare.resolvedBy) : null,
    pendingFareProposalHistory: Array.isArray(t.fareProposalHistory)
      ? (t.fareProposalHistory as Array<Record<string, unknown>>).slice(-12)
      : pendingFare
        ? [pendingFare as Record<string, unknown>]
        : [],
    fareIncreaseHistory: Array.isArray(t.fareIncreaseHistory)
      ? (t.fareIncreaseHistory as Array<Record<string, unknown>>).slice(-12)
      : [],
    lastFareIncrease:
      t.lastFareIncrease && typeof t.lastFareIncrease === 'object'
        ? (t.lastFareIncrease as Record<string, unknown>)
        : null,
    offerVersion: typeof t.offerVersion === 'number' ? t.offerVersion : null,
    originalFareEstimate:
      typeof t.originalFareEstimate === 'number' ? t.originalFareEstimate : null,
    scheduledFor: typeof t.scheduledFor === 'number' ? t.scheduledFor : null,
    requestedAt: typeof t.createdAt === 'number' ? t.createdAt : null,
    editRevisionHistory: Array.isArray(t.editRevisionHistory)
      ? (t.editRevisionHistory as Array<Record<string, unknown>>).slice(-12)
      : pendingEdit
        ? [pendingEdit as Record<string, unknown>]
        : [],
    updatedAt: typeof t.updatedAt === 'number' ? t.updatedAt : null,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : null,
  };
}

/**
 * Scans recent trips for pending edit / fare proposal queues.
 * Uses updatedAt ordering when available; falls back to unscoped recent docs.
 */
export async function adminBookingLifecycleQueues(limit = 200) {
  const fetchedAt = Date.now();
  const capped = Math.max(20, Math.min(400, Math.floor(limit)));
  let docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  try {
    const snap = await db.collection('trips').orderBy('updatedAt', 'desc').limit(capped).get();
    docs = snap.docs;
  } catch {
    const snap = await db.collection('trips').limit(capped).get();
    docs = snap.docs;
  }

  const now = Date.now();
  const rows = docs.map((d) => toRow(d.id, d.data())).map((r) => {
    // Surface expired fare proposals honestly when expiry has passed but status was left PENDING.
    if (
      r.pendingFareProposalStatus === 'PENDING' &&
      typeof r.pendingFareProposalExpiresAt === 'number' &&
      r.pendingFareProposalExpiresAt > 0 &&
      r.pendingFareProposalExpiresAt < now
    ) {
      return { ...r, pendingFareProposalStatus: 'EXPIRED' };
    }
    return r;
  });
  const pendingEdits = rows
    .filter((r) => r.pendingEditStatus === 'PENDING_DRIVER_APPROVAL')
    .sort((a, b) => (b.pendingEditRequestedAt || 0) - (a.pendingEditRequestedAt || 0));
  const editHistory = rows
    .filter((r) => !!r.pendingEditStatus || r.editRevisionHistory.length > 0)
    .sort((a, b) => (b.pendingEditRequestedAt || b.updatedAt || 0) - (a.pendingEditRequestedAt || a.updatedAt || 0));
  const pendingFareProposals = rows
    .filter((r) => {
      const s = String(r.pendingFareProposalStatus || '').toUpperCase();
      return s === 'PENDING' || s === 'APPLIED_TO_SEARCH_OFFER';
    })
    .sort((a, b) => (b.pendingFareProposalRequestedAt || 0) - (a.pendingFareProposalRequestedAt || 0));
  const fareProposalHistory = rows
    .filter((r) => !!r.pendingFareProposalStatus || r.pendingFareProposalHistory.length > 0)
    .sort(
      (a, b) =>
        (b.pendingFareProposalRequestedAt || b.updatedAt || 0) -
        (a.pendingFareProposalRequestedAt || a.updatedAt || 0)
    );
  const fareIncreases = rows
    .filter((r) => !!r.lastFareIncrease || r.fareIncreaseHistory.length > 0)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const searching = rows.filter((r) => String(r.status) === 'REQUESTED');
  const active = rows.filter((r) =>
    ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS', 'SCHEDULED'].includes(String(r.status))
  );
  const cancelled = rows.filter((r) => String(r.status) === 'CANCELLED');
  const completed = rows.filter((r) => String(r.status) === 'COMPLETED');

  return {
    fetchedAt,
    sampleSize: rows.length,
    freshnessNote:
      'Counts reflect the most recently updated trips in the sample window — not a fabricated live total of the entire platform.',
    counts: {
      sampleSize: rows.length,
      pendingEdits: pendingEdits.length,
      pendingFareProposals: pendingFareProposals.length,
      editHistory: editHistory.length,
      fareProposalHistory: fareProposalHistory.length,
      fareIncreases: fareIncreases.length,
      searching: searching.length,
      active: active.length,
      cancelled: cancelled.length,
      completed: completed.length,
    },
    pendingEdits: pendingEdits.slice(0, 80),
    pendingFareProposals: pendingFareProposals.slice(0, 80),
    editHistory: editHistory.slice(0, 80),
    fareProposalHistory: fareProposalHistory.slice(0, 80),
    fareIncreases: fareIncreases.slice(0, 80),
    searching: searching.slice(0, 40),
    active: active.slice(0, 40),
    note: 'Admin may investigate only. Approving passenger edits or fare changes for an assigned driver requires the assigned driver resolve path (or a separate audited admin correction process — not silent overwrite). Fare increases while searching are passenger-initiated and audited.',
  };
}
