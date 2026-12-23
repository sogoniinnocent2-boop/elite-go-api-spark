import {
  assertVehicleMatrixAllowsRole,
  evaluateVehicleEligibility,
  type VehicleRoleAudience,
} from '../src/services/vehiclePolicy';
import { lookupVehicleCatalogue } from '../src/services/vehicleCatalogue';
import { parseVehicleChanges, requiresRecertification } from '../src/services/vehicleChangeService';
import { createMemoryDb } from '../src/taxi/db';
import * as taxi from '../src/taxi/engine';
import { adminFilterAudit, adminGetVehicle } from '../src/taxi/adminFleetDesk';
import { TaxiError } from '../src/taxi/domain';

/**
 * Mission ELITE-GO-ULTIMATE-VEHICLE-IDENTITY-MAPS-001 — Phase 1 / Phase 9 vehicle eligibility.
 * Floors: Driver 2006, Taxi 2010 (actual MODEL year). Backend is authoritative.
 */
const ev = (audience: VehicleRoleAudience, vehicleInfo: Record<string, unknown>) =>
  evaluateVehicleEligibility({ audience, vehicleInfo });

describe('Vehicle eligibility matrix — spec scenarios 1-13', () => {
  test('1. Driver 2005 vehicle is REJECTED with the exact reason', () => {
    const r = ev('DRIVER', { year: 2005, seatCapacity: 5 });
    expect(r.outcome).toBe('REJECTED');
    expect(r.code).toBe('VEHICLE_YEAR_BELOW_DRIVER_MIN');
    expect(r.message).toMatch(/below the minimum Driver model year of 2006/);
  });

  test('2. Driver 2006 vehicle is ELIGIBLE (inclusive floor)', () => {
    expect(ev('DRIVER', { year: 2006, seatCapacity: 5 }).outcome).toBe('ELIGIBLE');
  });

  test('3. Taxi 2006 vehicle is REJECTED', () => {
    const r = ev('TAXI', { year: 2006, seatCapacity: 7 });
    expect(r.outcome).toBe('REJECTED');
    expect(r.code).toBe('VEHICLE_YEAR_BELOW_TAXI_MIN');
    expect(r.message).toMatch(/below the minimum Taxi model year of 2010/);
    // 2009 is also below the Taxi floor even though it passes the Driver floor.
    expect(ev('TAXI', { year: 2009, seatCapacity: 7 }).outcome).toBe('REJECTED');
    expect(ev('DRIVER', { year: 2009, seatCapacity: 7 }).outcome).toBe('ELIGIBLE');
  });

  test('4. Taxi 2010 vehicle is ELIGIBLE (inclusive floor)', () => {
    expect(ev('TAXI', { year: 2010, seatCapacity: 7 }).outcome).toBe('ELIGIBLE');
  });

  test('5. 7-seater Driver vehicle is ELIGIBLE', () => {
    const r = ev('DRIVER', { year: 2018, seatCapacity: 7, make: 'Toyota', model: 'Avanza' });
    expect(r.outcome).toBe('ELIGIBLE');
    expect(r.vehicleClass).toBe('SEVEN_SEATER');
    expect(r.classificationSource).toBe('CATALOGUE');
  });

  test('6. 7-seater Taxi vehicle is ELIGIBLE', () => {
    const r = ev('TAXI', { year: 2018, seatCapacity: 7, make: 'Toyota', model: 'Avanza' });
    expect(r.outcome).toBe('ELIGIBLE');
    expect(r.vehicleClass).toBe('SEVEN_SEATER');
  });

  test('6b. 6-seater is eligible for both Driver and Taxi', () => {
    expect(ev('DRIVER', { year: 2015, seatCapacity: 6 }).outcome).toBe('ELIGIBLE');
    expect(ev('TAXI', { year: 2015, seatCapacity: 6 }).outcome).toBe('ELIGIBLE');
  });

  test('7. Small car submitted as Taxi is REJECTED', () => {
    const r = ev('TAXI', { year: 2022, seatCapacity: 5, make: 'Volkswagen', model: 'Polo Vivo' });
    expect(r.outcome).toBe('REJECTED');
    expect(r.code).toBe('VEHICLE_SMALL_CAR_NOT_TAXI');
    expect(r.message).toMatch(/Small passenger cars are not accepted in the Taxi category/);
    // …and a small car is fine as a Driver vehicle.
    expect(ev('DRIVER', { year: 2022, seatCapacity: 5, make: 'Volkswagen', model: 'Polo Vivo' }).outcome).toBe('ELIGIBLE');
  });

  test('7b. Only a SERVER-side Admin approval can admit a 5-seat passenger car to Taxi (still year-gated)', () => {
    const base = { audience: 'TAXI' as const, vehicleInfo: { year: 2022, seatCapacity: 5 } };
    expect(evaluateVehicleEligibility(base).outcome).toBe('REJECTED');
    expect(evaluateVehicleEligibility({ ...base, adminApprovedTaxiCategory: true }).outcome).toBe('ELIGIBLE');
    expect(
      evaluateVehicleEligibility({ ...base, vehicleInfo: { year: 2008, seatCapacity: 5 }, adminApprovedTaxiCategory: true }).outcome
    ).toBe('REJECTED');
    // A hatchback with 4 seats is never admitted.
    expect(
      evaluateVehicleEligibility({ ...base, vehicleInfo: { year: 2022, seatCapacity: 4 }, adminApprovedTaxiCategory: true }).outcome
    ).toBe('REJECTED');
    // A client-supplied flag inside vehicleInfo has no effect.
    expect(
      evaluateVehicleEligibility({ ...base, vehicleInfo: { year: 2022, seatCapacity: 5, taxiCategoryApproved: true } }).outcome
    ).toBe('REJECTED');
  });

  test('8. Quantum submitted as a normal Driver vehicle is REJECTED — however it is declared', () => {
    const byClass = ev('DRIVER', { year: 2020, vehicleClass: 'QUANTUM', seatCapacity: 15 });
    expect(byClass.outcome).toBe('REJECTED');
    expect(byClass.code).toBe('VEHICLE_MINIBUS_NOT_DRIVER');
    expect(byClass.message).toMatch(/must be registered under Taxi, not normal Driver/);
    // Lying about seats does not help: the catalogue forces Quantum to MINIBUS.
    const disguised = ev('DRIVER', { year: 2020, make: 'Toyota', model: 'Quantum 2.8 GL', seatCapacity: 7 });
    expect(disguised.outcome).toBe('REJECTED');
    expect(disguised.vehicleClass).toBe('MINIBUS');
    expect(disguised.classificationSource).toBe('CATALOGUE');
    // "Toyota Quantum" typed in a single model field is also caught.
    expect(ev('DRIVER', { year: 2020, model: 'Toyota Quantum', seatCapacity: 7 }).outcome).toBe('REJECTED');
  });

  test('9. Quantum submitted as Taxi is ELIGIBLE', () => {
    const r = ev('TAXI', { year: 2020, make: 'Toyota', model: 'Quantum', seatCapacity: 15 });
    expect(r.outcome).toBe('ELIGIBLE');
    expect(r.vehicleClass).toBe('MINIBUS');
  });

  test('10. Incorrectly classified minibus is REJECTED or sent to MANUAL_REVIEW — never approved', () => {
    // Declared MINIBUS with 4 seats.
    const conflict = ev('TAXI', { year: 2020, vehicleClass: 'MINIBUS', seatCapacity: 4 });
    expect(conflict.outcome).toBe('MANUAL_REVIEW');
    expect(conflict.code).toBe('VEHICLE_CLASS_CONFLICT');
    // Quantum nameplate with 4 seats.
    const quantum4 = ev('TAXI', { year: 2020, make: 'Toyota', model: 'Quantum', seatCapacity: 4 });
    expect(quantum4.outcome).toBe('MANUAL_REVIEW');
    expect(quantum4.code).toBe('VEHICLE_SEATS_MISMATCH');
    // A 15-seat vehicle declared as a small car is classified by seats and rejected for Driver.
    expect(ev('DRIVER', { year: 2020, vehicleClass: 'SMALL_CAR', seatCapacity: 15 }).outcome).toBe('REJECTED');
  });

  test('11. Missing model year goes to MANUAL_REVIEW, not approval', () => {
    const r = ev('DRIVER', { seatCapacity: 5 });
    expect(r.outcome).toBe('MANUAL_REVIEW');
    expect(r.code).toBe('VEHICLE_YEAR_MISSING');
    expect(ev('TAXI', { seatCapacity: 7 }).outcome).toBe('MANUAL_REVIEW');
  });

  test('11b. A non-numeric or impossible year is REJECTED as invalid', () => {
    expect(ev('DRIVER', { year: 'abcd', seatCapacity: 5 }).code).toBe('VEHICLE_YEAR_INVALID');
    expect(ev('DRIVER', { year: 1800, seatCapacity: 5 }).code).toBe('VEHICLE_YEAR_INVALID');
    expect(ev('DRIVER', { year: new Date().getFullYear() + 5, seatCapacity: 5 }).code).toBe('VEHICLE_YEAR_INVALID');
  });

  test('12. Invalid seating capacity is REJECTED', () => {
    for (const bad of [0, 1, -3, 23, 99, 5.5, 'many', NaN]) {
      const r = ev('DRIVER', { year: 2020, seatCapacity: bad });
      expect(r.outcome).toBe('REJECTED');
      expect(r.code).toBe('VEHICLE_SEATS_INVALID');
    }
  });

  test('12b. Seats that contradict the catalogue go to MANUAL_REVIEW (seats are never trusted alone)', () => {
    const r = ev('TAXI', { year: 2020, make: 'Toyota', model: 'Avanza', seatCapacity: 9 });
    expect(r.outcome).toBe('MANUAL_REVIEW');
    expect(r.code).toBe('VEHICLE_SEATS_MISMATCH');
  });

  test('12c. Unknown class and unknown seats cannot be classified -> MANUAL_REVIEW', () => {
    expect(ev('DRIVER', { year: 2020 }).outcome).toBe('MANUAL_REVIEW');
  });

  test('registration form field names are honoured (passengerCapacity)', () => {
    expect(ev('DRIVER', { year: 2020, passengerCapacity: 15 }).outcome).toBe('REJECTED');
    expect(ev('DRIVER', { year: 2020, passengerCapacity: 7 }).outcome).toBe('ELIGIBLE');
  });

  test('every rejection carries an actionable reason string', () => {
    const cases: Array<[VehicleRoleAudience, Record<string, unknown>]> = [
      ['DRIVER', { year: 2000, seatCapacity: 5 }],
      ['TAXI', { year: 2005, seatCapacity: 7 }],
      ['DRIVER', { year: 2020, seatCapacity: 15 }],
      ['TAXI', { year: 2020, seatCapacity: 4 }],
      ['DRIVER', { year: 2020, seatCapacity: 0 }],
    ];
    for (const [audience, info] of cases) {
      const r = ev(audience, info);
      expect(r.outcome).toBe('REJECTED');
      expect(r.message.length).toBeGreaterThan(20);
    }
  });
});

describe('13. Vehicle changes category after approval -> REVALIDATE', () => {
  const approved = { make: 'Toyota', model: 'Corolla', year: '2018', color: 'White', registrationNumber: 'ABC 123 GP', passengerCapacity: 5 };

  test('changing seat capacity now forces recertification (Elite Scan re-run)', () => {
    const changes = parseVehicleChanges({ passengerCapacity: 7 }, approved);
    expect(requiresRecertification(changes)).toBe(true);
  });

  test('a Driver cannot change an approved car into a minibus', () => {
    expect(() => parseVehicleChanges({ passengerCapacity: 15 }, approved)).toThrow(/not eligible for Elite Driver/);
  });

  test('a Driver cannot change to an invalid seat count', () => {
    expect(() => parseVehicleChanges({ passengerCapacity: 0 }, approved)).toThrow();
  });
});

describe('Elite Scan approval gate (assertVehicleMatrixAllowsRole)', () => {
  test('REJECTED can never be approved, even with admin manual-review confirmation', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({ role: 'DRIVER', vehicleInfo: { year: 2005, seatCapacity: 5 }, allowManualReview: true })
    ).toThrow(/below the minimum Driver model year/);
    expect(() =>
      assertVehicleMatrixAllowsRole({ role: 'TAXI_DRIVER', vehicleInfo: { year: 2009, seatCapacity: 7 }, allowManualReview: true })
    ).toThrow(/below the minimum Taxi model year of 2010/);
  });

  test('MANUAL_REVIEW needs explicit Admin confirmation; OCR/score alone cannot approve', () => {
    const info = { seatCapacity: 7 }; // missing year
    try {
      assertVehicleMatrixAllowsRole({ role: 'DRIVER', vehicleInfo: info });
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e.code).toBe('VEHICLE_MANUAL_REVIEW_REQUIRED');
      expect(e.status).toBe(409);
    }
    const ok = assertVehicleMatrixAllowsRole({ role: 'DRIVER', vehicleInfo: info, allowManualReview: true });
    expect(ok.outcome).toBe('MANUAL_REVIEW');
    expect(ok.manualReviewReasons.map((r) => r.code)).toContain('VEHICLE_YEAR_MISSING');
  });

  test('configured floors are honoured', () => {
    expect(() =>
      assertVehicleMatrixAllowsRole({ role: 'TAXI_DRIVER', vehicleInfo: { year: 2012, seatCapacity: 7 }, minTaxiVehicleYear: 2015 })
    ).toThrow(/2015/);
  });
});

describe('Vehicle catalogue', () => {
  test('is a curated lookup that matches by make/model and never assumes seats per make', () => {
    expect(lookupVehicleCatalogue('Toyota', 'Quantum')?.entry.forceMinibus).toBe(true);
    expect(lookupVehicleCatalogue('Toyota', 'Corolla')?.entry.seatOptions).toEqual([5]);
    expect(lookupVehicleCatalogue('Toyota', 'Avanza')?.entry.seatOptions).toEqual([7]);
    // Longest match wins: Corolla Cross is not "Corolla".
    expect(lookupVehicleCatalogue('Toyota', 'Corolla Cross')?.entry.model).toBe('Corolla Cross');
    expect(lookupVehicleCatalogue('Toyota', 'Totally Unknown Model')).toBeNull();
    // Same make, different seat classes.
    expect(lookupVehicleCatalogue('Toyota', 'Corolla')?.entry.forceMinibus).toBeFalsy();
  });
});

describe('Taxi engine addVehicle — backend authority (no client bypass)', () => {
  async function seedOperator() {
    const db = createMemoryDb();
    await taxi.registerOperator(db, 'fleet-x', {
      accountKind: 'FLEET_OWNER',
      fullName: 'Fleet X Owner',
      businessName: 'Fleet X Taxis',
      companyRegistration: 'K2024/200',
      phone: '0711111111',
      email: 'fleet-x@example.com',
      saIdNumber: '8505055002083',
      servicesRequested: ['LOCAL'],
      declarationAccepted: true,
      isTermsAccepted: true,
      isPrivacyAcknowledged: true,
      termsVersion: '1.0',
      privacyVersion: '1.0',
    });
    return db;
  }

  async function rejectionOf(db: any, body: Record<string, unknown>) {
    try {
      await taxi.addVehicle(db, 'fleet-x', body);
    } catch (e) {
      expect(e).toBeInstanceOf(TaxiError);
      return e as TaxiError;
    }
    throw new Error('expected addVehicle to be rejected');
  }

  test('Taxi 2009 vehicle is rejected with the exact reason', async () => {
    const db = await seedOperator();
    const err = await rejectionOf(db, { registration: 'OLD009GP', capacity: 7, year: '2009', makeModel: 'Toyota Avanza' });
    expect(err.code).toBe('VEHICLE_YEAR_BELOW_TAXI_MIN');
    expect(err.message).toMatch(/Taxi model year of 2010/);
  });

  test('Taxi small car is rejected even if the client sends taxiCategoryApproved=true', async () => {
    const db = await seedOperator();
    const err = await rejectionOf(db, {
      registration: 'SML001GP',
      capacity: 5,
      year: '2022',
      makeModel: 'Volkswagen Polo Vivo',
      taxiCategoryApproved: true,
    });
    expect(err.code).toBe('VEHICLE_SMALL_CAR_NOT_TAXI');
  });

  test('Taxi 2010 7-seater is accepted and classified from backend data', async () => {
    const db = await seedOperator();
    const v = await taxi.addVehicle(db, 'fleet-x', { registration: 'SEV010GP', capacity: 7, year: '2010', makeModel: 'Toyota Avanza' });
    expect(v.vehicleClass).toBe('SEVEN_SEATER');
    expect(v.operatingStatus).toBe('INSPECTION_REQUIRED');
    expect(v.manualReviewRequired).toBe(false);
    expect(v.eligibility.outcome).toBe('ELIGIBLE');
  });

  test('Taxi Quantum is accepted', async () => {
    const db = await seedOperator();
    const v = await taxi.addVehicle(db, 'fleet-x', { registration: 'QTM001GP', capacity: 15, year: '2019', makeModel: 'Toyota Quantum' });
    expect(v.vehicleClass).toBe('MINIBUS');
    expect(v.eligibility.outcome).toBe('ELIGIBLE');
  });

  test('missing year -> manual review: cannot become operational even after a PASS inspection', async () => {
    const db = await seedOperator();
    const v = await taxi.addVehicle(db, 'fleet-x', { registration: 'NOY001GP', capacity: 15 });
    expect(v.manualReviewRequired).toBe(true);
    expect(v.operatingStatus).toBe('MANUAL_REVIEW_REQUIRED');
    expect(v.taxiCategoryApproved).toBe(false);

    const inspection = await taxi.recordInspection(db, 'inspector-1', { vehicleId: v.vehicleId, outcome: 'PASS', defects: [] });
    expect(inspection.certificateStatus).toBe('MANUAL_REVIEW_REQUIRED');
    expect(inspection.blockedByEligibilityReview).toBe(true);
    const after = await db.get('taxi_vehicles', v.vehicleId).catch(() => null);
    if (after) expect(after.freshCertified).toBe(false);
  });

  test('Admin review: cannot approve a REJECTED vehicle; can approve with verified corrections; audited', async () => {
    const db = await seedOperator();
    const v = await taxi.addVehicle(db, 'fleet-x', { registration: 'REV001GP', capacity: 15 });
    await expect(
      taxi.resolveVehicleEligibilityReview(db, 'admin-1', v.vehicleId, {
        decision: 'APPROVE',
        reason: 'Registration document shows 2008',
        corrections: { year: 2008 },
      })
    ).rejects.toMatchObject({ code: 'VEHICLE_YEAR_BELOW_TAXI_MIN' });
    await expect(
      taxi.resolveVehicleEligibilityReview(db, 'admin-1', v.vehicleId, { decision: 'APPROVE', reason: 'short' })
    ).rejects.toMatchObject({ code: 'REASON_REQUIRED' });

    const approved = await taxi.resolveVehicleEligibilityReview(db, 'admin-1', v.vehicleId, {
      decision: 'APPROVE',
      reason: 'Registration document verified: model year 2019',
      corrections: { year: 2019 },
    });
    expect(approved.manualReviewRequired).toBe(false);
    expect(approved.manualReviewApprovedBy).toBe('admin-1');
    expect(approved.operatingStatus).toBe('INSPECTION_REQUIRED');

    const inspection = await taxi.recordInspection(db, 'inspector-1', { vehicleId: v.vehicleId, outcome: 'PASS', defects: [] });
    expect(inspection.certificateStatus).toBe('FRESH_CERTIFIED');
  });

  test('Admin queue data: decision history is retrievable per vehicle and the listing exposes eligibility fields', async () => {
    const db = await seedOperator();
    const v = await taxi.addVehicle(db, 'fleet-x', { registration: 'HIS001GP', capacity: 15 });
    await taxi.resolveVehicleEligibilityReview(db, 'admin-9', v.vehicleId, {
      decision: 'APPROVE',
      reason: 'Registration document verified: model year 2018',
      corrections: { year: 2018 },
    });
    const history = await adminFilterAudit(db, { vehicleId: v.vehicleId });
    expect(history.audit.map((r: any) => r.action)).toContain('VEHICLE_ELIGIBILITY_APPROVED');
    const row = history.audit.find((r: any) => r.action === 'VEHICLE_ELIGIBILITY_APPROVED') as any;
    expect(row.actorUid).toBe('admin-9');
    expect(row.details.reason).toMatch(/model year 2018/);
    const detail = await adminGetVehicle(db, v.vehicleId);
    expect(detail.vehicle).toMatchObject({
      capacity: 15,
      vehicleClass: 'MINIBUS',
      manualReviewRequired: false,
      taxiCategoryApproved: true,
    });
    expect((detail.vehicle as any).eligibility.code).toBe('ADMIN_APPROVED');
  });
});
