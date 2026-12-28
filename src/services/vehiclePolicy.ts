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

export const DEFAULT_MIN_VEHICLE_YEAR = 2006;

/** Taxi vehicles must be model year 2010 or newer. Config may only raise this floor. */
export const DEFAULT_MIN_TAXI_VEHICLE_YEAR = 2010;

export function coerceMinTaxiVehicleYear(raw: unknown): number {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
  const current = new Date().getFullYear() + 1;
  if (!Number.isFinite(parsed) || parsed < DEFAULT_MIN_TAXI_VEHICLE_YEAR || parsed > current) {
    return DEFAULT_MIN_TAXI_VEHICLE_YEAR;
  }
  return parsed;
}

/** Alias for callers that still import MIN_VEHICLE_YEAR — same as the code default, not live Firestore config. */
export const MIN_VEHICLE_YEAR = DEFAULT_MIN_VEHICLE_YEAR;

export interface VehiclePolicyConfig {
  minVehicleYear: number;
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
let policyCacheExpiresAt = 0;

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
  policyCacheExpiresAt = 0;
}

export function primeMinVehicleYearCache(minYear: number): void {
  cachedMinVehicleYear = coerceMinVehicleYear(minYear);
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
    minTaxiVehicleYear: coerceMinTaxiVehicleYear(data.minTaxiVehicleYear),
    insuranceRequiredDefault: coerceInsuranceRequiredDefault(data.insuranceRequiredDefault),
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : undefined,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : undefined,
    updateReason: typeof data.updateReason === 'string' ? data.updateReason : undefined,
  };
}

export async function setVehiclePolicyConfig(
  patch: { minVehicleYear?: number; minTaxiVehicleYear?: number; insuranceRequiredDefault?: boolean; reason?: string },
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
    if (!Number.isInteger(patch.minTaxiVehicleYear) || patch.minTaxiVehicleYear < DEFAULT_MIN_TAXI_VEHICLE_YEAR) {
      throw Object.assign(new Error(`minTaxiVehicleYear must be an integer of at least ${DEFAULT_MIN_TAXI_VEHICLE_YEAR}.`), { status: 400 });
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
  primeMinVehicleYearCache(resolved.minVehicleYear);
  return resolved;
}

/** Loads `config/vehiclePolicy.minVehicleYear` with a short in-process cache. */
export async function resolveMinVehicleYear(): Promise<number> {
  const now = Date.now();
  if (cachedMinVehicleYear != null && now < policyCacheExpiresAt) {
    return cachedMinVehicleYear;
  }
  try {
    const cfg = await getVehiclePolicyConfig();
    cachedMinVehicleYear = cfg.minVehicleYear;
  } catch {
    cachedMinVehicleYear = DEFAULT_MIN_VEHICLE_YEAR;
  }
  policyCacheExpiresAt = now + POLICY_CACHE_TTL_MS;
  return cachedMinVehicleYear;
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
} | null | undefined): VehicleServiceClass {
  if (!vehicle) return 'SMALL_CAR';
  const rawClass = String(vehicle.vehicleClass ?? vehicle.vehicleType ?? vehicle.bodyType ?? '').trim().toUpperCase();
  const seatsRaw = vehicle.seatCapacity ?? vehicle.vehicleSeatCapacity ?? vehicle.capacity;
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
  minVehicleYear?: number;
  minTaxiVehicleYear?: number;
}): {
  audience: VehicleRoleAudience;
  vehicleClass: VehicleServiceClass;
  driverEligible: boolean;
  taxiEligible: boolean;
} {
  const audience = resolveVehicleRoleAudience(params.role);
  const minYear =
    audience === 'TAXI'
      ? coerceMinTaxiVehicleYear(params.minTaxiVehicleYear)
      : params.minVehicleYear ?? DEFAULT_MIN_VEHICLE_YEAR;
  const vehicleClass = classifyVehicleClass(params.vehicleInfo);
  const eligibility = vehicleEligibilityForService(vehicleClass);
  const yearBlock = vehicleYearBlocksOnline(
    (params.vehicleInfo || undefined) as { year?: unknown } | null | undefined,
    minYear
  );
  if (yearBlock) {
    throw Object.assign(new Error(yearBlock), {
      status: 400,
      code: 'VEHICLE_YEAR_INELIGIBLE',
    });
  }
  if (audience === 'TAXI' && !eligibility.taxiEligible) {
    throw Object.assign(
      new Error(
        `Vehicle class ${vehicleClass} is not eligible for Taxi Services. Taxi requires SIX_SEATER, SEVEN_SEATER or MINIBUS.`
      ),
      { status: 400, code: 'VEHICLE_MATRIX_TAXI_BLOCKED' }
    );
  }
  if (audience === 'DRIVER' && !eligibility.driverEligible) {
    throw Object.assign(
      new Error(
        `Vehicle class ${vehicleClass} is not eligible for Elite Driver. Minibus vehicles must operate under Taxi Services.`
      ),
      { status: 400, code: 'VEHICLE_MATRIX_DRIVER_BLOCKED' }
    );
  }
  return {
    audience,
    vehicleClass,
    driverEligible: eligibility.driverEligible,
    taxiEligible: eligibility.taxiEligible,
  };
}
export async function resolveMinTaxiVehicleYear(): Promise<number> {
  try {
    return (await getVehiclePolicyConfig()).minTaxiVehicleYear;
  } catch {
    return DEFAULT_MIN_TAXI_VEHICLE_YEAR;
  }
}

/**
 * Authoritative Taxi vehicle check. Seating capacity decides the class; a declared
 * class label cannot turn a small car into a taxi.
 */
export function evaluateTaxiVehicle(
  vehicle: { year?: unknown; capacity?: unknown; makeModel?: unknown },
  minYear: number = DEFAULT_MIN_TAXI_VEHICLE_YEAR
): { eligible: boolean; code: string; message: string; vehicleClass: VehicleServiceClass; manualReview: boolean } {
  const floor = coerceMinTaxiVehicleYear(minYear);
  const seats = Number(vehicle.capacity);
  const vehicleClass = classifyVehicleClass({ capacity: seats });
  const year = parseVehicleYear(vehicle.year);
  const fail = (code: string, message: string) => ({ eligible: false, code, message, vehicleClass, manualReview: false });
  if (year == null || year > new Date().getFullYear() + 1) {
    return fail('VEHICLE_YEAR_INVALID', 'Enter a valid four-digit vehicle model year.');
  }
  if (year < floor) {
    return fail('VEHICLE_YEAR_INELIGIBLE', `This vehicle (model year ${year}) is below the minimum Taxi model year of ${floor}.`);
  }
  if (!vehicleEligibilityForService(vehicleClass).taxiEligible) {
    if (/quantum|minibus|kombi/i.test(String(vehicle.makeModel || ''))) {
      return {
        eligible: false,
        code: 'VEHICLE_CLASS_REVIEW',
        message: 'The declared minibus has five or fewer seats. Correct the seating capacity before this vehicle can operate.',
        vehicleClass,
        manualReview: true,
      };
    }
    return fail('VEHICLE_MATRIX_TAXI_BLOCKED', 'Small passenger cars are not accepted in the Taxi category.');
  }
  return { eligible: true, code: 'ELIGIBLE', message: 'Vehicle meets the Taxi year and class rules.', vehicleClass, manualReview: false };
}