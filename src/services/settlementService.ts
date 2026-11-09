/**
 * Elite Go — Electronic Settlement Service (Stage 6 closure)
 *
 * Pending electronic earnings become withdrawable ONLY after verified
 * payment-provider settlement. Clients never confirm settlement.
 * Emulator shortcuts are impossible when NODE_ENV=production.
 */

import { db } from '../config/firebase';
import { recordTransaction } from './ledgerService';
import { markCompanyRevenueReconciled } from './companyTripFinancials';
import { assertNotProductionForEmulatorShortcut, isFinancialEmulatorMode } from './runtimeMode';

export interface SettlementEvent {
  settlementId: string;
  tripId: string;
  driverUid: string;
  netReleaseCents: number;
  providerReference: string;
  providerEventId: string;
  status: 'CONFIRMED' | 'REVERSED' | 'DISPUTED';
  source: 'PROVIDER' | 'EMULATOR_SHORTCUT';
  createdAt: number;
  evidence: string;
}

function settlementDocId(tripId: string): string {
  return `settle-${tripId}`;
}

/**
 * Confirm provider settlement for an electronic trip and release pending → available.
 * Requires a non-empty providerReference from the payment provider.
 */
export async function confirmElectronicSettlement(params: {
  tripId: string;
  driverUid: string;
  netReleaseCents: number;
  providerReference: string;
  providerEventId: string;
  evidence?: string;
}): Promise<SettlementEvent> {
  const { tripId, driverUid, netReleaseCents, providerReference, providerEventId } = params;

  if (!providerReference || providerReference.trim().length < 4) {
    throw new Error('providerReference is required for electronic settlement confirmation.');
  }
  if (!Number.isInteger(netReleaseCents) || netReleaseCents <= 0) {
    throw new Error('netReleaseCents must be a positive integer.');
  }

  const settleId = settlementDocId(tripId);
  const existing = await db.collection('settlementEvents').doc(settleId).get();
  if (existing.exists) {
    const prev = existing.data() as SettlementEvent;
    if (prev.status === 'CONFIRMED') return prev;
  }

  await recordTransaction(
    driverUid,
    'SETTLEMENT_RELEASE',
    netReleaseCents,
    `Provider settlement release for trip ${tripId}`,
    {
      tripId,
      paymentMethod: 'ELECTRONIC',
      idempotencyKey: `SETTLE-RELEASE-${tripId}`,
    }
  );

  const event: SettlementEvent = {
    settlementId: settleId,
    tripId,
    driverUid,
    netReleaseCents,
    providerReference,
    providerEventId,
    status: 'CONFIRMED',
    source: 'PROVIDER',
    createdAt: Date.now(),
    evidence: params.evidence ?? `providerReference=${providerReference}; eventId=${providerEventId}`,
  };

  await db.collection('settlementEvents').doc(settleId).set(event);
  await markCompanyRevenueReconciled(tripId);
  await db.collection('trips').doc(tripId).set(
    {
      electronicSettlementStatus: 'CONFIRMED',
      electronicSettlementRef: providerReference,
      electronicSettledAt: Date.now(),
    },
    { merge: true }
  );

  return event;
}

/**
 * Emulator-only shortcut. Throws in production and when ALLOW_EMULATOR_FINANCIAL_SHORTCUTS is off.
 */
export async function confirmElectronicSettlementEmulatorOnly(params: {
  tripId: string;
  driverUid: string;
  netReleaseCents: number;
}): Promise<SettlementEvent> {
  assertNotProductionForEmulatorShortcut('confirmElectronicSettlementEmulatorOnly');

  const fakeRef = `EMULATOR-SETTLE-${params.tripId}`;
  // Re-use provider path but tag source as emulator after write
  const event = await confirmElectronicSettlement({
    ...params,
    providerReference: fakeRef,
    providerEventId: `emu-${Date.now()}`,
    evidence: 'EMULATOR_SHORTCUT — not valid for production',
  });

  const tagged = { ...event, source: 'EMULATOR_SHORTCUT' as const };
  await db.collection('settlementEvents').doc(event.settlementId).set(tagged, { merge: true });
  return tagged;
}

/**
 * Reverse a prior settlement (dispute / failed capture). Moves available → pending.
 */
export async function reverseElectronicSettlement(params: {
  tripId: string;
  driverUid: string;
  netHoldCents: number;
  providerReference: string;
  reason: string;
}): Promise<SettlementEvent> {
  const settleId = settlementDocId(params.tripId);
  await recordTransaction(
    params.driverUid,
    'SETTLEMENT_HOLD',
    params.netHoldCents,
    `Settlement hold/dispute for trip ${params.tripId}: ${params.reason}`,
    {
      tripId: params.tripId,
      paymentMethod: 'ELECTRONIC',
      idempotencyKey: `SETTLE-HOLD-${params.tripId}-${params.providerReference}`,
    }
  );

  const event: SettlementEvent = {
    settlementId: `${settleId}-rev`,
    tripId: params.tripId,
    driverUid: params.driverUid,
    netReleaseCents: -params.netHoldCents,
    providerReference: params.providerReference,
    providerEventId: `rev-${Date.now()}`,
    status: 'DISPUTED',
    source: 'PROVIDER',
    createdAt: Date.now(),
    evidence: params.reason,
  };
  await db.collection('settlementEvents').doc(event.settlementId).set(event);
  return event;
}

export { isFinancialEmulatorMode };
