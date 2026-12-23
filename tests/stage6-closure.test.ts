/**
 * Stage 6 Closure Tests — email, settlement production guards, reconciliation, cash-out safety
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { recordTransaction, recordTripCompletion, getDriverBalance } from '../src/services/ledgerService';
import {
  requestWithdrawal,
  processWithdrawal,
  confirmWithdrawalPaid,
  submitWithdrawalToProvider,
} from '../src/services/cashOutService';
import {
  confirmElectronicSettlement,
  confirmElectronicSettlementEmulatorOnly,
} from '../src/services/settlementService';
import {
  enqueueTripFinancialEvent,
  processTripFinancialEvent,
  retryPendingFinancialEvents,
  buildReconciliationReport,
} from '../src/services/financialReconciliationService';
import { generateStatement, getWeeklyPeriod, emailStatementToDriver } from '../src/services/statementService';
import { sendEmailWithRetry, DevConsoleEmailProvider } from '../src/services/emailService';
import { isFinancialEmulatorMode, isProductionRuntime } from '../src/services/runtimeMode';
import { db } from '../src/config/firebase';
import crypto from 'crypto';

function uid(): string {
  return 's6c-' + crypto.randomBytes(6).toString('hex');
}

describe('Runtime mode — production cannot use emulator shortcuts', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAllow = process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = originalAllow;
  });

  it('isFinancialEmulatorMode is false when NODE_ENV=production even with allow flag', () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = 'true';
    process.env.USE_EMULATOR = 'true';
    expect(isProductionRuntime()).toBe(true);
    expect(isFinancialEmulatorMode()).toBe(false);
  });

  it('confirmElectronicSettlementEmulatorOnly throws in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = 'true';
    await expect(
      confirmElectronicSettlementEmulatorOnly({
        tripId: 't1',
        driverUid: 'd1',
        netReleaseCents: 100,
      })
    ).rejects.toThrow(/PRODUCTION_BLOCKED/);
  });

  it('processWithdrawal(simulate) throws in production', async () => {
    process.env.NODE_ENV = 'production';
    await expect(processWithdrawal('any-id', true)).rejects.toThrow(/PRODUCTION_BLOCKED/);
  });

  it('confirmWithdrawalPaid rejects STUB/EMULATOR refs in production', async () => {
    process.env.NODE_ENV = 'production';
    await expect(confirmWithdrawalPaid('w1', 'EMULATOR-PAYOUT-abc')).rejects.toThrow(/PRODUCTION_BLOCKED/);
  });
});

describe('Electronic settlement — pending not withdrawable', () => {
  let driverUid: string;

  beforeEach(() => {
    driverUid = uid();
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_EMULATOR_FINANCIAL_SHORTCUTS = 'true';
  });

  it('pending electronic earnings cannot be withdrawn', async () => {
    await recordTripCompletion({
      driverUid,
      tripId: `trip-${driverUid}`,
      grossFareCents: 10000,
      commissionAmountCents: 1000,
      driverNetCents: 9000,
      tipsCents: 0,
      paymentMethod: 'ELECTRONIC',
      commissionRateType: 'STANDARD',
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(9000);
    expect(wallet.availableBalanceCents).toBe(0);

    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    await expect(
      requestWithdrawal(driverUid, 1000, `wd-pend-${driverUid}`, thurMs)
    ).rejects.toThrow(/Insufficient/);
  });

  it('provider settlement releases pending to available', async () => {
    const tripId = `trip-settle-${driverUid}`;
    await recordTripCompletion({
      driverUid,
      tripId,
      grossFareCents: 10000,
      commissionAmountCents: 1000,
      driverNetCents: 9000,
      tipsCents: 0,
      paymentMethod: 'ELECTRONIC',
      commissionRateType: 'STANDARD',
    });

    await confirmElectronicSettlement({
      tripId,
      driverUid,
      netReleaseCents: 9000,
      providerReference: 'PAYFAST-SETTLE-ABC123',
      providerEventId: 'evt-1',
    });

    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(0);
    expect(wallet.availableBalanceCents).toBe(9000);
  });

  it('clients cannot settle without providerReference', async () => {
    await expect(
      confirmElectronicSettlement({
        tripId: 'x',
        driverUid: 'y',
        netReleaseCents: 100,
        providerReference: '',
        providerEventId: 'e',
      })
    ).rejects.toThrow(/providerReference/);
  });
});

describe('Trip-to-ledger reconciliation', () => {
  it('enqueue + process writes ledger idempotently and marks LEDGER_WRITTEN', async () => {
    const driverUid = uid();
    const tripId = `recon-${driverUid}`;
    const event = await enqueueTripFinancialEvent({
      tripId,
      driverUid,
      paymentMethod: 'CASH',
      grossFareCents: 5000,
      commissionAmountCents: 500,
      driverNetCents: 4500,
      commissionRateType: 'STANDARD',
    });
    expect(event.status).toBe('PENDING');

    const processed = await processTripFinancialEvent(event.eventId);
    expect(processed.status).toBe('LEDGER_WRITTEN');
    expect(processed.ledgerVerifiedAt).not.toBeNull();

    // Retry must not duplicate
    const again = await processTripFinancialEvent(event.eventId);
    expect(again.status).toBe('LEDGER_WRITTEN');

    const wallet = await getDriverBalance(driverUid);
    expect(wallet.cashCommissionOwedCents).toBe(500);
  });

  it('retryPendingFinancialEvents processes PENDING events', async () => {
    const driverUid = uid();
    const tripId = `retry-${driverUid}`;
    await enqueueTripFinancialEvent({
      tripId,
      driverUid,
      paymentMethod: 'CASH',
      grossFareCents: 2000,
      commissionAmountCents: 200,
      driverNetCents: 1800,
      commissionRateType: 'STANDARD',
    });
    const result = await retryPendingFinancialEvents(20);
    expect(result.processed).toBeGreaterThanOrEqual(1);
    const snap = await db.collection('tripFinancialEvents').doc(`fin-${tripId}`).get();
    expect(snap.data()?.status).toBe('LEDGER_WRITTEN');
  });

  // Complete (not sampled) reconciliation: its cost grows with the completed trips of the last 30 days on the shared emulator.
  it('buildReconciliationReport returns structured fields', async () => {
    const report = await buildReconciliationReport();
    expect(report.generatedAt).toBeGreaterThan(0);
    expect(Array.isArray(report.completedTripsWithoutLedger)).toBe(true);
    expect(Array.isArray(report.pendingFinancialEvents)).toBe(true);
    expect(Array.isArray(report.failedFinancialEvents)).toBe(true);
    expect(typeof report.cashCommissionOutstandingCents).toBe('number');
  }, 180_000);
});

describe('Email service — never SENT without provider evidence', () => {
  it('DevConsoleEmailProvider returns QUEUED, not SENT', async () => {
    const provider = new DevConsoleEmailProvider();
    const result = await provider.send({
      to: 'driver@test.elitego',
      subject: 'Test',
      textBody: 'Body',
      idempotencyKey: `email-test-${Date.now()}`,
      attachments: [{ filename: 'x.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 test') }],
    });
    expect(result.status).toBe('QUEUED');
    expect(result.status).not.toBe('SENT');
    expect(result.evidence).toMatch(/DEV_CONSOLE/);
  });

  it('sendEmailWithRetry is idempotent for ACCEPTED/QUEUED keys', async () => {
    const key = `email-idem-${uid()}`;
    const first = await sendEmailWithRetry({
      to: 'a@test.elitego',
      subject: 'S',
      textBody: 'T',
      idempotencyKey: key,
    });
    const second = await sendEmailWithRetry({
      to: 'a@test.elitego',
      subject: 'S',
      textBody: 'T',
      idempotencyKey: key,
    });
    // QUEUED is not ACCEPTED/SENT — retry may increment attempts, but same log id
    expect(first.logId).toBe(second.logId);
  });

  it('statement email does not mark SENT when using dev-console provider', async () => {
    const driverUid = uid();
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const { start, end } = getWeeklyPeriod(thurMs);
    const stmt = await generateStatement(driverUid, 'WEEKLY', start, end, 'Driver', null);
    const result = await emailStatementToDriver(stmt, 'driver@test.elitego', 'Driver');
    expect(result.emailStatus).not.toBe('SENT');
    expect(['QUEUED', 'ACCEPTED', 'FAILED', 'UNKNOWN']).toContain(result.emailStatus);

    const snap = await db.collection('driverStatements').doc(stmt.statementId).get();
    expect(snap.data()?.emailStatus).not.toBe('SENT');
  });
});

describe('Cash-out — available only; fee on success path only', () => {
  it('cash commission owed is not withdrawable as available funds', async () => {
    const driverUid = uid();
    await recordTransaction(driverUid, 'CASH_COMMISSION_OWED', 1500, 'owed', {
      tripId: `cash-${driverUid}`,
      paymentMethod: 'CASH',
      idempotencyKey: `cash-owed-${driverUid}`,
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.cashCommissionOwedCents).toBe(1500);
    expect(wallet.availableBalanceCents).toBe(0);
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    await expect(
      requestWithdrawal(driverUid, 1000, `wd-cash-${driverUid}`, thurMs)
    ).rejects.toThrow(/Insufficient/);
  });

  it('submitWithdrawalToProvider leaves status PROCESSING, not PAID', async () => {
    const driverUid = uid();
    await recordTransaction(driverUid, 'ADJUSTMENT', 5000, 'settled', {
      idempotencyKey: `adj-${driverUid}`,
    });
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const w = await requestWithdrawal(driverUid, 2000, `wd-proc-${driverUid}`, thurMs);
    const submitted = await submitWithdrawalToProvider(w.withdrawalId);
    expect(submitted.status).toBe('PROCESSING');
    expect(submitted.status).not.toBe('PAID');
  });
});
