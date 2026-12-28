/**
 * Staging-lineage vehicle check for passenger/driver registration.
 * Uses the deployed vehiclePolicy matrix. Persists nothing on preview/evaluate.
 * The client verdict is never trusted.
 */

import { db } from '../config/firebase';
import {
  classifyVehicleClass,
  evaluateTaxiVehicle,
  resolveMinTaxiVehicleYear,
  resolveMinVehicleYear,
  vehicleEligibilityForService,
  vehicleYearBlocksOnline,
  type VehicleRoleAudience,
  type VehicleServiceClass,
} from './vehiclePolicy';

export class VehicleEligibilityError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function clip(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

export async function evaluateDeclaredVehicle(audienceRaw: unknown, body: Record<string, unknown>) {
  const audience = String(audienceRaw ?? 'DRIVER').toUpperCase();
  if (audience !== 'DRIVER' && audience !== 'TAXI') {
    throw new VehicleEligibilityError(400, 'AUDIENCE_INVALID', 'Audience must be DRIVER or TAXI.');
  }
  const make = clip(body.make, 60);
  const model = clip(body.model, 80);
  const yearRaw = clip(body.year, 4);
  const problems: string[] = [];
  if (!make) problems.push('Vehicle make is required.');
  if (!model) problems.push('Vehicle model is required.');
  if (!/^\d{4}$/.test(yearRaw)) problems.push('Vehicle year must be a four-digit model year.');
  const rawCap = body.passengerCapacity ?? body.seatCapacity ?? body.capacity;
  let seats: number | null = null;
  if (rawCap !== undefined && rawCap !== null && String(rawCap).trim() !== '') {
    const n = typeof rawCap === 'number' ? rawCap : Number(String(rawCap).trim());
    if (!Number.isInteger(n) || n < 1) problems.push('Seating capacity must be a whole number of at least 1.');
    else seats = n;
  } else {
    problems.push('Seating capacity is required.');
  }
  if (problems.length) {
    throw new VehicleEligibilityError(400, 'VEHICLE_INPUT_INVALID', problems.join(' '), { problems });
  }

  const minYear = audience === 'TAXI' ? await resolveMinTaxiVehicleYear() : await resolveMinVehicleYear();
  const taxi = audience === 'TAXI' ? evaluateTaxiVehicle({ year: yearRaw, capacity: seats, makeModel: `${make} ${model}` }, minYear) : null;
  const vehicleClass: VehicleServiceClass = taxi
    ? taxi.vehicleClass
    : classifyVehicleClass({
        bodyType: body.bodyType,
        vehicleType: body.vehicleType || body.bodyType,
        capacity: seats,
      });
  const matrix = vehicleEligibilityForService(vehicleClass);
  const allowed = audience === 'DRIVER' ? matrix.driverEligible : matrix.taxiEligible;
  const yearBlock = vehicleYearBlocksOnline({ year: yearRaw }, minYear);
  const reasons: Array<{ code: string; message: string; outcome: 'REJECTED' | 'MANUAL_REVIEW' }> = [];
  if (yearBlock) {
    reasons.push({ code: 'YEAR_BELOW_MINIMUM', message: yearBlock, outcome: 'REJECTED' });
  } else if (taxi?.code === 'VEHICLE_YEAR_INVALID') {
    reasons.push({ code: taxi.code, message: taxi.message, outcome: 'REJECTED' });
  }
  if (taxi?.manualReview) {
    reasons.push({ code: taxi.code, message: taxi.message, outcome: 'MANUAL_REVIEW' });
  } else if (!allowed) {
    reasons.push({
      code: 'CLASS_NOT_ALLOWED',
      message:
        audience === 'DRIVER'
          ? 'This vehicle class cannot operate as an ordinary Elite Driver.'
          : 'This vehicle class cannot operate as a Taxi vehicle.',
      outcome: 'REJECTED',
    });
  }
  const outcome = reasons.some((r) => r.outcome === 'REJECTED')
    ? 'REJECTED'
    : reasons.length
      ? 'MANUAL_REVIEW'
      : 'ELIGIBLE';
  return {
    outcome,
    code: outcome === 'ELIGIBLE' ? 'ELIGIBLE' : reasons[0]?.code || 'REJECTED',
    message:
      outcome === 'ELIGIBLE'
        ? 'This vehicle may apply. Approval still requires documents and Elite Scan inspection.'
        : reasons[0]?.message || 'This vehicle is not eligible.',
    audience: audience as VehicleRoleAudience,
    vehicleClass,
    year: Number(yearRaw),
    seats,
    minYear,
    classificationSource: 'DECLARED',
    catalogueMatch: null,
    reasons,
  };
}

export async function describePolicy() {
  const minYear = await resolveMinVehicleYear();
  return {
    minYear: { DRIVER: minYear, TAXI: await resolveMinTaxiVehicleYear() },
    categories: {
      SMALL_CAR: { seats: '2-5', DRIVER: true, TAXI: false },
      SIX_SEATER: { seats: '6', DRIVER: true, TAXI: true },
      SEVEN_SEATER: { seats: '7-9', DRIVER: true, TAXI: true },
      MINIBUS: { seats: '10+', DRIVER: false, TAXI: true },
    },
  };
}

/** Re-evaluate the vehicle stored on the caller's profile. Does not accept a client verdict. */
export async function syncDriverVehicleEligibility(uid: string) {
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) {
    throw new VehicleEligibilityError(404, 'PROFILE_NOT_FOUND', 'No Elite Go account profile exists for this sign-in.');
  }
  const user = snap.data() || {};
  if (String(user.role || '') !== 'DRIVER') {
    throw new VehicleEligibilityError(403, 'ROLE_MISMATCH', 'Only an Elite Driver account can sync vehicle eligibility.');
  }
  const vehicle = (user.vehicleInfo || {}) as Record<string, unknown>;
  const eligibility = await evaluateDeclaredVehicle('DRIVER', {
    make: vehicle.make,
    model: vehicle.model,
    year: vehicle.year,
    color: vehicle.color,
    passengerCapacity: vehicle.passengerCapacity,
    bodyType: vehicle.vehicleType || vehicle.bodyType,
    vehicleType: vehicle.vehicleType,
  });
  await db.collection('users').doc(uid).set(
    {
      vehicleEligibility: {
        outcome: eligibility.outcome,
        code: eligibility.code,
        evaluatedAt: Date.now(),
      },
      updatedAt: Date.now(),
    },
    { merge: true }
  );
  return { eligibility: { ...eligibility, adminConfirmed: false } };
}
