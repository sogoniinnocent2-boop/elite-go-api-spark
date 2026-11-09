import {
  companyRecordFromTrip,
  readFinalCommissionCents,
  receiptWithoutCompanyFields,
  sumFinalCommission,
} from '../src/services/companyTripFinancials';

describe('Company trip financial migration math', () => {
  it('preserves final commission cents from the trip and the nested receipt', () => {
    const fromTrip = companyRecordFromTrip('t1', {
      status: 'COMPLETED',
      commissionAmountCents: 1500,
      driverNetCents: 8500,
      finalFareCents: 10000,
      commissionRatePercent: 15,
      driverUid: 'd1',
      electronicSettlementStatus: 'CONFIRMED',
    });
    const fromReceipt = readFinalCommissionCents({
      receipt: { commissionAmountCents: 800 },
    });
    expect(fromTrip?.commissionAmountCents).toBe(1500);
    expect(fromTrip?.reconciledRevenueCents).toBe(1500);
    expect(fromTrip?.revenueStatus).toBe('RECONCILED');
    expect(fromReceipt).toBe(800);
    expect(sumFinalCommission([
      { commissionAmountCents: 1500 },
      { commissionAmountCents: 800 },
      { commissionAmountCents: null },
    ])).toBe(2300);
  });

  it('does not treat an unreconciled commission as revenue', () => {
    const row = companyRecordFromTrip('t2', {
      status: 'COMPLETED',
      commissionAmountCents: 1000,
      paymentMethod: 'CASH',
      electronicSettlementStatus: 'N_A',
    });
    expect(row?.revenueStatus).toBe('NOT_RECONCILED');
    expect(row?.reconciledRevenueCents).toBe(0);
    expect(row?.commissionAmountCents).toBe(1000);
  });

  it('removes company fields from a passenger-visible receipt', () => {
    const receipt = receiptWithoutCompanyFields({
      finalFareCents: 5000,
      commissionAmountCents: 500,
      driverNetCents: 4500,
      commissionRatePercent: 10,
    });
    expect(receipt).toEqual({ finalFareCents: 5000 });
  });

  it('skips trips that never had a company figure', () => {
    expect(companyRecordFromTrip('t3', { status: 'REQUESTED', fareEstimate: 40 })).toBeNull();
  });
});
