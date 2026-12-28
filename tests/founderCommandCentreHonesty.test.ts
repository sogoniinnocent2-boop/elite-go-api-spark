/**
 * UNIT — Founder Control Room honesty helpers. No Firestore writes.
 */
import { classifyAccount } from '../src/services/testRecordClassification';
import {
  johannesburgStartOfDayMs,
  parseCommandCentreRange,
  resolveCommandCentreWindow,
} from '../src/services/commandCentreRange';
import { aggregateFounderFinance } from '../src/services/commandCentreFinance';

describe('test record classification', () => {
  it('confirms dummy flags, elitego.test and Dummy names', () => {
    expect(classifyAccount({ email: 'dummy.user.staging@elitego.test', fullName: 'Dummy Staging User', dummyAccount: true }).classification).toBe('CONFIRMED_TEST');
    expect(classifyAccount({ email: 'm17.driver.1@elitego.test', fullName: 'M17 driver' }).classification).toBe('CONFIRMED_TEST');
    expect(classifyAccount({ email: 'nkatso98@gmail.com', dummyAccount: true, dummyTag: 'STAGING_DASHBOARD_FIXTURE' }).classification).toBe('CONFIRMED_TEST');
  });

  it('flags uncertain staging names for manual review without treating them as confirmed tests', () => {
    expect(classifyAccount({ email: 'android.passenger@elitego.co.za', fullName: 'Staging Passenger' }).classification).toBe('MANUAL_REVIEW');
    expect(classifyAccount({ email: 'onthatile@gmail.com', fullName: 'Mthuthuzeli Sogoni', role: 'PASSENGER' }).classification).toBe('BUSINESS');
  });
});

describe('SAST command-centre windows', () => {
  it('starts TODAY at Africa/Johannesburg midnight', () => {
    const now = Date.parse('2026-12-27T10:35:00+02:00');
    const window = resolveCommandCentreWindow('TODAY', now);
    expect(window.startMs).toBe(Date.parse('2026-12-27T00:00:00+02:00'));
    expect(johannesburgStartOfDayMs(now)).toBe(window.startMs);
  });

  it('accepts ALL and changes the query start', () => {
    const now = Date.parse('2026-12-27T10:35:00+02:00');
    expect(parseCommandCentreRange('ALL')).toBe('ALL');
    expect(resolveCommandCentreWindow('ALL', now).startMs).toBe(0);
    expect(resolveCommandCentreWindow('7_DAYS', now).startMs).toBeLessThan(resolveCommandCentreWindow('TODAY', now).startMs);
    expect(resolveCommandCentreWindow('90_DAYS', now).startMs).toBeLessThan(resolveCommandCentreWindow('30_DAYS', now).startMs);
  });
});

describe('founder finance honesty', () => {
  it('does not count unpaid cash fares or sandbox as collected revenue', () => {
    const tripsById = new Map([
      ['cash-due', { id: 'cash-due', status: 'COMPLETED', paymentMethod: 'CASH', paymentStatus: 'UNPAID', passengerUid: 'p1', driverUid: 'd1' }],
      ['cash-ok', { id: 'cash-ok', status: 'COMPLETED', paymentMethod: 'CASH', paymentStatus: 'CASH_COLLECTED', cashCollectedAt: 2, passengerUid: 'p1', driverUid: 'd1' }],
      ['sandbox', { id: 'sandbox', status: 'COMPLETED', paymentMethod: 'CARD', paymentStatus: 'SANDBOX_CAPTURED', paymentSandbox: true, passengerUid: 'p1', driverUid: 'd1' }],
      ['test-trip', { id: 'test-trip', status: 'COMPLETED', paymentMethod: 'CASH', paymentStatus: 'UNPAID', passengerUid: 'test-p', driverUid: 'd1' }],
      ['cancelled', { id: 'cancelled', status: 'CANCELLED', paymentMethod: 'CASH', paymentStatus: 'UNPAID', passengerUid: 'p1', driverUid: 'd1' }],
    ]);
    const result = aggregateFounderFinance({
      ledgers: [
        { id: 'cash-due', phase: 'FINAL', grossFareCents: 8400, commissionAmountCents: 840, reconciledRevenueCents: 0, paymentMethod: 'CASH', paymentStatus: 'UNPAID', completedAt: 10 },
        { id: 'cash-ok', phase: 'FINAL', grossFareCents: 16200, commissionAmountCents: 1620, reconciledRevenueCents: 0, paymentMethod: 'CASH', paymentStatus: 'UNPAID', completedAt: 10 },
        { id: 'sandbox', phase: 'FINAL', grossFareCents: 5000, commissionAmountCents: 500, reconciledRevenueCents: 0, paymentMethod: 'CARD', paymentStatus: 'SANDBOX_CAPTURED', paymentSandbox: true, completedAt: 10 },
        { id: 'test-trip', phase: 'FINAL', grossFareCents: 9400, commissionAmountCents: 940, reconciledRevenueCents: 0, paymentMethod: 'CASH', paymentStatus: 'UNPAID', completedAt: 10 },
        { id: 'quoted', phase: 'QUOTED', grossFareCents: 99999, commissionAmountCents: 0, reconciledRevenueCents: 0, paymentMethod: 'CASH', completedAt: 10 },
      ],
      tripsById,
      confirmedTestUids: new Set(['test-p']),
      startMs: 0,
      endMs: 100,
      pendingPayoutsCents: 0,
      liveChargingEnabled: false,
    });

    expect(result.collectedRevenueCents).toBe(0);
    expect(result.completedTripFareCents).toBe(8400 + 16200 + 5000);
    expect(result.cashCollectedByDriverCents).toBe(16200);
    expect(result.cashDueCents).toBe(8400);
    expect(result.sandboxElectronicCents).toBe(5000);
    expect(result.commissionEarnedCents).toBe(840 + 1620 + 500);
    expect(result.excludedTestTripCount).toBe(1);
    expect(result.cancelledTripCount).toBe(1);
  });
});
