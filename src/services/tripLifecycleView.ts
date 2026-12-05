export type LifecycleStage =
  | 'BOOKING_RECEIVED'
  | 'DRIVER_ASSIGNED'
  | 'WAITING_LIVE_DISPATCH'
  | 'DRIVER_EN_ROUTE'
  | 'DRIVER_ARRIVED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED';

export function deriveLifecycleStage(input: {
  status?: unknown;
  assignmentStatus?: unknown;
  driverUid?: unknown;
}): LifecycleStage {
  const status = String(input.status || '').toUpperCase();
  const assignment = String(input.assignmentStatus || '').toUpperCase();
  const hasDriver = !!input.driverUid;
  if (status === 'COMPLETED') return 'COMPLETED';
  if (status === 'CANCELLED') return 'CANCELLED';
  if (status === 'EXPIRED') return 'EXPIRED';
  if (status === 'IN_PROGRESS') return 'IN_PROGRESS';
  if (status === 'ARRIVED') return 'DRIVER_ARRIVED';
  if (status === 'ACCEPTED' || assignment === 'LIVE') return 'DRIVER_EN_ROUTE';
  if (hasDriver && (assignment === 'RESERVED' || assignment === 'CONFIRMED')) {
    return 'WAITING_LIVE_DISPATCH';
  }
  if (hasDriver) return 'DRIVER_ASSIGNED';
  return 'BOOKING_RECEIVED';
}

