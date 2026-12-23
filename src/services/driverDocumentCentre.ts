/**
 * Driver Document Centre: one consistent view of every mandatory document, derived from the SAME authoritative
 * eligibility calculation that gates going online, so the two can never disagree.
 *
 * Canonical statuses: NOT_UPLOADED, UNDER_REVIEW, ACTION_REQUIRED, REJECTED, APPROVED,
 * DUE_SOON (EXPIRING), RENEWAL_REQUIRED, EXPIRED, SUSPENDED_OR_REVOKED.
 * (DRAFT / UPLOADING / UPLOADED exist only on the device while a file is being prepared; the server never
 * reports them as approval.)
 * Uploaded is never approved, and an expired document is never shown as valid.
 */
import { db } from '../config/firebase';
import {
  DiscSnapshot,
  OnlineEligibility,
  OutstandingAction,
  StudioSlotSnapshot,
  checkEliteDriverOnlineEligibility,
  loadDriverDiscs,
} from './driverOnlineEligibility';

export type DocumentCentreStatus =
  | 'NOT_UPLOADED'
  | 'UNDER_REVIEW'
  | 'ACTION_REQUIRED'
  | 'REJECTED'
  | 'APPROVED'
  | 'DUE_SOON'
  | 'RENEWAL_REQUIRED'
  | 'EXPIRED'
  | 'SUSPENDED_OR_REVOKED';

export interface DocumentCentreRow {
  documentId: string;
  name: string;
  category: 'IDENTITY' | 'DRIVER' | 'VEHICLE';
  status: DocumentCentreStatus;
  /** Only APPROVED, DUE_SOON, or RENEWAL_REQUIRED (still in-date) count as valid. Everything else is not valid. */
  valid: boolean;
  expiryDate: string | null;
  daysToExpiry: number | null;
  reason: string | null;
  action: OutstandingAction | null;
  reasonCode: string | null;
}

const DAY = 86_400_000;
export const DUE_SOON_DAYS = 30;
/** Aligns with Renewal Centre DEFAULT_RENEWAL_REQUIRED_DAYS. */
export const RENEWAL_REQUIRED_DAYS = 7;

const DOCS: Array<{ id: string; name: string; category: DocumentCentreRow['category']; requirements: string[] }> = [
  { id: 'SELFIE', name: 'Selfie', category: 'IDENTITY', requirements: ['SELFIE'] },
  { id: 'IDENTITY_DOCUMENT', name: 'Identity document', category: 'IDENTITY', requirements: ['IDENTITY'] },
  { id: 'DRIVING_LICENCE', name: "Driver's licence", category: 'DRIVER', requirements: ['LICENCE'] },
  { id: 'PRDP', name: 'Professional driving permit (PrDP)', category: 'DRIVER', requirements: ['PRDP'] },
  { id: 'VEHICLE', name: 'Vehicle details and approval', category: 'VEHICLE', requirements: ['VEHICLE'] },
  { id: 'ELITE_SCAN', name: 'Elite Scan vehicle photographs', category: 'VEHICLE', requirements: ['ELITE_SCAN'] },
  { id: 'OPERATING_DISC', name: 'Operating Disc', category: 'VEHICLE', requirements: ['OPERATING_DISC'] },
];

function statusFromReason(state: string, code: string): DocumentCentreStatus {
  const s = state.toUpperCase();
  if (['SUSPENDED', 'REVOKED', 'BLOCKED', 'DISABLED', 'RESTRICTED'].includes(s)) return 'SUSPENDED_OR_REVOKED';
  if (s === 'REJECTED') return 'REJECTED';
  if (s === 'EXPIRED') return 'EXPIRED';
  if (s === 'CORRECTIONS_REQUESTED' || /CORRECTIONS/.test(code)) return 'ACTION_REQUIRED';
  if (s === 'MISSING' || s === 'INCOMPLETE_UPLOAD') return 'NOT_UPLOADED';
  return 'UNDER_REVIEW';
}

function msOf(date: string | null | undefined): number | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return Date.parse(`${date}T23:59:59+02:00`);
}

function expiryOf(id: string, user: Record<string, any>, discs: DiscSnapshot[], slots: StudioSlotSnapshot[]): string | null {
  const lic = user.licenceInfo ?? {};
  const iso = (ms: unknown) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString().slice(0, 10) : null);
  switch (id) {
    case 'DRIVING_LICENCE':
      return /^\d{4}-\d{2}-\d{2}$/.test(String(lic.expiryDate ?? '')) ? String(lic.expiryDate) : iso(slots.find((s) => s.slot === 'LICENCE')?.expiryAt);
    case 'PRDP':
      return /^\d{4}-\d{2}-\d{2}$/.test(String(lic.prdpExpiryDate ?? '')) ? String(lic.prdpExpiryDate) : null;
    case 'IDENTITY_DOCUMENT':
      return /^\d{4}-\d{2}-\d{2}$/.test(String(user.identityExpiryDate ?? '')) ? String(user.identityExpiryDate) : iso(slots.find((s) => s.slot === 'IDENTITY_DOCUMENT')?.expiryAt);
    case 'SELFIE':
      return iso(slots.find((s) => s.slot === 'SELFIE')?.expiryAt);
    case 'OPERATING_DISC': {
      const live = discs.filter((d) => d.status === 'ACTIVE').sort((a, b) => b.expiresAt - a.expiresAt)[0];
      return live ? iso(live.expiresAt) : null;
    }
    case 'ELITE_SCAN':
      return iso(user.eliteScanLedger?.renewalDueAtMs);
    default:
      return null;
  }
}

function inDateStatus(daysToExpiry: number | null): {
  status: DocumentCentreStatus;
  reason: string | null;
  action: OutstandingAction | null;
} {
  if (daysToExpiry == null || daysToExpiry > DUE_SOON_DAYS) {
    return { status: 'APPROVED', reason: null, action: null };
  }
  if (daysToExpiry <= RENEWAL_REQUIRED_DAYS) {
    return {
      status: 'RENEWAL_REQUIRED',
      reason: `Renewal required — expires in ${daysToExpiry} day${daysToExpiry === 1 ? '' : 's'}. Submit the renewed document now.`,
      action: 'RENEW',
    };
  }
  return {
    status: 'DUE_SOON',
    reason: `Expires in ${daysToExpiry} day${daysToExpiry === 1 ? '' : 's'}. Submit the renewed document before then.`,
    action: 'RENEW',
  };
}

/** Pure. */
export function buildDriverDocumentCentre(
  user: Record<string, any>,
  eligibility: OnlineEligibility,
  discs: DiscSnapshot[],
  slots: StudioSlotSnapshot[],
  nowMs = Date.now()
) {
  const rows: DocumentCentreRow[] = DOCS.map((d) => {
    const blocking = eligibility.outstanding?.find((o) => d.requirements.includes(o.requirement));
    const expiryDate = expiryOf(d.id, user, discs, slots);
    const expiryMs = msOf(expiryDate);
    const daysToExpiry = expiryMs == null ? null : Math.ceil((expiryMs - nowMs) / DAY);
    if (blocking) {
      const status = statusFromReason(blocking.status, blocking.code);
      return {
        documentId: d.id,
        name: d.name,
        category: d.category,
        status,
        valid: false,
        expiryDate,
        daysToExpiry,
        reason: blocking.message,
        action: blocking.action,
        reasonCode: blocking.code,
      };
    }
    const { status, reason, action } = inDateStatus(daysToExpiry);
    return {
      documentId: d.id,
      name: d.name,
      category: d.category,
      status,
      valid: true,
      expiryDate,
      daysToExpiry,
      reason,
      action,
      reasonCode: null,
    };
  });
  const accountLevel = (eligibility.outstanding ?? []).filter((o) => !DOCS.some((d) => d.requirements.includes(o.requirement)));
  return {
    status: eligibility.status,
    eligible: eligibility.eligible,
    documents: rows,
    otherRequirements: accountLevel,
    summary: {
      total: rows.length,
      valid: rows.filter((r) => r.valid).length,
      dueSoon: rows.filter((r) => r.status === 'DUE_SOON').length,
      renewalRequired: rows.filter((r) => r.status === 'RENEWAL_REQUIRED').length,
      needAttention: rows.filter((r) => !r.valid).length,
    },
    note: 'Uploaded is not approved. Only the server decides, and only an approved, in-date document counts. This view is a progress summary, never an approval.',
    checkedAt: nowMs,
  };
}

export async function getDriverDocumentCentre(driverUid: string, nowMs = Date.now()) {
  const user = (await db.collection('users').doc(driverUid).get()).data() ?? {};
  const [eligibility, discs, slots] = await Promise.all([
    checkEliteDriverOnlineEligibility(driverUid, user),
    loadDriverDiscs(driverUid),
    (await import('./driverOnlineEligibility')).loadMandatoryDocumentSlots(driverUid),
  ]);
  return buildDriverDocumentCentre(user, eligibility, discs, slots, nowMs);
}
