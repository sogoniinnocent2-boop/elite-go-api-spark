/**
 * Elite Go vehicle eligibility — year floor, class classification, and service rules.
 * - Small passenger cars (<=5 seats): eligible for Elite Driver; not eligible for Taxi.
 * - Six-seaters (exactly 6 seats): eligible for BOTH Elite Driver and Taxi services.
 * - Seven-seaster / multi-seat (7..9 seats): eligible for BOTH Elite Driver and Taxi services.
 * - Minibuses / Quantum (10+ seats or explicit MINIBUS class): Taxi only; blocked from ordinary Driver.
 *
 * Minimum model year defaults to 2006 and can be overridden in Firestore `config/vehiclePolicy`.
 */

import { db } from '../config/firebase';
import { lookupVehicleCatalogue } from './vehicleCatalogue';

export const DEFAULT_MIN_VEHICLE_YEAR = 2006;
/** Taxi vehicles must be model year 2010 or newer (Driver floor stays 2006). */
export const DEFAULT_MIN_TAXI_VEHICLE_YEAR = 2010;

/** Alias for callers that still import MIN_VEHICLE_YEAR — same as the code default, not live Firestore config. */
export const MIN_VEHICLE_YEAR = DEFAULT_MIN_VEHICLE_YEAR;

export interface VehiclePolicyConfig {
  /** Driver (ordinary Elite Driver) model-year floor. */
  minVehicleYear: number;
  /** Taxi model-year floor (default 2010). */
  minTaxiVehicleYear: number;
  /**
   * When true, vehicle insurance is mandatory unless a driver vehicle explicitly sets
   * vehicleInfo.insuranceRequired = false. Default false — insurance is opt-in mandatory.
   */
  insuranceRequiredDefault: boolean;
  updatedAt?: number;
  updatedBy?: string;
  updateReason?: string;
}

const POLICY_CACHE_TTL_MS = 60_000;
let cachedMinVehicleYear: number | null = null;
let cachedMinTaxiVehicleYear: number | null = null;
let policyCacheExpiresAt = 0;

export function coerceMinTaxiVehicleYear(raw: unknown): number {
  const parsed =
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.floor(raw)
      : Number.parseInt(String(raw ?? '').trim(), 10);
  const current = new Date().getFullYear() + 1;
  if (!Number.isFinite(parsed) || parsed < 1980 || parsed > current) {
    return DEFAULT_MIN_TAXI_VEHICLE_YEAR;
  }
  return parsed;
}

export function coerceMinVehicleYear(raw: unknown): number {
  const parsed =
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.floor(raw)
      : Number.parseInt(String(raw ?? '').trim(), 10);
  const current = new Date().getFullYear() + 1;
  if (!Number.isFinite(parsed) || parsed < 1980 || parsed > current) {
    return DEFAULT_MIN_VEHICLE_YEAR;
  }
  return parsed;
}

export function clearMinVehicleYearCache(): void {
  cachedMinVehicleYear = null;
  cachedMinTaxiVehicleYear = null;
  policyCacheExpiresAt = 0;
}

export function primeMinVehicleYearCache(minYear: number, minTaxiYear?: number): void {
  cachedMinVehicleYear = coerceMinVehicleYear(minYear);
  if (minTaxiYear !== undefined) cachedMinTaxiVehicleYear = coerceMinTaxiVehicleYear(minTaxiYear);
  policyCacheExpiresAt = Date.now() + POLICY_CACHE_TTL_MS;
}

export function coerceInsuranceRequiredDefault(raw: unknown): boolean {
  return raw === true || String(raw ?? '').toLowerCase() === 'true';
}

/** Per-vehicle override wins; otherwise platform default applies. */
export function resolveInsuranceRequired(
  vehicle: Record<string, unknown> | null | undefined,
  insuranceRequiredDefault = false
): boolean {
  if (!vehicle) return insuranceRequiredDefault === true;
  if (vehicle.insuranceRequired === true) return true;
  if (vehicle.insuranceRequired === false) return false;
  return insuranceRequiredDefault === true;
}

export async function getVehiclePolicyConfig(): Promise<VehiclePolicyConfig> {
  const snap = await db.collection('config').doc('vehiclePolicy').get();
  const data = snap.data() ?? {};
  return {
    minVehicleYear: coerceMinVehicleYear(data.minVehicleYear ?? DEFAULT_MIN_VEHICLE_YEAR),
    minTaxiVehicleYear: coerceMinTaxiVehicleYear(data.minTaxiVehicleYear ?? DEFAULT_MIN_TAXI_VEHICLE_YEAR),
    insuranceRequiredDefault: coerceInsuranceRequiredDefault(data.insuranceRequiredDefault),
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : undefined,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : undefined,
    updateReason: typeof data.updateReason === 'string' ? data.updateReason : undefined,
  };
}

export async function setVehiclePolicyConfig(
  patch: {
    minVehicleYear?: number;
    minTaxiVehicleYear?: number;
    insuranceRequiredDefault?: boolean;
    reason?: string;
  },
  adminUid: string
): Promise<VehiclePolicyConfig> {
  const next: Record<string, unknown> = {
    updatedAt: Date.now(),
    updatedBy: adminUid,
  };
  if (patch.minVehicleYear !== undefined) {
    if (!Number.isInteger(patch.minVehicleYear)) {
      throw Object.assign(new Error('minVehicleYear must be an integer.'), { status: 400 });
    }
    next.minVehicleYear = coerceMinVehicleYear(patch.minVehicleYear);
  }
  if (patch.minTaxiVehicleYear !== undefined) {
    if (!Number.isInteger(patch.minTaxiVehicleYear)) {
      throw Object.assign(new Error('minTaxiVehicleYear must be an integer.'), { status: 400 });
    }
    next.minTaxiVehicleYear = coerceMinTaxiVehicleYear(patch.minTaxiVehicleYear);
  }
  if (patch.insuranceRequiredDefault !== undefined) {
    next.insuranceRequiredDefault = patch.insuranceRequiredDefault === true;
  }
  if (typeof patch.reason === 'string' && patch.reason.trim()) {
    next.updateReason = patch.reason.trim().slice(0, 500);
  }
  await db.collection('config').doc('vehiclePolicy').set(next, { merge: true });
  await db.collection('admin_audit_logs').add({
    adminUid,
    action: 'VEHICLE_POLICY_UPDATED',
    details: JSON.stringify(patch),
    reason: typeof patch.reason === 'string' ? patch.reason.trim().slice(0, 500) : null,
    timestamp: Date.now(),
  });
  const resolved = await getVehiclePolicyConfig();
  primeMinVehicleYearCache(resolved.minVehicleYear, resolved.minTaxiVehicleYear);
  return resolved;
}

async function refreshYearFloorCache(): Promise<void> {
  const now = Date.now();
  try {
    const cfg = await getVehiclePolicyConfig();
    cachedMinVehicleYear = cfg.minVehicleYear;
    cachedMinTaxiVehicleYear = cfg.minTaxiVehicleYear;
  } catch {
    cachedMinVehicleYear = DEFAULT_MIN_VEHICLE_YEAR;
    cachedMinTaxiVehicleYear = DEFAULT_MIN_TAXI_VEHICLE_YEAR;
  }
  policyCacheExpiresAt = now + POLICY_CACHE_TTL_MS;
}

/** Loads `config/vehiclePolicy.minVehicleYear` (the DRIVER floor) with a short in-process cache. */
export async function resolveMinVehicleYear(): Promise<number> {
  if (cachedMinVehicleYear != null && Date.now() < policyCacheExpiresAt) {
    return cachedMinVehicleYear;
  }
  await refreshYearFloorCache();
  return cachedMinVehicleYear ?? DEFAULT_MIN_VEHICLE_YEAR;
}

/** Loads the TAXI floor (`config/vehiclePolicy.minTaxiVehicleYear`, default 2010) with the same cache. */
export async function resolveMinTaxiVehicleYear(): Promise<number> {
  if (cachedMinTaxiVehicleYear != null && Date.now() < policyCacheExpiresAt) {
    return cachedMinTaxiVehicleYear;
  }
  await refreshYearFloorCache();
  return cachedMinTaxiVehicleYear ?? DEFAULT_MIN_TAXI_VEHICLE_YEAR;
}

/** Both floors at once, for callers that evaluate Driver and Taxi in the same request. */
export async function resolveVehicleYearFloors(): Promise<{ driver: number; taxi: number }> {
  return { driver: await resolveMinVehicleYear(), taxi: await resolveMinTaxiVehicleYear() };
}

export type VehicleServiceClass = 'SMALL_CAR' | 'SIX_SEATER' | 'SEVEN_SEATER' | 'MINIBUS';

export function parseVehicleYear(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function yearMayApplyHint(minYear: number): string {
  return `Model year ${minYear}+ may apply; approval still requires valid documents and vehicle inspection (Elite Scan).`;
}

export function classifyVehicleClass(vehicle: {
  vehicleClass?: unknown;
  vehicleType?: unknown;
  bodyType?: unknown;
  seatCapacity?: unknown;
  vehicleSeatCapacity?: unknown;
  capacity?: unknown;
  /** Field the mobile/web registration forms actually write (see firestore.rules isValidVehicleInfo). */
  passengerCapacity?: unknown;
} | null | undefined): VehicleServiceClass {
  if (!vehicle) return 'SMALL_CAR';
  const rawClass = String(vehicle.vehicleClass ?? vehicle.vehicleType ?? vehicle.bodyType ?? '').trim().toUpperCase();
  const seatsRaw =
    vehicle.seatCapacity ?? vehicle.vehicleSeatCapacity ?? vehicle.capacity ?? vehicle.passengerCapacity;
  const seats = typeof seatsRaw === 'number' && Number.isFinite(seatsRaw)
    ? Math.floor(seatsRaw)
    : Number.parseInt(String(seatsRaw ?? ''), 10);

  if (
    rawClass.includes('MINIBUS') ||
    rawClass.includes('QUANTUM') ||
    rawClass.includes('KOMBI') ||
    (Number.isFinite(seats) && seats >= 10)
  ) {
    return 'MINIBUS';
  }
  if (
    rawClass.includes('SIX') ||
    rawClass === '6_SEATER' ||
    rawClass === 'SIX_SEATER' ||
    (Number.isFinite(seats) && seats === 6)
  ) {
    return 'SIX_SEATER';
  }
  if (
    rawClass.includes('SEVEN') ||
    rawClass === '7_SEATER' ||
    rawClass === 'XL' ||
    rawClass === 'MPV' ||
    (Number.isFinite(seats) && seats >= 7 && seats <= 9)
  ) {
    return 'SEVEN_SEATER';
  }
  return 'SMALL_CAR';
}

export function vehicleEligibilityForService(vehicleClass: VehicleServiceClass) {
  return {
    vehicleClass,
    driverEligible: vehicleClass === 'SMALL_CAR' || vehicleClass === 'SIX_SEATER' || vehicleClass === 'SEVEN_SEATER',
    taxiEligible: vehicleClass === 'SIX_SEATER' || vehicleClass === 'SEVEN_SEATER' || vehicleClass === 'MINIBUS',
  };
}

/** Throws INVALID_ARGUMENT when year is present and below the floor. */
export function assertVehicleYearEligible(
  raw: unknown,
  label = 'Vehicle year',
  minYear: number = DEFAULT_MIN_VEHICLE_YEAR
): number | null {
  const year = parseVehicleYear(raw);
  if (year == null) return null;
  if (year < minYear) {
    throw new Error(
      `INVALID_ARGUMENT: ${label} must be ${minYear} or newer. Vehicles older than ${minYear} are not eligible. ${yearMayApplyHint(minYear)}`
    );
  }
  const current = new Date().getFullYear() + 1;
  if (year > current) {
    throw new Error(`INVALID_ARGUMENT: ${label} ${year} is not a valid model year.`);
  }
  return year;
}

/** Go-online / matching gate — rejects when year is known and too old. */
export function vehicleYearBlocksOnline(
  vehicleInfo: { year?: unknown } | null | undefined,
  minYear: number = DEFAULT_MIN_VEHICLE_YEAR
): string | null {
  if (!vehicleInfo) return null;
  const year = parseVehicleYear(vehicleInfo.year);
  if (year == null) return null;
  if (year < minYear) {
    return `Vehicle year ${year} is below the minimum (${minYear}). Update your vehicle before going online. ${yearMayApplyHint(minYear)}`;
  }
  return null;
}

/** Blocks Minibus vehicles from ordinary Elite Driver dispatch; allows small cars, 6-seaters and 7-seaters. */
export function vehicleClassBlocksDriverOnline(vehicleInfo: Record<string, unknown> | null | undefined): string | null {
  if (!vehicleInfo) return null;
  const cls = classifyVehicleClass(vehicleInfo);
  if (cls === 'MINIBUS') {
    return 'Minibus vehicles (10+ seats) operate under Taxi Services only and cannot go online as an ordinary Elite Driver.';
  }
  return null;
}

export type VehicleRoleAudience = 'DRIVER' | 'TAXI';

export function resolveVehicleRoleAudience(role: unknown): VehicleRoleAudience {
  const r = String(role || '').toUpperCase();
  if (r.includes('TAXI')) return 'TAXI';
  return 'DRIVER';
}

/**
 * Enforce the approved vehicle matrix for Elite Scan APPROVE and role gates.
 * - DRIVER: SMALL_CAR / SIX_SEATER / SEVEN_SEATER
 * - TAXI: SIX_SEATER / SEVEN_SEATER / MINIBUS
 * Also rejects known model years below the floor.
 */
export function assertVehicleMatrixAllowsRole(params: {
  role: unknown;
  vehicleInfo: Record<string, unknown> | null | undefined;
  /** DRIVER floor (kept for backwards compatibility). */
  minVehicleYear?: number;
  /** TAXI floor; defaults to 2010. */
  minTaxiVehicleYear?: number;
  /**
   * An Admin who has explicitly reviewed an uncertain vehicle (missing year, seat/class
   * conflict, ...) may approve it. REJECTED outcomes can never be overridden.
   */
  allowManualReview?: boolean;
}): {
  audience: VehicleRoleAudience;
  vehicleClass: VehicleServiceClass;
  driverEligible: boolean;
  taxiEligible: boolean;
  outcome: VehicleEligibilityOutcome;
  manualReviewReasons: VehicleEligibilityReason[];
} {
  const audience = resolveVehicleRoleAudience(params.role);
  const result = evaluateVehicleEligibility({
    audience,
    vehicleInfo: params.vehicleInfo,
    minDriverYear: params.minVehicleYear,
    minTaxiYear: params.minTaxiVehicleYear,
  });
  if (result.outcome === 'REJECTED') {
    throw Object.assign(new Error(result.message), {
      status: 400,
      code: result.code,
      eligibility: result,
    });
  }
  if (result.outcome === 'MANUAL_REVIEW' && params.allowManualReview !== true) {
    throw Object.assign(new Error(result.message), {
      status: 409,
      code: 'VEHICLE_MANUAL_REVIEW_REQUIRED',
      eligibility: result,
    });
  }
  const eligibility = vehicleEligibilityForService(result.vehicleClass);
  return {
    audience,
    vehicleClass: result.vehicleClass,
    driverEligible: eligibility.driverEligible,
    taxiEligible: eligibility.taxiEligible,
    outcome: result.outcome,
    manualReviewReasons: result.outcome === 'MANUAL_REVIEW' ? result.reasons : [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Authoritative vehicle eligibility evaluator (Driver / Taxi matrix)
//
//   Category            Driver   Taxi
//   Small car (<=5)     ALLOWED  NOT ALLOWED (unless Admin-approved passenger car, still >= Taxi year floor)
//   6-seater            ALLOWED  ALLOWED
//   7-seater (7..9)     ALLOWED  ALLOWED
//   Quantum / minibus   NOT      ALLOWED
//
//   Year floors (actual MODEL year, never registration date): Driver 2006, Taxi 2010.
//   Missing / unclassifiable data => MANUAL_REVIEW, never an automatic approval.
// ─────────────────────────────────────────────────────────────────────────────

export type VehicleEligibilityOutcome = 'ELIGIBLE' | 'REJECTED' | 'MANUAL_REVIEW';

export interface VehicleEligibilityReason {
  code: string;
  message: string;
  outcome: 'REJECTED' | 'MANUAL_REVIEW';
}

export interface VehicleEligibilityResult {
  outcome: VehicleEligibilityOutcome;
  /** Primary machine code (first rejecting reason, else first manual-review reason, else ELIGIBLE). */
  code: string;
  /** Exact, user-presentable explanation. */
  message: string;
  audience: VehicleRoleAudience;
  vehicleClass: VehicleServiceClass;
  year: number | null;
  seats: number | null;
  minYear: number;
  classificationSource: 'CATALOGUE' | 'DECLARED_SEATS' | 'DECLARED_CLASS' | 'UNKNOWN';
  catalogueMatch: string | null;
  reasons: VehicleEligibilityReason[];
}

export interface VehicleEligibilityInput {
  audience: VehicleRoleAudience;
  /** Accepts the shapes used by users.vehicleInfo, taxi vehicles and scan docs. */
  vehicleInfo?: Record<string, unknown> | null;
  minDriverYear?: number;
  minTaxiYear?: number;
  /**
   * Server-owned flag: an Admin has approved this specific passenger car for Taxi.
   * NEVER populate from client input.
   */
  adminApprovedTaxiCategory?: boolean;
}

const MIN_PLAUSIBLE_YEAR = 1950;
const MIN_SEATS = 2;
const MAX_SEATS = 22;

function pickSeats(v: Record<string, unknown>): { present: boolean; value: number | null } {
  const raw = v.seatCapacity ?? v.vehicleSeatCapacity ?? v.passengerCapacity ?? v.capacity ?? v.seats;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { present: false, value: null };
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) return { present: true, value: null };
  return { present: true, value: n };
}

/** Keyword class from explicit user/vehicle class strings only (never from seats). */
function keywordClass(v: Record<string, unknown>): VehicleServiceClass | null {
  const raw = String(v.vehicleClass ?? v.vehicleType ?? v.bodyType ?? '').trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes('MINIBUS') || raw.includes('QUANTUM') || raw.includes('KOMBI')) return 'MINIBUS';
  if (raw.includes('SIX') || raw === '6_SEATER') return 'SIX_SEATER';
  // 'MPV' / 'XL' are body types, not seat classes (5-seat MPVs exist) — seats decide those.
  if (raw.includes('SEVEN') || raw === '7_SEATER') return 'SEVEN_SEATER';
  if (raw.includes('SMALL') || raw === 'HATCHBACK' || raw === 'SEDAN') return 'SMALL_CAR';
  return null;
}

function classFromSeats(seats: number): VehicleServiceClass {
  if (seats >= 10) return 'MINIBUS';
  if (seats === 6) return 'SIX_SEATER';
  if (seats >= 7) return 'SEVEN_SEATER';
  return 'SMALL_CAR';
}

export function evaluateVehicleEligibility(input: VehicleEligibilityInput): VehicleEligibilityResult {
  const v = (input.vehicleInfo ?? {}) as Record<string, unknown>;
  const audience = input.audience;
  const minDriver = input.minDriverYear ?? DEFAULT_MIN_VEHICLE_YEAR;
  const minTaxi = input.minTaxiYear ?? DEFAULT_MIN_TAXI_VEHICLE_YEAR;
  const minYear = audience === 'TAXI' ? minTaxi : minDriver;
  const audienceLabel = audience === 'TAXI' ? 'Taxi' : 'Driver';
  const reasons: VehicleEligibilityReason[] = [];
  const reject = (code: string, message: string) => reasons.push({ code, message, outcome: 'REJECTED' });
  const review = (code: string, message: string) => reasons.push({ code, message, outcome: 'MANUAL_REVIEW' });

  // 1. Model year (actual model year only).
  const yearRaw = v.year ?? v.vehicleYear ?? v.modelYear;
  const year = parseVehicleYear(yearRaw);
  const hasYearInput = !(yearRaw === undefined || yearRaw === null || String(yearRaw).trim() === '');
  const maxYear = new Date().getFullYear() + 1;
  if (!hasYearInput) {
    review('VEHICLE_YEAR_MISSING', 'The vehicle model year is missing. This vehicle requires manual verification.');
  } else if (year == null || year < MIN_PLAUSIBLE_YEAR || year > maxYear) {
    reject('VEHICLE_YEAR_INVALID', `The vehicle model year "${String(yearRaw)}" is not a valid model year.`);
  } else if (year < minYear) {
    reject(
      audience === 'TAXI' ? 'VEHICLE_YEAR_BELOW_TAXI_MIN' : 'VEHICLE_YEAR_BELOW_DRIVER_MIN',
      `This vehicle (model year ${year}) is below the minimum ${audienceLabel} model year of ${minYear}.`
    );
  }

  // 2. Seating capacity.
  const seatInfo = pickSeats(v);
  const seats = seatInfo.value;
  if (seatInfo.present && (seats == null || seats < MIN_SEATS || seats > MAX_SEATS)) {
    reject(
      'VEHICLE_SEATS_INVALID',
      `The seating capacity "${String(v.seatCapacity ?? v.vehicleSeatCapacity ?? v.passengerCapacity ?? v.capacity ?? v.seats)}" is not valid. It must be a whole number from ${MIN_SEATS} to ${MAX_SEATS}.`
    );
  }
  const seatsUsable = seats != null && seats >= MIN_SEATS && seats <= MAX_SEATS;

  // 3. Classification — cross-check declared data against the catalogue.
  const catalogue = lookupVehicleCatalogue(v.make, v.model ?? v.makeModel, year);
  const kwClass = keywordClass(v);
  const seatClass = seatsUsable ? classFromSeats(seats as number) : null;
  let vehicleClass: VehicleServiceClass = 'SMALL_CAR';
  let classificationSource: VehicleEligibilityResult['classificationSource'] = 'UNKNOWN';
  let classified = false;

  if (catalogue?.entry.forceMinibus) {
    vehicleClass = 'MINIBUS';
    classificationSource = 'CATALOGUE';
    classified = true;
    if (seatsUsable && (seats as number) < 7) {
      review(
        'VEHICLE_SEATS_MISMATCH',
        `${catalogue.entry.make} ${catalogue.entry.model} is a minibus model, but ${seats} seats were declared. This vehicle requires manual verification.`
      );
    }
  } else if (seatClass) {
    vehicleClass = seatClass;
    classificationSource = catalogue ? 'CATALOGUE' : 'DECLARED_SEATS';
    classified = true;
    if (catalogue && !catalogue.entry.seatOptions.includes(seats as number)) {
      review(
        'VEHICLE_SEATS_MISMATCH',
        `${catalogue.entry.make} ${catalogue.entry.model} is normally built with ${catalogue.entry.seatOptions.join('/')} seats, but ${seats} were declared. This vehicle requires manual verification.`
      );
    }
    if (kwClass && kwClass !== seatClass && kwClass !== 'SMALL_CAR') {
      review(
        'VEHICLE_CLASS_CONFLICT',
        `The declared vehicle class (${kwClass}) does not match the declared seating capacity (${seats}). This vehicle requires manual verification.`
      );
    }
  } else if (kwClass) {
    vehicleClass = kwClass;
    classificationSource = 'DECLARED_CLASS';
    classified = true;
  }
  if (!classified && !seatInfo.present) {
    review(
      'VEHICLE_CLASS_UNKNOWN',
      'The vehicle seating capacity and class could not be determined. This vehicle requires manual verification.'
    );
  }

  // 4. Driver / Taxi category matrix.
  const eligibility = vehicleEligibilityForService(vehicleClass);
  // When the declared data contradicts itself or the catalogue, the class is unreliable: do not
  // hard-reject on a class we cannot trust — route to manual review (still never an approval).
  const classInDoubt = reasons.some((r) => r.code === 'VEHICLE_CLASS_CONFLICT' || r.code === 'VEHICLE_SEATS_MISMATCH');
  // Exception: 10+ declared seats can never be an ordinary Driver vehicle, whatever the catalogue says.
  const driverMinibusBySeats = audience === 'DRIVER' && seatClass === 'MINIBUS';
  if ((classified || seatInfo.present) && (!classInDoubt || driverMinibusBySeats)) {
    if (audience === 'DRIVER' && !eligibility.driverEligible) {
      reject(
        'VEHICLE_MINIBUS_NOT_DRIVER',
        `Vehicle class ${vehicleClass} is not eligible for Elite Driver. Minibus vehicles must be registered under Taxi, not normal Driver.`
      );
    }
    if (audience === 'TAXI' && !eligibility.taxiEligible) {
      const adminApprovedPassengerCar =
        input.adminApprovedTaxiCategory === true && vehicleClass === 'SMALL_CAR' && seats === 5;
      if (!adminApprovedPassengerCar) {
        reject(
          'VEHICLE_SMALL_CAR_NOT_TAXI',
          `Vehicle class ${vehicleClass} is not eligible for Taxi Services. Small passenger cars are not accepted in the Taxi category.`
        );
      }
    }
  }

  const rejected = reasons.filter((r) => r.outcome === 'REJECTED');
  const reviews = reasons.filter((r) => r.outcome === 'MANUAL_REVIEW');
  const outcome: VehicleEligibilityOutcome = rejected.length
    ? 'REJECTED'
    : reviews.length
      ? 'MANUAL_REVIEW'
      : 'ELIGIBLE';
  const primary = rejected[0] ?? reviews[0];
  return {
    outcome,
    code: primary?.code ?? 'ELIGIBLE',
    message:
      primary?.message ??
      `This vehicle meets the ${audienceLabel} requirements (${vehicleClass}, model year ${year}).`,
    audience,
    vehicleClass,
    year: year != null && hasYearInput ? year : null,
    seats: seatsUsable ? (seats as number) : null,
    minYear,
    classificationSource,
    catalogueMatch: catalogue ? `${catalogue.entry.make} ${catalogue.entry.model}` : null,
    reasons,
  };
}