import {
  DISC_RENEWAL_FEE_CENTS,
  assertCanIssueActiveDisc,
  discIssueFeeCents,
  publicDriverDisplayName,
} from '../src/services/discService';
import { calculateCommission } from '../src/services/commissionService';
import { createHash } from 'crypto';
import { createMemoryDb } from '../src/taxi/db';
import { COL } from '../src/taxi/engine';
import * as taxi from '../src/taxi/engine';
import { recordBoardingException } from '../src/taxi/journey';
import { seedCompliantTaxiOperator } from './helpers/taxiCompliant';

describe('Operating disc fee and issue rules', () => {
  it('makes the first disc free and charges R85 for renewal or replacement', () => {
    expect(discIssueFeeCents(true)).toBe(0);
    expect(discIssueFeeCents(false)).toBe(DISC_RENEWAL_FEE_CENTS);
    expect(DISC_RENEWAL_FEE_CENTS).toBe(8500);
  });

  it('refuses a second active disc unless this is a replacement', () => {
    expect(() => assertCanIssueActiveDisc(true, false)).toThrow(/already exists/);
    expect(() => assertCanIssueActiveDisc(true, true)).not.toThrow();
    expect(() => assertCanIssueActiveDisc(false, false)).not.toThrow();
  });

  it('prints initials only — never a full personal name', () => {
    expect(publicDriverDisplayName('Thabo Mokoena')).toBe('T.M.');
    expect(publicDriverDisplayName('Sipho')).toBe('S.');
    expect(publicDriverDisplayName('')).toBe('Driver');
    expect(publicDriverDisplayName('Lebo Anne Dlamini')).toBe('L.A.D.');
  });
});

describe('Fare, commission and driver net identity', () => {
  it('keeps passenger fare equal to commission plus driver net', () => {
    const fareCents = 10230;
    const result = calculateCommission(fareCents, 10, 'STANDARD');
    expect(result.commissionAmountCents + result.driverNetCents).toBe(fareCents);
    expect(result.commissionAmountCents).toBe(1023);
    expect(result.driverNetCents).toBe(9207);
  });

  it('does not take commission from a tip', () => {
    const fareCents = 10000;
    const tipCents = 2000;
    const result = calculateCommission(fareCents + tipCents, 10, 'STANDARD', tipCents);
    expect(result.commissionAmountCents).toBe(1000);
    expect(result.driverNetCents).toBe(11000);
    expect(result.tipsExcludedCents).toBe(2000);
  });
});

describe('Elite Taxi boarding scan authority', () => {
  function tokenHash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  async function seed(status: string, extra: Record<string, unknown> = {}) {
    const db = createMemoryDb();
    // Boarding is only honoured for an operator who is still allowed to operate (strict Taxi gate).
    const { vehicleId } = await seedCompliantTaxiOperator(db, 'driver-1');
    await db.set(COL.departures, 'dep_scan', {
      departureId: 'dep_scan',
      vehicleId,
      serviceType: 'LOCAL',
      operatorUid: 'driver-1',
      operatorName: 'Thabo',
      vehicleRegistration: 'ABC123GP',
      status: 'PUBLISHED',
    });
    await db.set(COL.bookings, 'bkg_scan', {
      bookingId: 'bkg_scan',
      departureId: 'dep_scan',
      passengerUid: 'passenger-a',
      operatorUid: 'driver-1',
      tokenHash: tokenHash('secret'),
      status,
      cashStatus: 'CASH_AWAITING',
      origin: 'Rustenburg',
      destination: 'Johannesburg',
      ...extra,
    });
    return db;
  }

  it('rejects a cancelled ticket', async () => {
    const db = await seed('CANCELLED');
    await expect(taxi.scanTicket(db, 'driver-1', 'bkg_scan', 'secret')).rejects.toMatchObject({
      code: 'TICKET_CLOSED',
    });
  });

  it('rejects the assigned driver of a different departure', async () => {
    const db = await seed('AWAITING_CASH_AT_BOARDING', { cashStatus: 'CASH_RECORDED_BY_DRIVER' });
    await expect(taxi.scanTicket(db, 'other-driver', 'bkg_scan', 'secret')).rejects.toMatchObject({
      code: 'CANNOT_SCAN',
    });
  });

  it('blocks boarding while cash is outstanding', async () => {
    const db = await seed('AWAITING_CASH_AT_BOARDING');
    await expect(taxi.scanTicket(db, 'driver-1', 'bkg_scan', 'secret')).rejects.toMatchObject({
      code: 'CASH_OUTSTANDING',
    });
  });

  it('allows boarding after an authorised cash exception', async () => {
    const db = await seed('AWAITING_CASH_AT_BOARDING');
    await recordBoardingException(db, 'admin-1', 'bkg_scan', 'Rank marshal authorised boarding');
    const boarded = await taxi.scanTicket(db, 'driver-1', 'bkg_scan', 'secret');
    expect(boarded.status).toBe('BOARDED');
    await expect(taxi.scanTicket(db, 'driver-1', 'bkg_scan', 'secret')).rejects.toMatchObject({
      code: 'ALREADY_BOARDED',
    });
  });
});
