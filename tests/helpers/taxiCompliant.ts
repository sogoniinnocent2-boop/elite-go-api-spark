import { COL } from '../../src/taxi/engine';

/**
 * Seeds an operator that satisfies EVERY mandatory Taxi requirement (documents individually VERIFIED, dates in the
 * future, active membership, a Fresh Certified vehicle). Tests that are about booking mechanics use this so that the
 * backend operating gate is satisfied honestly rather than bypassed.
 */
export async function seedCompliantTaxiOperator(
  db: { set: (col: string, id: string, data: any) => Promise<unknown> },
  uid: string,
  opts: { services?: string[]; vehicleId?: string; fullName?: string } = {}
): Promise<{ vehicleId: string }> {
  const vehicleId = opts.vehicleId ?? `veh-${uid}`;
  await db.set(COL.operators, uid, {
    uid,
    operatorId: uid,
    accountKind: 'INDEPENDENT_DRIVER',
    accountStatus: 'ACTIVE',
    applicationStatus: 'APPROVED',
    servicesApproved: opts.services ?? ['LOCAL', 'LONG_DISTANCE'],
    fullName: opts.fullName ?? 'Test Operator',
    documents: { identity: 'VERIFIED', drivingLicence: 'VERIFIED', prdp: 'VERIFIED', operatingLicence: 'VERIFIED' },
    licenceExpiry: '2099-12-31',
    prdpExpiry: '2099-12-31',
  });
  await db.set('taxi_subscriptions', `sub-${uid}`, { uid, kind: 'INDEPENDENT', status: 'SANDBOX_RECORDED', coverage: 'NONE', paymentReference: 'SANDBOX:TEST' });
  await db.set(COL.vehicles, vehicleId, { vehicleId, ownerUid: uid, operatingStatus: 'FRESH_CERTIFIED', freshCertified: true, criticalDefectOpen: false });
  return { vehicleId };
}
