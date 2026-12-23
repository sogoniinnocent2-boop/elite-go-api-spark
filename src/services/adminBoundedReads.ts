/**
 * Pure helpers for Admin list/overview sample bounds.
 * Totals from a truncated sample must be labelled — never presented as global census.
 */

export const ADMIN_USERS_PAGE_MAX = 500;
export const ADMIN_TRIPS_SAMPLE_MAX = 1500;
export const ADMIN_LIVE_TRIPS_MAX = 400;
export const ADMIN_LIVE_DRIVERS_MAX = 500;
export const ADMIN_DIRECTORY_PAGE_MAX = 500;

export type AdminSampleMeta = {
  scope: 'BOUNDED_SAMPLE' | 'COMPLETE_WITHIN_BOUNDS';
  usersLimitPerRole: number;
  tripsLimit: number;
  usersTruncated: boolean;
  tripsTruncated: boolean;
  note: string;
};

export function clampAdminPageSize(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < 1) return fallback;
  return Math.min(i, max);
}

export function buildAdminSampleMeta(params: {
  usersTruncated: boolean;
  tripsTruncated: boolean;
  usersLimitPerRole?: number;
  tripsLimit?: number;
}): AdminSampleMeta {
  const usersLimitPerRole = params.usersLimitPerRole ?? ADMIN_USERS_PAGE_MAX;
  const tripsLimit = params.tripsLimit ?? ADMIN_TRIPS_SAMPLE_MAX;
  const truncated = params.usersTruncated || params.tripsTruncated;
  return {
    scope: truncated ? 'BOUNDED_SAMPLE' : 'COMPLETE_WITHIN_BOUNDS',
    usersLimitPerRole,
    tripsLimit,
    usersTruncated: params.usersTruncated,
    tripsTruncated: params.tripsTruncated,
    note: truncated
      ? 'Metrics are computed from a bounded server sample, not a full collection census. Truncated dimensions must not be treated as exact platform totals.'
      : 'Sample fit within configured bounds for this request.',
  };
}

export function mapOverviewUserDoc(id: string, data: Record<string, unknown>, nowFallback = Date.now()) {
  let createdAt = nowFallback;
  if (typeof data.createdAt === 'number') createdAt = data.createdAt;
  else if (data.createdAt && typeof data.createdAt === 'object' && 'seconds' in (data.createdAt as object)) {
    createdAt = Number((data.createdAt as { seconds: number }).seconds) * 1000;
  }

  let lastHeartbeat: number | undefined;
  if (typeof data.lastHeartbeat === 'number') lastHeartbeat = data.lastHeartbeat;
  else if (data.lastHeartbeat && typeof data.lastHeartbeat === 'object' && 'seconds' in (data.lastHeartbeat as object)) {
    lastHeartbeat = Number((data.lastHeartbeat as { seconds: number }).seconds) * 1000;
  }

  return {
    uid: id,
    fullName: typeof data.fullName === 'string' ? data.fullName : 'N/A',
    email: typeof data.email === 'string' ? data.email : 'N/A',
    role: typeof data.role === 'string' ? data.role : 'PASSENGER',
    verificationStatus: typeof data.verificationStatus === 'string' ? data.verificationStatus : undefined,
    isOnline: data.isOnline === true,
    lastHeartbeat,
    createdAt,
  };
}

export function mapOverviewTripDoc(id: string, data: Record<string, unknown>, nowFallback = Date.now()) {
  let createdAt = nowFallback;
  if (typeof data.createdAt === 'number') createdAt = data.createdAt;
  else if (data.createdAt && typeof data.createdAt === 'object' && 'seconds' in (data.createdAt as object)) {
    createdAt = Number((data.createdAt as { seconds: number }).seconds) * 1000;
  }

  const fareEstimateZar =
    typeof data.fareEstimate === 'number'
      ? data.fareEstimate
      : typeof data.fareEstimateCents === 'number'
        ? data.fareEstimateCents / 100
        : 0;

  const pickupMap = data.pickupLocation as { address?: string } | undefined;
  const destMap = data.destination as { address?: string } | undefined;

  return {
    id,
    status: typeof data.status === 'string' ? data.status : 'REQUESTED',
    passengerUid: typeof data.passengerUid === 'string' ? data.passengerUid : '',
    driverUid: typeof data.driverUid === 'string' ? data.driverUid : null,
    fareEstimateZar,
    createdAt,
    pickupAddress: pickupMap?.address || '',
    destinationAddress: destMap?.address || '',
  };
}
