/**
 * Stage 6 Tests — Commission, Ledger, Cash-Out, Statements, Operating Disc
 *
 * These tests run against the Firebase emulator (Firestore :8080, Auth :9099, API :3001).
 * All amounts in integer CENTS. No real payments or real PDFs validated by provider.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { calculateCommission, fareToCents, centsToFloat } from '../src/services/commissionService';
import { recordTransaction, recordTripCompletion, getDriverBalance } from '../src/services/ledgerService';
import {
  requestWithdrawal, processWithdrawal,
  isThursdayInJohannesburg, nextThursdayMidnightJoziMs,
  EARLY_CASHOUT_FEE_CENTS
} from '../src/services/cashOutService';
import { generateStatement, getWeeklyPeriod, getMonthlyPeriod } from '../src/services/statementService';
import { issueDisc, verifyDisc, renewDisc } from '../src/services/discService';
import { db } from '../src/config/firebase';
import supertest from 'supertest';
import app from '../src/app';
import crypto from 'crypto';

// ─── Test helpers ─────────────────────────────────────────────────────────────

const request = supertest(app);
const AUTH_EMULATOR = 'http://localhost:9099';
const PROJECT_ID = 'szengo-3c533';

function uid(): string {
  return 's6-' + crypto.randomBytes(6).toString('hex');
}

async function createTestDriver(): Promise<{ uid: string; email: string; idToken: string }> {
  const id = uid();
  const email = `${id}@test.elitego`;
  const password = 'TestPass123!';

  const createRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const createData = await createRes.json() as { localId: string; idToken: string };
  const driverUid = createData.localId;

  await db.collection('users').doc(driverUid).set({
    uid: driverUid, fullName: 'Test Driver', email, phone: '+27821234567',
    role: 'DRIVER', verificationStatus: 'APPROVED', createdAt: Date.now(),
  });

  return { uid: driverUid, email, idToken: createData.idToken };
}

// ─── COMMISSION SERVICE TESTS ─────────────────────────────────────────────────

describe('Commission Service — calculateCommission', () => {

  it('10% standard commission on R100 = R10 (1000 cents)', () => {
    const result = calculateCommission(10000, 10, 'STANDARD');
    expect(result.grossFareCents).toBe(10000);
    expect(result.commissionAmountCents).toBe(1000);
    expect(result.driverNetCents).toBe(9000);
    expect(result.commissionRatePercent).toBe(10);
    expect(result.commissionRateType).toBe('STANDARD');
  });

  it('15% high-demand commission on R100 = R15 (1500 cents)', () => {
    const result = calculateCommission(10000, 15, 'HIGH_DEMAND');
    expect(result.commissionAmountCents).toBe(1500);
    expect(result.driverNetCents).toBe(8500);
    expect(result.commissionRateType).toBe('HIGH_DEMAND');
  });

  it('10% on R102.30 = R10.23 — integer rounding, not floating-point error', () => {
    const fareCents = fareToCents(102.30); // 10230
    expect(fareCents).toBe(10230);
    const result = calculateCommission(fareCents, 10, 'STANDARD');
    expect(result.commissionAmountCents).toBe(1023); // exact integer
    expect(result.driverNetCents).toBe(9207);
    // Verify no floating-point drift
    expect(result.commissionAmountCents + result.driverNetCents).toBe(fareCents);
  });

  it('Rounding: 15% on R7.33 (733 cents) = 110 cents (rounds half-up)', () => {
    // 733 * 15 / 100 = 109.95 → rounds to 110
    const result = calculateCommission(733, 15, 'HIGH_DEMAND');
    expect(result.commissionAmountCents).toBe(110);
    expect(result.driverNetCents).toBe(623);
  });

  it('Tips are excluded from commission base', () => {
    // R100 fare + R20 tip. Commission on R100 only.
    const result = calculateCommission(12000, 10, 'STANDARD', 2000); // 12000 = fare, 2000 = tip
    expect(result.commissionAmountCents).toBe(1000); // 10% of (12000 - 2000) = 10% of 10000
    expect(result.driverNetCents).toBe(11000);       // 12000 - 1000
    expect(result.tipsExcludedCents).toBe(2000);
  });

  it('Zero fare → zero commission', () => {
    const result = calculateCommission(0, 10, 'STANDARD');
    expect(result.commissionAmountCents).toBe(0);
    expect(result.driverNetCents).toBe(0);
  });

  it('Throws on non-integer fare', () => {
    expect(() => calculateCommission(100.5, 10, 'STANDARD')).toThrow();
  });

  it('Throws on rate > 100', () => {
    expect(() => calculateCommission(1000, 101, 'STANDARD')).toThrow();
  });

  it('centsToFloat is inverse of fareToCents for well-formed values', () => {
    expect(centsToFloat(fareToCents(55.00))).toBe(55.00);
    expect(centsToFloat(fareToCents(102.30))).toBeCloseTo(102.30, 2);
  });
});

// ─── LEDGER SERVICE TESTS ─────────────────────────────────────────────────────

describe('Ledger Service', () => {
  let driverUid: string;

  beforeEach(() => {
    driverUid = uid();
  });

  it('Creates wallet on first access', async () => {
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.driverUid).toBe(driverUid);
    expect(wallet.availableBalanceCents).toBe(0);
    expect(wallet.currency).toBe('ZAR');
  });

  it('TRIP_EARNING (electronic) adds to pendingBalance (not withdrawable) and totalEarned', async () => {
    await recordTransaction(driverUid, 'TRIP_EARNING', 9000, 'Test earning', {
      tripId: 'trip-1', paymentMethod: 'ELECTRONIC',
      idempotencyKey: `earn-elec-${driverUid}`
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(9000);
    expect(wallet.availableBalanceCents).toBe(0);
    expect(wallet.totalEarnedCents).toBe(9000);
  });

  it('PLATFORM_COMMISSION deducts from pending balance (electronic)', async () => {
    await recordTransaction(driverUid, 'TRIP_EARNING', 10000, 'Gross', {
      tripId: 'trip-2', paymentMethod: 'ELECTRONIC', idempotencyKey: `earn-${driverUid}`
    });
    await recordTransaction(driverUid, 'PLATFORM_COMMISSION', -1000, 'Commission', {
      tripId: 'trip-2', paymentMethod: 'ELECTRONIC', idempotencyKey: `comm-${driverUid}`
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(9000);
    expect(wallet.availableBalanceCents).toBe(0);
  });

  it('CASH_COMMISSION_OWED tracks owed separately — does not affect electronic balance', async () => {
    await recordTransaction(driverUid, 'CASH_COMMISSION_OWED', 1000, 'Cash commission', {
      tripId: 'trip-cash-1', paymentMethod: 'CASH', idempotencyKey: `cash-comm-${driverUid}`
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.cashCommissionOwedCents).toBe(1000);
    expect(wallet.availableBalanceCents).toBe(0); // electronic balance untouched
  });

  it('TIP_CREDIT (electronic) adds to pending balance and total earned', async () => {
    await recordTransaction(driverUid, 'TIP_CREDIT', 500, 'Tip', {
      tripId: 'trip-tip', paymentMethod: 'ELECTRONIC', idempotencyKey: `tip-${driverUid}`
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(500);
    expect(wallet.availableBalanceCents).toBe(0);
    expect(wallet.totalEarnedCents).toBe(500);
  });

  it('Idempotent — duplicate key returns same transaction without double-counting', async () => {
    const key = `dedup-${driverUid}`;
    await recordTransaction(driverUid, 'TRIP_EARNING', 5000, 'Earn', {
      tripId: 'trip-idem', paymentMethod: 'ELECTRONIC', idempotencyKey: key
    });
    await recordTransaction(driverUid, 'TRIP_EARNING', 5000, 'Earn again', {
      tripId: 'trip-idem', paymentMethod: 'ELECTRONIC', idempotencyKey: key
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.pendingBalanceCents).toBe(5000); // not 10000
  });

  it('recordTripCompletion: cash trip — owed commission, no electronic debit', async () => {
    const tripId = `trip-cash-${driverUid}`;
    await recordTripCompletion({
      driverUid, tripId, grossFareCents: 10000, commissionAmountCents: 1000,
      driverNetCents: 9000, tipsCents: 0, paymentMethod: 'CASH', commissionRateType: 'STANDARD'
    });
    const wallet = await getDriverBalance(driverUid);
    expect(wallet.cashCommissionOwedCents).toBe(1000);
    expect(wallet.availableBalanceCents).toBe(0);
  });

  it('recordTripCompletion: electronic trip — pending only until settlement', async () => {
    const tripId = `trip-elec-${driverUid}`;
    await recordTripCompletion({
      driverUid, tripId, grossFareCents: 10000, commissionAmountCents: 1000,
      driverNetCents: 9000, tipsCents: 500, paymentMethod: 'ELECTRONIC', commissionRateType: 'STANDARD'
    });
    const wallet = await getDriverBalance(driverUid);
    // Gross 10000 - Commission 1000 + Tip 500 = 9500 pending
    expect(wallet.pendingBalanceCents).toBe(9500);
    expect(wallet.availableBalanceCents).toBe(0);
  });

  it('Cross-driver isolation — transactions do not bleed between drivers', async () => {
    const driver2 = uid();
    await recordTransaction(driverUid, 'TRIP_EARNING', 5000, 'A earn', {
      paymentMethod: 'ELECTRONIC', idempotencyKey: `cross-a-${driverUid}`
    });
    await recordTransaction(driver2, 'TRIP_EARNING', 3000, 'B earn', {
      paymentMethod: 'ELECTRONIC', idempotencyKey: `cross-b-${driver2}`
    });
    const walletA = await getDriverBalance(driverUid);
    const walletB = await getDriverBalance(driver2);
    expect(walletA.pendingBalanceCents).toBe(5000);
    expect(walletB.pendingBalanceCents).toBe(3000);
  });
});

// ─── CASH-OUT SERVICE TESTS ────────────────────────────────────────────────────

describe('Cash-Out Service — Thursday detection', () => {

  it('Correctly identifies Thursday in SAST', () => {
    // 2026-11-05 is a Thursday UTC
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    expect(isThursdayInJohannesburg(thurMs)).toBe(true);
  });

  it('Wednesday is NOT Thursday in SAST', () => {
    const wedMs = new Date('2026-11-04T10:00:00Z').getTime();
    expect(isThursdayInJohannesburg(wedMs)).toBe(false);
  });

  it('UTC Wednesday 22:00 = Thursday 00:00 SAST', () => {
    // UTC+2: Wed 22:00 UTC = Thu 00:00 SAST
    const wednightMs = new Date('2026-11-04T22:00:00Z').getTime();
    expect(isThursdayInJohannesburg(wednightMs)).toBe(true);
  });

  it('UTC Thursday 21:59 = Thursday 23:59 SAST', () => {
    const thlateMs = new Date('2026-11-05T21:59:00Z').getTime();
    expect(isThursdayInJohannesburg(thlateMs)).toBe(true);
  });

  it('UTC Thursday 22:00 = Friday 00:00 SAST', () => {
    const friMs = new Date('2026-11-05T22:00:00Z').getTime();
    expect(isThursdayInJohannesburg(friMs)).toBe(false);
  });

  it('nextThursdayMidnightJoziMs is always a future Thursday', () => {
    const wedMs = new Date('2026-11-04T10:00:00Z').getTime();
    const next = nextThursdayMidnightJoziMs(wedMs);
    expect(isThursdayInJohannesburg(next)).toBe(true);
    expect(next).toBeGreaterThan(wedMs);
  });
});

describe('Cash-Out Service — withdrawal logic', () => {
  let driverUid: string;

  beforeEach(async () => {
    driverUid = uid();
    // Fund AVAILABLE settled balance (adjustments only — not pending electronic earnings)
    await recordTransaction(driverUid, 'ADJUSTMENT', 10000, 'Test settled credit', {
      paymentMethod: 'ELECTRONIC', idempotencyKey: `setup-${driverUid}`
    });
  });

  it('Thursday cash-out: no fee', async () => {
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const w = await requestWithdrawal(driverUid, 5000, `wd-thu-${driverUid}`, thurMs);
    expect(w.feeCents).toBe(0);
    expect(w.isThursdayCashOut).toBe(true);
    expect(w.isEarlyCashOut).toBe(false);
  });

  it('Non-Thursday cash-out: R3 fee (300 cents)', async () => {
    const monMs = new Date('2026-11-02T10:00:00Z').getTime();
    const w = await requestWithdrawal(driverUid, 5000, `wd-mon-${driverUid}`, monMs);
    expect(w.feeCents).toBe(EARLY_CASHOUT_FEE_CENTS); // 300
    expect(w.isEarlyCashOut).toBe(true);
    expect(w.netAmountCents).toBe(4700); // 5000 - 300
  });

  it('Failed withdrawal is reversed including fee (no double debit)', async () => {
    const monMs = new Date('2026-11-02T10:00:00Z').getTime();
    const w = await requestWithdrawal(driverUid, 3000, `wd-fail-${driverUid}`, monMs);
    // Fee from requested amount: net 2700 + fee 300 = 3000 total reserved → 7000 left
    const walletMid = await getDriverBalance(driverUid);
    expect(walletMid.availableBalanceCents).toBe(7000);

    await processWithdrawal(w.withdrawalId, false); // simulate failure
    const walletAfter = await getDriverBalance(driverUid);
    // Reversal restores net + fee = 10000
    expect(walletAfter.availableBalanceCents).toBe(10000);
  });

  it('Idempotent: duplicate withdrawal key returns same withdrawal', async () => {
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const key = `wd-idem-${driverUid}`;
    const w1 = await requestWithdrawal(driverUid, 2000, key, thurMs);
    await processWithdrawal(w1.withdrawalId, true);
    const w2 = await requestWithdrawal(driverUid, 2000, key, thurMs);
    expect(w1.withdrawalId).toBe(w2.withdrawalId);
  });

  it('Cannot withdraw more than available balance', async () => {
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    await expect(requestWithdrawal(driverUid, 20000, `wd-over-${driverUid}`, thurMs))
      .rejects.toThrow('Insufficient');
  });
});

// ─── STATEMENT SERVICE TESTS ──────────────────────────────────────────────────

describe('Statement Service — period helpers', () => {

  it('getWeeklyPeriod returns previous Mon–Sun', () => {
    // If today is Thursday 2026-11-05, previous week is Mon 2026-10-26 to Sun 2026-11-01
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const { start, end } = getWeeklyPeriod(thurMs);
    const startDate = new Date(start).toISOString().slice(0, 10);
    const endDate = new Date(end).toISOString().slice(0, 10);
    expect(startDate).toBe('2026-10-26');
    expect(endDate).toBe('2026-11-01');
  });

  it('getMonthlyPeriod returns previous calendar month', () => {
    // If today is 2026-11-05, previous month is October 2026
    const novMs = new Date('2026-11-05T10:00:00Z').getTime();
    const { start, end } = getMonthlyPeriod(novMs);
    expect(new Date(start).getUTCMonth()).toBe(9); // October = 9 (0-indexed)
    expect(new Date(end).getUTCMonth()).toBe(9);
    expect(new Date(start).getUTCDate()).toBe(1);
    expect(new Date(end).getUTCDate()).toBe(31); // October has 31 days
  });

  it('Weekly PDF generates without throwing', async () => {
    const driverUid = uid();
    // Seed a trip earning
    const periodStart = new Date('2026-10-26T00:00:00Z').getTime();
    const periodEnd = new Date('2026-11-01T23:59:59Z').getTime();
    await recordTransaction(driverUid, 'TRIP_EARNING', 8000, 'Trip', {
      paymentMethod: 'ELECTRONIC', idempotencyKey: `stmt-earn-${driverUid}`,
    });

    const stmt = await generateStatement(
      driverUid, 'WEEKLY', periodStart, periodEnd,
      'Test Driver', null
    );
    expect(stmt.statementId).toBeTruthy();
    expect(stmt.statementNumber).toMatch(/^EG-W-/);
    expect(stmt.pdfBase64).toBeTruthy();
    expect(typeof stmt.pdfBase64).toBe('string');
    // Valid base64
    expect(() => Buffer.from(stmt.pdfBase64!, 'base64')).not.toThrow();
  });

  it('Monthly PDF generates without throwing', async () => {
    const driverUid = uid();
    const { start, end } = getMonthlyPeriod(new Date('2026-11-05T10:00:00Z').getTime());
    const stmt = await generateStatement(driverUid, 'MONTHLY', start, end, 'Driver M', null);
    expect(stmt.statementNumber).toMatch(/^EG-M-/);
    expect(stmt.pdfBase64).toBeTruthy();
  });

  it('Idempotent — same period does not create duplicate statement', async () => {
    const driverUid = uid();
    const thurMs = new Date('2026-11-05T10:00:00Z').getTime();
    const { start, end } = getWeeklyPeriod(thurMs);
    const s1 = await generateStatement(driverUid, 'WEEKLY', start, end, 'Driver', null);
    const s2 = await generateStatement(driverUid, 'WEEKLY', start, end, 'Driver', null);
    expect(s1.statementId).toBe(s2.statementId);
  });
});

// ─── OPERATING DISC TESTS ─────────────────────────────────────────────────────

describe('Operating Disc — issue and verify', () => {

  it('First disc is FREE', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'John Driver', vehicleRegNumber: 'CA 123-456',
      vehicleMake: 'Toyota', vehicleModel: 'Corolla',
    });
    expect(disc.issueFeeCents).toBe(0);
    expect(disc.isFirstIssue).toBe(true);
    expect(disc.discNumber).toMatch(/^EG-\d{6}$/);
    expect(disc.status).toBe('ACTIVE');
  });

  it('Disc is valid for 12 months', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Jane Driver', vehicleRegNumber: 'GP 789-012',
      vehicleMake: 'VW', vehicleModel: 'Polo',
    });
    const validityMs = disc.expiresAt - disc.issuedAt;
    const validityDays = validityMs / (1000 * 60 * 60 * 24);
    // 365 or 366 days (leap year tolerance)
    expect(validityDays).toBeGreaterThanOrEqual(365);
    expect(validityDays).toBeLessThanOrEqual(366);
  });

  it('Disc number format is EG-XXXXXX', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Driver C', vehicleRegNumber: 'WC 000-001',
      vehicleMake: 'Ford', vehicleModel: 'Figo',
    });
    expect(disc.discNumber).toMatch(/^EG-\d{6}$/);
  });

  it('Disc QR data URL is PNG', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Driver D', vehicleRegNumber: 'NW 001-999',
      vehicleMake: 'Nissan', vehicleModel: 'Micra',
    });
    expect(disc.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  });

  it('Disc PDF generates (base64 string)', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Driver E', vehicleRegNumber: 'EC 555-123',
      vehicleMake: 'Suzuki', vehicleModel: 'Swift',
    });
    expect(disc.pdfBase64).toBeTruthy();
    expect(() => Buffer.from(disc.pdfBase64!, 'base64')).not.toThrow();
  });

  it('verifyDisc returns valid for active disc', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Driver F', vehicleRegNumber: 'FS 100-200',
      vehicleMake: 'BMW', vehicleModel: '1 Series',
    });
    const result = await verifyDisc(disc.discNumber);
    expect(result.isValid).toBe(true);
    expect(result.status).toBe('ACTIVE');
    expect(result.vehicleRegNumber).toBe('FS100-200'); // normalised: uppercase, spaces removed
  });

  it('verifyDisc returns invalid for unknown disc number', async () => {
    const result = await verifyDisc('EG-999999');
    expect(result.isValid).toBe(false);
    expect(result.message).toMatch(/not found/i);
  });

  it('verifyDisc: passenger location NOT in response (privacy)', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Driver G', vehicleRegNumber: 'KZN 123-456',
      vehicleMake: 'Hyundai', vehicleModel: 'i20',
    });
    const result = await verifyDisc(disc.discNumber);
    // These fields must NOT be present in a public verification response
    expect((result as any).driverUid).toBeUndefined();
    expect((result as any).passengerLocation).toBeUndefined();
    expect((result as any).bankDetails).toBeUndefined();
    expect((result as any).idNumber).toBeUndefined();
  });

  it('Renewal costs R85 (8500 cents)', async () => {
    const driverUid = uid();
    // First issue (free)
    await issueDisc({
      driverUid, driverName: 'Driver H', vehicleRegNumber: 'MP 200-300',
      vehicleMake: 'Kia', vehicleModel: 'Picanto',
    });
    // Fund AVAILABLE wallet for renewal fee (settled credit — not pending earnings)
    await recordTransaction(driverUid, 'ADJUSTMENT', 20000, 'Fund for renewal', {
      paymentMethod: 'ELECTRONIC', idempotencyKey: `renewal-fund-${driverUid}`
    });

    const renewed = await renewDisc(driverUid, 'MP 200-300', 'Kia', 'Picanto');
    expect(renewed.issueFeeCents).toBe(8500);
    expect(renewed.isReplacement).toBe(true);
  });

  it('Disc numbers are sequential and unique across drivers', async () => {
    const uid1 = uid();
    const uid2 = uid();
    const d1 = await issueDisc({
      driverUid: uid1, driverName: 'A', vehicleRegNumber: 'CA 001', vehicleMake: 'A', vehicleModel: 'A'
    });
    const d2 = await issueDisc({
      driverUid: uid2, driverName: 'B', vehicleRegNumber: 'CA 002', vehicleMake: 'B', vehicleModel: 'B'
    });
    expect(d1.discNumber).not.toBe(d2.discNumber);
    const n1 = parseInt(d1.discNumber.replace('EG-', ''), 10);
    const n2 = parseInt(d2.discNumber.replace('EG-', ''), 10);
    expect(n2).toBe(n1 + 1);
  });
});

// ─── API ENDPOINT TESTS ────────────────────────────────────────────────────────

describe('Financial API — authentication', () => {

  it('GET /api/v1/financial/balance — 401 without auth', async () => {
    const res = await request.get('/api/v1/financial/balance');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/financial/history — 401 without auth', async () => {
    const res = await request.get('/api/v1/financial/history');
    expect(res.status).toBe(401);
  });

  it('POST /api/v1/financial/withdraw — 401 without auth', async () => {
    const res = await request.post('/api/v1/financial/withdraw').send({ amountCents: 1000 });
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/financial/balance — 200 with valid auth', async () => {
    const { idToken } = await createTestDriver();
    const res = await request
      .get('/api/v1/financial/balance')
      .set('Authorization', `Bearer ${idToken}`);
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('ZAR');
    expect(typeof res.body.availableBalanceCents).toBe('number');
    expect(res.body.cashOutInfo).toBeDefined();
  });
});

describe('Disc API — public verify', () => {

  it('GET /api/v1/disc/verify/:discNumber — 200 without auth (public endpoint)', async () => {
    const driverUid = uid();
    const disc = await issueDisc({
      driverUid, driverName: 'Public Test', vehicleRegNumber: 'CA 999-001',
      vehicleMake: 'X', vehicleModel: 'Y',
    });
    const res = await request.get(`/api/v1/disc/verify/${disc.discNumber}`);
    expect(res.status).toBe(200);
    expect(res.body.isValid).toBe(true);
    expect(res.body.driverUid).toBeUndefined(); // privacy guard
  });
});

describe('Admin financial summary — role guard', () => {

  it('Non-admin driver receives 403 on /admin/summary', async () => {
    const { idToken } = await createTestDriver();
    const res = await request
      .get('/api/v1/financial/admin/summary')
      .set('Authorization', `Bearer ${idToken}`);
    expect(res.status).toBe(403);
  });
});
